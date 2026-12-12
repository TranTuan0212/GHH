import ImageIO
import QuartzCore
import Combine
import Vision
import CoreML
import CoreImage
import Foundation
import AVFoundation
import LFLiveKit
import UIKit
import CoreMotion

/// CameraManager đẩy luồng video 120fps/240fps gốc (không bỏ frame, không re-encode lại thành JPEG rời)
/// vào Server qua giao thức RTMP/H.264 tới `rtmp://<server>:1935/live/{streamKey}`.
///
/// Theo nguyên tắc "đơn vị lưu trữ là segment video đã nén":
/// - Camera quay ở 120/240fps HFR (CMTime 1/240s) -> xuất thẳng ra H.264 HW encoder trong AVPacket.
/// - Toàn bộ frame trong segment được giữ nguyên bên trong .ts; server (NMS + FFmpeg) chỉ slice,
///   KHÔNG cần giải nén frame rời để lưu trữ.
/// - Khi user tua lại / slow-mo, hls.js chỉ cần seek vào timestamp trong playlist, server trả nguyên
///   file .ts tương ứng — không cần dựng lại ảnh, không tốn CPU từ frame rời.
public class CameraManager: NSObject, ObservableObject {
    @Published public var isStreaming = false {
        didSet {
            RoiSyncManager.shared.isStreaming = isStreaming
        }
    }
    @Published public private(set) var isConnecting = false
    @Published public var currentFPS: Double = 240.0 {
        didSet {
            RoiSyncManager.shared.currentFPS = currentFPS
        }
    }
    @Published public var errorMessage: String? = nil

    /// URL ingest RTMP. App iOS nhận `serverUrl` (LAN IP + port 1935) và `streamKey` từ backend
    /// trong endpoint POST /api/stream/start. KHÔNG đặt mặc định localhost — nếu user kết nối qua
    /// 5G/tunnel mà server trả về localhost thì LFLiveKit sẽ không kết nối được và rất dễ crash.
    @Published public var rtmpIngestUrl: String = ""

    private var streamKey: String = ""

    private let captureSession = AVCaptureSession()
    private var videoDeviceInput: AVCaptureDeviceInput?
    private let videoDataOutput = AVCaptureVideoDataOutput()
    private let sessionQueue = DispatchQueue(label: "com.slomo.camera.sessionQueue")
    private let videoOutputQueue = DispatchQueue(label: "com.slomo.video.outputQueue", qos: .userInteractive)

    private var streamEpochOffset: TimeInterval?

    /// Public read-only accessor cho captureSession, để ContentView có thể tạo
    /// AVCaptureVideoPreviewLayer(session:) mà không cần captureSession là public var.
    public var session: AVCaptureSession {
        captureSession
    }

    // LFLiveSession đẩy RTMP ra ngoài; cấu hình ở đây để map đúng FPS nguồn -> segment chứa đủ
    // frame 120/240 bên trong (không downsample). audioConfig = nil để tắt audio track, chỉ phát video
    // Slo-Mo thuần.
    private var liveSession: LFLiveSession?

    /// Snapshot trạng thái live để delegate captureOutput (chạy trên background queue) đọc an toàn
    /// mà không cần truy cập @Published var từ thread không phải main.
    private var isStreamingAtomic: Bool = false

    /// CMMotionManager đọc trực tiếp gia tốc trọng lực thực tế từ phần cứng (không bị khóa bởi Control Center,
    /// không bị ảnh hưởng bởi iOS 16 UIWindowScene orientation suppression, và nhận biết được kể cả khi đặt nằm ngang trước).
    private let motionManager = CMMotionManager()

    /// Hướng camera hiện tại (mặc định .portrait, tự động cập nhật bởi CoreMotion)
    public enum FlatPlacementMode: String, CaseIterable {
        case auto = "Tự Động 📱"
        case faceUp = "Máy: NGỬA 📖"
        case faceDown = "Máy: ÚP 📱"
    }

    @Published public var flatPlacementMode: FlatPlacementMode = .auto

    public func cycleFlatPlacementMode() {
        switch flatPlacementMode {
        case .auto:
            flatPlacementMode = .faceUp
        case .faceUp:
            flatPlacementMode = .faceDown
        case .faceDown:
            flatPlacementMode = .auto
        }
        applyOrientationForPlacementMode()
    }

    public func applyOrientationForPlacementMode() {
        let isFront = (self.cameraPosition == .front)
        let newOrientation: AVCaptureVideoOrientation
        switch flatPlacementMode {
        case .auto:
            return
        case .faceUp:
            newOrientation = isFront ? .landscapeLeft : .landscapeRight
        case .faceDown:
            newOrientation = isFront ? .landscapeRight : .landscapeLeft
        }

        if newOrientation != currentCaptureOrientation {
            currentCaptureOrientation = newOrientation
            updateVideoOrientation()
            if !streamKey.isEmpty && !rtmpIngestUrl.isEmpty {
                rebuildLiveSession()
            }
        }
    }


    @Published public private(set) var currentCaptureOrientation: AVCaptureVideoOrientation = .portrait

    /// Trạng thái khóa tiêu cự (Lock Focus) tại mặt bàn — ngăn hiện tượng đảo nét (focus hunting) khi chia bài
    @Published public var isFocusLocked: Bool = false

    /// Trạng thái tốc độ màn trập thông minh (Auto Sáng tối đa 1/120s thu sáng phòng vs 1/240s bắt dính hành động)
    @Published public var isActionShutterEnabled: Bool = false
    @Published public var currentShutterText: String = "Auto Sáng"

    /// Mức độ bù sáng EV cho phòng thiếu sáng (0: Chuẩn 0.0, 1: +0.7 EV Sáng, 2: +1.5 EV Rất Sáng)
    @Published public var exposureBiasLevel: Int = 1
    @Published public var exposureBiasText: String = "+0.7 EV ☀️"

    /// Mức thu phóng ống kính camera hiện tại (1.0x - 6.0x, điều khiển từ xa từ Web hoặc trực tiếp)
    @Published public var currentZoomFactor: CGFloat = 1.0

    /// Trạng thái nhiệt độ phần cứng iPhone (chỉ giám sát & cảnh báo, KHÔNG tự hạ 1080p120 hay bitrate)
    @Published public private(set) var thermalState: ProcessInfo.ThermalState = ProcessInfo.processInfo.thermalState

    public static func thermalCode(for state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "nominal"
        }
    }

    public var thermalStateShortLabel: String {
        switch thermalState {
        case .nominal: return "Mát"
        case .fair: return "Ấm"
        case .serious: return "Nóng"
        case .critical: return "Quá nhiệt"
        @unknown default: return "Mát"
        }
    }

    /// Đồng bộ lại trạng thái nhiệt mới nhất ra UI khi vừa tắt màn hình đen
    public func syncThermalStateToUI() {
        let latest = ProcessInfo.processInfo.thermalState
        RoiSyncManager.shared.currentThermalState = CameraManager.thermalCode(for: latest)
        DispatchQueue.main.async { [weak self] in
            self?.thermalState = latest
        }
    }

    /// Thông số chi tiết hiển thị trực tiếp lên màn hình app để đối chiếu (iPhone 13 vs 14 Pro Max)
    @Published public var debugFormatInfo: String = ""
    @Published public var debugColorInfo: String = ""
    @Published public var debugSensorLiveInfo: String = ""
    @Published public var debugEncoderInfo: String = ""
    @Published public var debugPushedFrames: Int = 0

    // MARK: - Resolution Preset (720p / 1080p, 120fps / 60fps)
    public enum ResolutionPreset: String, CaseIterable, Identifiable {
        case p720_120 = "720p120"
        case p1080_120 = "1080p120"
        case p1080_60 = "1080p60"

        public var id: String { rawValue }

        public var label: String {
            switch self {
            case .p720_120: return "720p @ 120fps (Khuyên dùng)"
            case .p1080_120: return "1080p @ 120fps (Siêu nét)"
            case .p1080_60: return "1080p @ 60fps (Tiêu chuẩn)"
            }
        }

        public var shortLabel: String {
            switch self {
            case .p720_120: return "720p120"
            case .p1080_120: return "1080p120"
            case .p1080_60: return "1080p60"
            }
        }

        public var targetWidth: Int {
            switch self {
            case .p720_120: return 1280
            case .p1080_120, .p1080_60: return 1920
            }
        }

        public var targetHeight: Int {
            switch self {
            case .p720_120: return 720
            case .p1080_120, .p1080_60: return 1080
            }
        }

        public var targetFPS: Double {
            switch self {
            case .p720_120, .p1080_120: return 120.0
            case .p1080_60: return 60.0
            }
        }

        public var defaultTargetBitrateMbps: Int {
            switch self {
            case .p720_120: return 6
            case .p1080_120: return 8
            case .p1080_60: return 5
            }
        }
    }

    // MARK: - Quality Preset (0.70 / 0.85 / 0.95)
    public struct QualityPreset: Hashable {
        public let val: Float
        public let label: String
    }

    public static let qualityPresets: [QualityPreset] = [
        QualityPreset(val: 0.70, label: "0.70 - Tiêu chuẩn (Khuyên dùng)"),
        QualityPreset(val: 0.85, label: "0.85 - Sắc nét"),
        QualityPreset(val: 0.95, label: "0.95 - Tối đa")
    ]
    public static let defaultQuality: Float = 0.70
    private static let qualityDefaultsKey = "SloMoLive.videoQuality"
    private static let resolutionDefaultsKey = "SloMoLive.videoResolution"

    // MARK: - Bitrate do người dùng chọn (lưu UserDefaults)

    public struct BitratePreset: Hashable {
        public let mbps: Int
        public let label: String
    }

    public static let bitratePresets: [BitratePreset] = [
        BitratePreset(mbps: 6, label: "6 Mbps - Chuẩn (4G/Wi-Fi)"),
        BitratePreset(mbps: 8, label: "8 Mbps - Sắc nét"),
        BitratePreset(mbps: 10, label: "10 Mbps - Cực nét"),
        BitratePreset(mbps: 12, label: "12 Mbps - Wi-Fi mạnh")
    ]
    public static let defaultBitrateMbps = 6
    private static let minBitrateRatio = 0.30
    private static let bitrateDefaultsKey = "SloMoLive.streamBitrateMbps"
    private static let adaptiveDefaultsKey = "SloMoLive.streamAdaptiveBitrate"

    @Published public private(set) var selectedResolution: ResolutionPreset = {
        let saved = UserDefaults.standard.string(forKey: CameraManager.resolutionDefaultsKey) ?? ""
        return ResolutionPreset(rawValue: saved) ?? .p720_120
    }()

    @Published public private(set) var selectedQuality: Float = {
        let saved = UserDefaults.standard.float(forKey: CameraManager.qualityDefaultsKey)
        return (saved >= 0.5 && saved <= 1.0) ? saved : CameraManager.defaultQuality
    }()

    @Published public private(set) var selectedBitrateMbps: Int = {
        let saved = UserDefaults.standard.integer(forKey: CameraManager.bitrateDefaultsKey)
        return CameraManager.bitratePresets.contains(where: { $0.mbps == saved }) ? saved : CameraManager.defaultBitrateMbps
    }()

    @Published public private(set) var isAdaptiveBitrateEnabled: Bool =
        (UserDefaults.standard.object(forKey: CameraManager.adaptiveDefaultsKey) as? Bool) ?? true

    public func setResolution(_ preset: ResolutionPreset) {
        guard preset != selectedResolution else { return }
        selectedResolution = preset
        UserDefaults.standard.set(preset.rawValue, forKey: CameraManager.resolutionDefaultsKey)
        selectedBitrateMbps = preset.defaultTargetBitrateMbps
        UserDefaults.standard.set(selectedBitrateMbps, forKey: CameraManager.bitrateDefaultsKey)
        reconfigureCameraFormat()
    }

    public func setQuality(_ quality: Float) {
        guard quality != selectedQuality else { return }
        selectedQuality = quality
        UserDefaults.standard.set(quality, forKey: CameraManager.qualityDefaultsKey)
        applyBitrateChange()
    }

    public func setBitrate(_ mbps: Int) {
        guard CameraManager.bitratePresets.contains(where: { $0.mbps == mbps }), mbps != selectedBitrateMbps else { return }
        selectedBitrateMbps = mbps
        UserDefaults.standard.set(mbps, forKey: CameraManager.bitrateDefaultsKey)
        applyBitrateChange()
    }

    public func setAdaptiveBitrate(_ enabled: Bool) {
        guard enabled != isAdaptiveBitrateEnabled else { return }
        isAdaptiveBitrateEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: CameraManager.adaptiveDefaultsKey)
        applyBitrateChange()
    }

    private func applyBitrateChange() {
        RoiSyncManager.shared.currentBitrateMbps = Double(selectedBitrateMbps)
        if !streamKey.isEmpty && !rtmpIngestUrl.isEmpty && !isStreaming && !isConnecting {
            rebuildLiveSession()
        }
    }

    public func reconfigureCameraFormat() {
        sessionQueue.async { [weak self] in
            guard let self = self, let videoDevice = self.videoDeviceInput?.device else { return }
            do {
                try videoDevice.lockForConfiguration()
                let targetRates: [Double] = [self.selectedResolution.targetFPS, 120.0, 60.0]
                if let (format, fps) = self.selectBestHFRFormat(for: videoDevice, targetRates: targetRates) {
                    videoDevice.activeFormat = format
                    if format.supportedColorSpaces.contains(.sRGB) {
                        videoDevice.activeColorSpace = .sRGB
                    }
                    let timescale = Int32(fps)
                    videoDevice.activeVideoMinFrameDuration = CMTimeMake(value: 1, timescale: timescale)
                    videoDevice.activeVideoMaxFrameDuration = CMTimeMake(value: 1, timescale: timescale)
                    self.activeCaptureFPS = fps
                    DispatchQueue.main.async {
                        self.currentFPS = fps
                    }
                    print("[CameraManager] 🔄 Reconfigured camera format: \(self.selectedResolution.label) @ \(fps)fps")
                }
                videoDevice.unlockForConfiguration()
                if !self.streamKey.isEmpty && !self.rtmpIngestUrl.isEmpty && !self.isStreamingAtomic && !self.isConnecting {
                    self.rebuildLiveSession()
                }
            } catch {
                print("[CameraManager] ❌ Lỗi reconfigureCameraFormat: \(error.localizedDescription)")
            }
        }
    }

    /// FPS thực tế đang cấu hình trên phần cứng (đồng bộ tức thì trên sessionQueue để rebuildLiveSession đọc chính xác)
    private var activeCaptureFPS: Double = 120.0

    /// DEBUG: đếm số frame đã push để log realtime biết capture có chạy đều không.
    private var _frameCounter: Int = 0
    private var _previewFrameCounter: Int = 0

    /// Vị trí ống kính Cam Trước người dùng đã hiệu chỉnh (chạm lấy nét / bấm khóa), lưu lại cho lần mở app sau.
    private static let savedFrontLensKey = "SloMoLive.frontLensPosition"
    private static let defaultFrontLensPosition: Float = 0.35

    public static var current: CameraManager? = nil

    private var isMotionActive: Bool = false

    // Trạng thái tự động nối lại RTMP vô hạn khi rớt 4G/Wi-Fi quá 30s (vượt giới hạn reconnectCount=15 của LFLiveKit)
    private var shouldKeepStreaming: Bool = false
    private var autoReconnectWorkItem: DispatchWorkItem? = nil
    private var autoReconnectAttempt: Int = 0
    private var sessionAttemptId: Int = 0
    private var networkCancellables = Set<AnyCancellable>()

    public override init() {
        super.init()
        CameraManager.current = self
        RoiSyncManager.shared.currentThermalState = CameraManager.thermalCode(for: ProcessInfo.processInfo.thermalState)
        setupCameraSystemObservers()
        setupNetworkAutoReconnectObserver()
    }

    deinit {
        cancelAutoReconnect()
        networkCancellables.removeAll()
        stopMotionUpdates()
        removeCameraSystemObservers()
    }

    private func setupCameraSystemObservers() {
        let nc = NotificationCenter.default
        // Cố ý KHÔNG đăng ký kích hoạt lại AVAudioSession (.playAndRecord) vì Server dùng `-an` (bỏ âm thanh);
        // giữ nguyên VolumeObserver (.playback) để bấm phím cứng âm lượng vẫn hoạt động 100% mà không mở micro.
        nc.addObserver(
            self,
            selector: #selector(handleSubjectAreaDidChange),
            name: AVCaptureDevice.subjectAreaDidChangeNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleThermalStateDidChange),
            name: ProcessInfo.thermalStateDidChangeNotification,
            object: nil
        )
    }

    private func removeCameraSystemObservers() {
        let nc = NotificationCenter.default
        nc.removeObserver(self, name: AVCaptureDevice.subjectAreaDidChangeNotification, object: nil)
        nc.removeObserver(self, name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    }

    @objc private func handleThermalStateDidChange(notification: Notification) {
        let state = ProcessInfo.processInfo.thermalState
        let code = CameraManager.thermalCode(for: state)
        RoiSyncManager.shared.currentThermalState = code
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if !BlackScreenManager.shared.isActive {
                self.thermalState = state
            }
        }
        #if DEBUG
        print("[CameraManager] 🌡️ ThermalState changed -> \(code)")
        #endif
    }

    private func setupNetworkAutoReconnectObserver() {
        NetworkMonitor.shared.$isReachable
            .combineLatest(NetworkMonitor.shared.$currentInterface)
            .removeDuplicates { lhs, rhs in lhs.0 == rhs.0 && lhs.1 == rhs.1 }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] isReachable, _ in
                guard let self = self else { return }
                guard isReachable, self.shouldKeepStreaming else { return }
                guard !self.isStreaming && !self.isConnecting else { return }
                // Có mạng trở lại (hoặc vừa đổi Wi-Fi <-> 4G) khi người dùng vẫn đang Live -> nối lại ngay
                self.scheduleAutoReconnect(overrideDelay: 1.5)
            }
            .store(in: &networkCancellables)
    }

    private func cancelAutoReconnect() {
        let cancelWork = { [weak self] in
            self?.autoReconnectWorkItem?.cancel()
            self?.autoReconnectWorkItem = nil
        }
        if Thread.isMainThread {
            cancelWork()
        } else {
            DispatchQueue.main.async(execute: cancelWork)
        }
    }

    private func scheduleAutoReconnect(overrideDelay: TimeInterval? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.shouldKeepStreaming else { return }
            guard !self.isStreaming && !self.isConnecting else { return }
            guard !self.streamKey.isEmpty && !self.rtmpIngestUrl.isEmpty else { return }

            self.autoReconnectWorkItem?.cancel()
            self.autoReconnectWorkItem = nil

            let delay: TimeInterval
            if let ov = overrideDelay {
                delay = ov
            } else {
                let schedule: [TimeInterval] = [3.0, 5.0, 8.0, 12.0, 15.0]
                let idx = min(self.autoReconnectAttempt, schedule.count - 1)
                delay = schedule[idx]
                self.autoReconnectAttempt += 1
            }

            let work = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                guard self.shouldKeepStreaming, !self.isStreaming, !self.isConnecting else { return }
                guard NetworkMonitor.shared.isReachable else {
                    // Đang mất sóng hoàn toàn -> chờ NetworkMonitor báo có mạng trở lại (không đốt CPU thử liên tục)
                    return
                }
                print("[CameraManager] 🔄 Tự động nối lại RTMP (lần #\(self.autoReconnectAttempt))...")
                self.liveSession?.stopLive()
                self.liveSession?.running = false
                self.startLiveStream(isAutoReconnect: true)
            }
            self.autoReconnectWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
        }
    }

    @objc private func handleSubjectAreaDidChange(notification: Notification) {
        // Chỉ khôi phục autofocus nếu người dùng không khóa nét cố định
        guard !self.isFocusLocked else { return }
        self.resetContinuousFocus()
    }

    private func startMotionUpdates() {
        guard !isMotionActive else { return }
        isMotionActive = true
        if motionManager.isAccelerometerAvailable {
            motionManager.accelerometerUpdateInterval = 0.2
            motionManager.startAccelerometerUpdates(to: .main) { [weak self] data, error in
                guard let self = self, let acceleration = data?.acceleration else { return }
                self.handleAcceleration(acceleration)
            }
        } else {
            // Fallback sang UIDevice nếu thiết bị không hỗ trợ gia tốc kế (như simulator)
            UIDevice.current.beginGeneratingDeviceOrientationNotifications()
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(deviceOrientationDidChange),
                name: UIDevice.orientationDidChangeNotification,
                object: nil
            )
        }
    }

    public func pauseMotionUpdates() {
        guard isMotionActive else { return }
        isMotionActive = false
        if motionManager.isAccelerometerActive {
            motionManager.stopAccelerometerUpdates()
        }
        NotificationCenter.default.removeObserver(self, name: UIDevice.orientationDidChangeNotification, object: nil)
        UIDevice.current.endGeneratingDeviceOrientationNotifications()
    }

    private func stopMotionUpdates() {
        isMotionActive = false
        if motionManager.isAccelerometerActive {
            motionManager.stopAccelerometerUpdates()
        }
        NotificationCenter.default.removeObserver(self)
        UIDevice.current.endGeneratingDeviceOrientationNotifications()
    }

    @objc private func deviceOrientationDidChange() {
        guard !isStreamingAtomic && !isConnecting && flatPlacementMode == .auto else { return }
        let isFront = (self.cameraPosition == .front)
        let newOrientation: AVCaptureVideoOrientation
        switch UIDevice.current.orientation {
        case .landscapeLeft:
            newOrientation = isFront ? .landscapeLeft : .landscapeRight
        case .landscapeRight:
            newOrientation = isFront ? .landscapeRight : .landscapeLeft
        case .portraitUpsideDown:
            newOrientation = .portraitUpsideDown
        default:
            newOrientation = .portrait
        }
        if newOrientation != currentCaptureOrientation {
            currentCaptureOrientation = newOrientation
            updateVideoOrientation()
            if !streamKey.isEmpty && !rtmpIngestUrl.isEmpty {
                rebuildLiveSession()
            }
        }
    }

    /// Xử lý vector trọng lực đọc từ con quay gia tốc kế của iPhone.
    /// Nhận biết chính xác điện thoại đang nằm ngang hay đứng bất kể góc ngửa trên tripod hay khóa xoay iOS.
    private func handleAcceleration(_ acceleration: CMAcceleration) {
        // Trong lúc live stream: KHÔNG đổi orientation giữa chừng để tránh vỡ SPS/PPS của H.264 encoder
        guard !isStreamingAtomic && !isConnecting && flatPlacementMode == .auto else { return }

        let x = acceleration.x
        let y = acceleration.y
        let isFront = (self.cameraPosition == .front)

        let newOrientation: AVCaptureVideoOrientation
        if abs(x) > abs(y) {
            // Thiết bị đang nằm ngang (Landscape)
            // x > 0: đỉnh máy nghiêng sang trái (top left, home right) -> UIDeviceOrientation.landscapeLeft
            // Với camera sau: tương ứng AVCaptureVideoOrientation.landscapeRight
            // Với camera trước: đối xứng gương nên là .landscapeLeft
            if x > 0.15 {
                newOrientation = isFront ? .landscapeLeft : .landscapeRight
            } else if x < -0.15 {
                newOrientation = isFront ? .landscapeRight : .landscapeLeft
            } else {
                return
            }
        } else {
            // Thiết bị đang dựng đứng (Portrait)
            if y < -0.15 {
                newOrientation = .portrait
            } else if y > 0.15 {
                newOrientation = .portraitUpsideDown
            } else {
                return
            }
        }

        if newOrientation != currentCaptureOrientation {
            currentCaptureOrientation = newOrientation
            updateVideoOrientation()
            if !streamKey.isEmpty && !rtmpIngestUrl.isEmpty {
                rebuildLiveSession()
            }
        }
    }

    /// Cấu hình toàn diện video connection của AVCaptureVideoDataOutput:
    /// - Tắt hoàn toàn chống rung nội suy (tránh iOS crop và resample gây méo mờ khi chuyển động)
    /// - Tắt mirror ở nguồn (tránh resample thêm trên GPU, giao việc lật cho player)
    /// - Đồng bộ hướng quay orientation
    public func configureVideoOutputConnection() {
        guard let connection = self.videoDataOutput.connection(with: .video) else { return }
        if connection.isVideoOrientationSupported {
            connection.videoOrientation = self.currentCaptureOrientation
        }
        if connection.isVideoMirroringSupported {
            // Tắt mirror ở nguồn để tránh resample thêm trên GPU, player web/app đã có nút lật ảnh
            connection.isVideoMirrored = false
        }
        if connection.isVideoStabilizationSupported {
            connection.preferredVideoStabilizationMode = .off
        }
    }

    /// Đồng bộ videoOrientation của camera output theo orientation nhận diện từ cảm biến
    private func updateVideoOrientation() {
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            self.configureVideoOutputConnection()
            DispatchQueue.main.async {
                if let layer = VideoPreviewView.activePreviewLayer, let conn = layer.connection, conn.isVideoOrientationSupported {
                    conn.videoOrientation = self.currentCaptureOrientation
                }
            }
        }
    }

    /// Đồng bộ tức thời hướng quay theo UIWindowScene của iOS khi giao diện xoay ngang/dọc
    public func syncOrientationFromUI(_ targetOri: AVCaptureVideoOrientation) {
        guard !isConnecting && flatPlacementMode == .auto else { return }
        guard targetOri != currentCaptureOrientation else { return }
        currentCaptureOrientation = targetOri
        updateVideoOrientation()
        if !isStreamingAtomic && !streamKey.isEmpty && !rtmpIngestUrl.isEmpty {
            rebuildLiveSession()
        }
    }

    /// Cấu hình RTMP ingest + stream key trước khi bấm Start Live. App iOS lấy 2 giá trị này từ
    /// POST /api/stream/start (server trả `rtmpIngestUrl` + `streamKey` qua field session.streamKey).
    /// Trước đây có fallback "rtmp://localhost:1935/live" làm crash qua 5G — đã bỏ.
    public func configureRtmp(serverHost: String, port: Int = 1935, streamKey: String) {
        // Nếu server trả về host chỉ là "localhost" mà thiết bị đang ngoài mạng LAN (5G), vẫn cho qua
        // nhưng sẽ fail ở startLive() — error delegate sẽ báo lên UI. Không tự ý đổi sang IP khác.
        self.rtmpIngestUrl = "rtmp://\(serverHost):\(port)/live/"
        self.streamKey = streamKey
        rebuildLiveSession()
    }

    private func rebuildLiveSession() {
        // QUAN TRỌNG — FIX CRASH: LFLiveKit ném NSException ('audioConfiguration is nil') nếu truyền nil.
        // Luôn truyền dummy LFLiveAudioConfiguration.default() NHƯNG dùng captureType: .inputMaskVideo
        // và KHÔNG kích hoạt AVAudioSession (.playAndRecord) vì Server dùng `-an` (lọc bỏ âm thanh).
        // Kết quả: tắt hoàn toàn mạch thu micro + bộ mã hóa AAC 48kHz -> giảm nhiệt & pin rõ rệt!
        let audioCfg: LFLiveAudioConfiguration = LFLiveAudioConfiguration.default()
        audioCfg.numberOfChannels = 1
        audioCfg.audioSampleRate = ._48000Hz
        audioCfg.audioBitrate = ._64Kbps


        // QUAN TRỌNG: Khởi tạo trực tiếp LFLiveVideoConfiguration() thay vì gọi defaultConfiguration(for: .high3)
        // vì defaultConfiguration trong LFLiveKit gọi supportSessionPreset: tạo một AVCaptureSession phụ gắn đè
        // lên Camera Trước (AVCaptureDevicePositionFront), làm iOS reset activeFormat 1080p 120fps của Cam Trước!
        let videoCfg = LFLiveVideoConfiguration()
        videoCfg.autorotate = false
        videoCfg.videoSizeRespectingAspectRatio = false

        // Khớp hoàn hảo videoSize của bộ nén với resolution thực tế của camera (mặc định chuẩn Full HD 1920x1080).
        var captureWidth: CGFloat = CGFloat(selectedResolution.targetWidth)
        var captureHeight: CGFloat = CGFloat(selectedResolution.targetHeight)
        if let device = videoDeviceInput?.device {
            let dims = CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription)
            let maxDim = max(CGFloat(dims.width), CGFloat(dims.height))
            let minDim = min(CGFloat(dims.width), CGFloat(dims.height))
            if maxDim > 0 && minDim > 0 {
                captureWidth = maxDim
                captureHeight = minDim
            }
        }

        let isLandscape = (currentCaptureOrientation == .landscapeLeft || currentCaptureOrientation == .landscapeRight)
        let uiOrientation: UIInterfaceOrientation = {
            switch currentCaptureOrientation {
            case .landscapeLeft: return .landscapeLeft
            case .landscapeRight: return .landscapeRight
            case .portraitUpsideDown: return .portraitUpsideDown
            default: return .portrait
            }
        }()

        if isLandscape {
            videoCfg.videoSize = CGSize(width: captureWidth, height: captureHeight)
            videoCfg.outputImageOrientation = uiOrientation
        } else {
            videoCfg.videoSize = CGSize(width: captureHeight, height: captureWidth)
            videoCfg.outputImageOrientation = .portrait
        }

        let targetFps: UInt = max(30, UInt(activeCaptureFPS.rounded()))
        // Chuẩn Full HD 1080p 120fps Master Replay tối ưu cho cả 4G/5G và Cloudflare Tunnel:
        // - Keyframe: mỗi 0.5 giây (targetFps / 2 = 60 frames @ 120fps) khớp chuẩn 1:1 với phân đoạn HLS 0.5s
        //   để bấm Replay ăn ngay tức khắc tại mép Live không bị trễ nhịp.
        // - Target Bitrate: 6.0 Mbps (Peak 7.5 Mbps, Floor 4.5 Mbps): mỗi segment 0.5s chỉ ~350KB giúp đẩy qua 4G
        //   và tải qua Cloudflare Tunnel trong ~120ms (nhanh gấp 4 lần thời gian thực) mà vẫn giữ độ nét căng Full HD.
        // Chuẩn Full HD 1080p 120fps Master Replay tốc độ cao, hình ảnh siêu nét không vỡ hạt:
        // Target Bitrate: 16.0 Mbps (Peak 18.0 Mbps, Floor 10.0 Mbps).
        // Hardware VideoToolbox trên chip Apple A15-A18 chạy mát rượi nhờ kVTCompressionPropertyKey_RealTime
        // và không dùng B-frames (kVTCompressionPropertyKey_AllowFrameReordering = false) giúp giảm tải GPU/VRAM.
        // Chuẩn Full HD 1080p 120fps Master Replay tối ưu băng thông & nhiệt độ:
        // Target Bitrate: 12.0 Mbps (Peak 14.0 Mbps, Floor 8.0 Mbps) kết hợp Quality 0.95.
        // Mức 12 Mbps giải phóng đường truyền 4G/Wi-Fi không bị Bufferbloat (giữ Ping 15-25ms ổn định),
        // đồng thời chip phần cứng VideoToolbox hoạt động cực mát, không nóng máy.
        // Chuẩn Full HD 1080p 120fps Master Replay tối ưu hoàn hảo cho 4G & mát máy:
        // Target Bitrate: 8.5 Mbps (Peak 10.5 Mbps, Floor 6.0 Mbps) kết hợp Quality 0.95.
        // Mức 8.5 Mbps loại bỏ hoàn toàn Bufferbloat sóng di động, giữ Ping ổn định 15-25ms,
        // đồng thời phần cứng camera và chip nén chạy mát rượi suốt cả ngày.
        // Bitrate do người dùng chọn trên giao diện (mặc định 20 Mbps). Mức chọn là mức TỐI ĐA;
        // sàn = 60% mức chọn, chỉ dùng khi bật tự hạ bitrate lúc mạng yếu.
        let targetBitrate: UInt = UInt(selectedBitrateMbps) * 1_000_000
        let maxBitrate: UInt = UInt(Double(targetBitrate) * 1.334)
        let minBitrate: UInt = UInt(Double(targetBitrate) * CameraManager.minBitrateRatio)
        let gopFrames: UInt = max(1, targetFps / 2)

        // Đặt theo đúng thứ tự guard trong setter của LFLiveVideoConfiguration.m
        videoCfg.videoMaxFrameRate = targetFps
        videoCfg.videoFrameRate = targetFps
        videoCfg.videoMinFrameRate = max(1, targetFps - 1)
        // Keyframe 0.5s (targetFps / 2) khớp hoàn hảo với phân đoạn HLS 0.5s
        videoCfg.videoMaxKeyframeInterval = gopFrames
        videoCfg.videoMaxBitRate = maxBitrate
        videoCfg.videoBitRate = targetBitrate
        videoCfg.videoMinBitRate = minBitrate
        let encStr = "Enc: \(Int(videoCfg.videoSize.width))x\(Int(videoCfg.videoSize.height)) @ \(targetFps)fps (\(Double(targetBitrate) / 1_000_000)M)"
        DispatchQueue.main.async {
            self.debugEncoderInfo = encStr
        }
        print("[CameraManager] 🎬 LFLive encoder configured: [\(self.currentDevicePosition == .front ? "Cam Trước" : "Cam Sau")] \(targetFps)fps, size: \(Int(videoCfg.videoSize.width))x\(Int(videoCfg.videoSize.height)), 0.5s GOP Keyframe (\(gopFrames)f), bitrate \(Double(targetBitrate) / 1_000_000)Mbps (Max: \(Double(maxBitrate) / 1_000_000)Mbps, Floor: \(Double(minBitrate) / 1_000_000)Mbps, adaptive: \(isAdaptiveBitrateEnabled))")

        // Chỉ bật luồng Video (.inputMaskVideo) — KHÔNG mở micro & AAC encoder (Server lọc bỏ audio bằng `-an`),
        // Podfile đã vá LFLiveSession.m tự set hasCaptureAudio=YES trên keyframe video đầu tiên nên vẫn đẩy RTMP mượt.
        guard let session = LFLiveSession(
            audioConfiguration: audioCfg,
            videoConfiguration: videoCfg,
            captureType: .inputMaskVideo
        ) else {
            DispatchQueue.main.async {
                self.errorMessage = "Không khởi tạo được LFLiveSession (audio/video configuration không hợp lệ)."
            }
            return
        }
        // Tắt hoàn toàn thu âm micro để giảm nhiệt CPU/Audio DSP
        session.muted = true
        // Đồng bộ đúng vị trí camera thực tế (cam trước hoặc cam sau) cho pipeline LFLiveKit
        session.captureDevicePosition = self.currentDevicePosition

        // QUAN TRỌNG: PHẢI set delegate. Nếu delegate = nil, một số bản LFLiveKit (đặc biệt fork đã
        // vá cho iOS 14+) sẽ crash khi gọi sessionDidChangeState / session:didFailWithError mà
        // delegate chưa ai implement. Đây là một trong những nguyên nhân crash khi bấm Start Live.
        session.delegate = self
        // Tự động kết nối lại khi sóng 4G/5G bị ngắt quãng (thử lại mỗi 2s, tối đa 15 lần = 30s chịu đựng mất sóng)
        session.reconnectInterval = 2
        session.reconnectCount = 15
        // Tự hạ bitrate khi bộ đệm gửi RTMP dồn lại (mạng yếu) thay vì bỏ khung hình → live không giật.
        // Bước tăng/giảm đã được vá trong Podfile (giảm 1 Mbps, tăng 0.25 Mbps mỗi lần) để phản ứng kịp.
        session.adaptiveBitrate = isAdaptiveBitrateEnabled
        RoiSyncManager.shared.currentBitrateMbps = Double(selectedBitrateMbps)

        liveSession = session
    }

    @discardableResult
    public func configureAndActivateAudioSession() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            var audioOptions: AVAudioSession.CategoryOptions = [.defaultToSpeaker, .allowBluetoothA2DP]
            if #available(iOS 17.0, *) {
                audioOptions.insert(.allowBluetoothHFP)
            } else {
                audioOptions.insert(.allowBluetooth)
            }
            try session.setCategory(
                .playAndRecord,
                mode: .videoRecording,
                options: audioOptions
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            print("[CameraManager] 🎙️ Audio session configured & activated successfully")
            return true
        } catch {
            print("[CameraManager] ❌ Audio session config error: \(error.localizedDescription)")
            return false
        }
    }

    public func requestAudioPermissionIfNeeded(completion: ((Bool) -> Void)? = nil) {
        let recordPermission = AVAudioSession.sharedInstance().recordPermission
        switch recordPermission {
        case .granted:
            self.configureAndActivateAudioSession()
            completion?(true)
        case .denied:
            print("[CameraManager] ⚠️ Quyền Micro bị từ chối")
            completion?(false)
        case .undetermined:
            AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
                DispatchQueue.main.async {
                    if granted {
                        self?.configureAndActivateAudioSession()
                        self?.rebuildLiveSession()
                    }
                    completion?(granted)
                }
            }
        @unknown default:
            completion?(false)
        }
    }

    /// Tắt hẳn phiên camera 120fps & cảm biến chuyển động khi đăng xuất / về màn MB / ẩn xuống nền để chống nóng máy
    public func stopCameraSession() {
        let resetReconnect = { [weak self] in
            self?.shouldKeepStreaming = false
            self?.autoReconnectAttempt = 0
            self?.cancelAutoReconnect()
        }
        if Thread.isMainThread {
            resetReconnect()
        } else {
            DispatchQueue.main.async(execute: resetReconnect)
        }
        pauseMotionUpdates()
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            if self.captureSession.isRunning {
                self.captureSession.stopRunning()
                print("[CameraManager] ❄️ Đã tắt captureSession khi rời màn Live (giảm nhiệt độ & pin)")
            }
        }
    }

    public func setupCamera(completion: @escaping (Bool) -> Void) {
        startMotionUpdates()
        // Cố ý KHÔNG gọi requestAudioPermissionIfNeeded() để không kích hoạt AVAudioSession .playAndRecord gây nóng máy
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            self.configureAndStartSession(completion: completion)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                if granted {
                    self.configureAndStartSession(completion: completion)
                } else {
                    DispatchQueue.main.async {
                        self.errorMessage = "Bạn chưa cấp quyền Camera. Vào Cài đặt > Quyền riêng tư > Camera để bật."
                        completion(false)
                    }
                }
            }
        case .denied, .restricted:
            DispatchQueue.main.async {
                self.errorMessage = "Ứng dụng chưa được cấp quyền Camera. Vào Cài đặt > Quyền riêng tư > Camera để bật."
                completion(false)
            }
        @unknown default:
            DispatchQueue.main.async {
                self.errorMessage = "Không xác định được trạng thái quyền Camera."
                completion(false)
            }
        }
    }

    /// Chọn format HFR chuẩn 120fps/60fps:
    /// - Ưu tiên số 1 tuyệt đối: Full HD 1080p (1920x1080) Unbinned, định dạng 8-bit 420v chuẩn SDR
    ///   (loại bỏ x420 10-bit HDR để tránh sai lệch không gian màu BT.2020 làm tối/mờ hình trên 14 Pro Max).
    /// - Ưu tiên số 2: HD 720p (1280x720) nếu thiết bị không có 1080p ở mức FPS đó.
    private func selectBestHFRFormat(for device: AVCaptureDevice, targetRates: [Double]) -> (format: AVCaptureDevice.Format, fps: Double)? {
        let isFront = (device.position == .front)

        for targetRate in targetRates {
            var bestFormat: AVCaptureDevice.Format? = nil
            var bestScore: Int64 = -1

            for format in device.formats {
                let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
                let maxDim = max(dims.width, dims.height)
                let minDim = min(dims.width, dims.height)
                let subType = CMFormatDescriptionGetMediaSubType(format.formatDescription)

                // Chỉ chọn định dạng 8-bit YUV (420v / 420f), bỏ qua x420 (10-bit HDR) gây tối/đục màu khi encode H.264 8-bit
                let isVideoRange8Bit = (subType == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
                let isFullRange8Bit = (subType == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange)
                guard isVideoRange8Bit || isFullRange8Bit else { continue }

                for range in format.videoSupportedFrameRateRanges {
                    // minFrameDuration phải đủ nhanh (1/targetRate) VÀ maxFrameRate phải >= targetRate
                    if range.minFrameDuration <= CMTime(value: 1, timescale: CMTimeScale(targetRate)) &&
                       range.maxFrameRate >= targetRate {
                        
                        var score: Int64 = 0
                        let targetW = selectedResolution.targetWidth
                        let targetH = selectedResolution.targetHeight
                        if maxDim == targetW && minDim == targetH {
                            score = 1000 // Khớp chính xác độ phân giải người dùng chọn
                        } else if maxDim == 1280 && minDim == 720 {
                            score = 400
                        } else if maxDim == 1920 && minDim == 1080 {
                            score = 300
                        } else if maxDim <= 1920 {
                            score = 50
                        } else {
                            continue
                        }

                        // Ưu tiên định dạng Unbinned (không gộp pixel) để giữ độ sắc nét quang học tối đa
                        if !format.isVideoBinned {
                            score += 50
                        }

                        // Ưu tiên format ISP thế hệ mới (hỗ trợ dải màu rộng P3_D65 + Full Range 420f + maxISO cao ở cuối danh sách)
                        if format.supportedColorSpaces.contains(.sRGB) {
                            score += 30
                        }
                        if isVideoRange8Bit {
                            score += 40
                        }
                        score += Int64(format.maxISO / 100.0)

                        // Dùng >= để lấy format hiện đại nhất ở cuối mảng device.formats của Apple
                        if score >= bestScore {
                            bestScore = score
                            bestFormat = format
                        }
                    }
                }
            }

            if let fmt = bestFormat {
                let dims = CMVideoFormatDescriptionGetDimensions(fmt.formatDescription)
                let maxRate = fmt.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? 0
                let isBinned = fmt.isVideoBinned
                let minISO = fmt.minISO
                let maxISO = fmt.maxISO
                let infoStr = "\(isFront ? "Trước" : "Sau") \(dims.width)x\(dims.height) @ \(Int(targetRate))fps\(isBinned ? " (Binned)" : " (Unbinned)")"
                DispatchQueue.main.async {
                    self.debugFormatInfo = infoStr
                }
                print("[CameraManager] 🎯 Đã chọn format cho [\(isFront ? "Cam Trước" : "Cam Sau")]: Target \(targetRate)fps (Max \(maxRate)fps), Res: \(dims.width)x\(dims.height), Binned: \(isBinned), ISO: \(minISO)-\(maxISO)")
                return (fmt, targetRate)
            }
        }
        print("[CameraManager] ⚠️ Không tìm thấy format HFR nào cho [\(device.position == .front ? "Cam Trước" : "Cam Sau")] trong targetRates \(targetRates). Sẽ dùng activeFormat mặc định.")
        return nil
    }

    /// Hỗ trợ đầy đủ camera trước và sau (kể cả cụm Triple/Dual Camera trên các dòng iPhone Pro/Pro Max)
    private func preferredVideoDevice(for position: AVCaptureDevice.Position) -> AVCaptureDevice? {
        let deviceTypes: [AVCaptureDevice.DeviceType]
        if position == .back {
            deviceTypes = [
                .builtInWideAngleCamera,
                .builtInDualCamera,
                .builtInTripleCamera,
                .builtInDualWideCamera
            ]
        } else {
            deviceTypes = [
                .builtInTrueDepthCamera,
                .builtInWideAngleCamera
            ]
        }
        let discovery = AVCaptureDevice.DiscoverySession(
            deviceTypes: deviceTypes,
            mediaType: .video,
            position: position
        )

        let devices = discovery.devices
        guard !devices.isEmpty else {
            return AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
        }

        // Ưu tiên camera có frame-rate tối đa cao nhất (120/240fps); nếu bằng nhau, lấy camera có format
        // độ phân giải cao hơn. Việc chọn format chính xác vẫn do selectBestHFRFormat làm sau đó.
        return devices.max { lhs, rhs in
            let lhsMax = lhs.formats.flatMap(\.videoSupportedFrameRateRanges).map(\.maxFrameRate).max() ?? 0
            let rhsMax = rhs.formats.flatMap(\.videoSupportedFrameRateRanges).map(\.maxFrameRate).max() ?? 0
            return lhsMax < rhsMax
        }
    }

    private func configureAndStartSession(completion: @escaping (Bool) -> Void) {
        sessionQueue.async {
            if self.captureSession.isRunning {
                DispatchQueue.main.async { completion(true) }
                return
            }

            if self.videoDeviceInput != nil && !self.captureSession.inputs.isEmpty {
                self.captureSession.startRunning()
                DispatchQueue.main.async { completion(true) }
                return
            }

            self.captureSession.beginConfiguration()

            // Giữ nguyên quản lý màu tự động chuẩn của iOS (VideoToolbox sẽ tự quy đổi sang BT.709 bằng phần cứng)
            self.captureSession.automaticallyConfiguresCaptureDeviceForWideColor = true

            // Không để preset .high/.medium giới hạn activeFormat HFR. inputPriority cho phép
            // activeFormat 120/240fps của camera quyết định cấu hình capture thực tế.
            if self.captureSession.canSetSessionPreset(.inputPriority) {
                self.captureSession.sessionPreset = .inputPriority
            }

            // Khởi tạo theo vị trí camera đã lưu (ưu tiên Cam Sau cho góc nhìn và ánh sáng tốt nhất)
            let targetPosition = self.currentDevicePosition
            guard let videoDevice = self.preferredVideoDevice(for: targetPosition) else {
                DispatchQueue.main.async {
                    self.errorMessage = "Không tìm thấy camera \(targetPosition == .front ? "trước" : "sau")."
                    completion(false)
                }
                return
            }

            do {
                let videoInput = try AVCaptureDeviceInput(device: videoDevice)
                if self.captureSession.canAddInput(videoInput) {
                    self.captureSession.addInput(videoInput)
                    self.videoDeviceInput = videoInput
                } else {
                    DispatchQueue.main.async {
                        self.errorMessage = "Không thể thêm camera input."
                        completion(false)
                    }
                    return
                }

                try videoDevice.lockForConfiguration()

                // Chọn format HFR: Khóa chuẩn 120fps (mượt mà, thu sáng tốt trong phòng, bitrate tối ưu) → 60fps
                let targetRates: [Double] = [self.selectedResolution.targetFPS, 120.0, 60.0]
                let result = self.selectBestHFRFormat(for: videoDevice, targetRates: targetRates)

                if let (format, fps) = result {
                    videoDevice.activeFormat = format
                    if format.supportedColorSpaces.contains(.sRGB) {
                        videoDevice.activeColorSpace = .sRGB
                    }

                    // Đặt frame rate chính xác (đã được verify là format hỗ trợ)
                    let timescale = Int32(fps)
                    videoDevice.activeVideoMinFrameDuration = CMTimeMake(value: 1, timescale: timescale)
                    videoDevice.activeVideoMaxFrameDuration = CMTimeMake(value: 1, timescale: timescale)
                    self.activeCaptureFPS = fps

                    DispatchQueue.main.async {
                        self.currentFPS = fps
                        self.errorMessage = nil
                    }
                    print("[CameraManager] Đã set camera [\(targetPosition == .front ? "Trước" : "Sau")] ở \(fps)fps")
                } else {
                    // Fallback an toàn: dùng default format với 30fps
                    let timescale: Int32 = 30
                    videoDevice.activeVideoMinFrameDuration = CMTimeMake(value: 1, timescale: timescale)
                    videoDevice.activeVideoMaxFrameDuration = CMTimeMake(value: 1, timescale: timescale)
                    self.activeCaptureFPS = 30.0
                    DispatchQueue.main.async {
                        self.currentFPS = 30.0
                        self.errorMessage = "Thiết bị không hỗ trợ 60/120/240fps, dùng 30fps"
                    }
                    print("[CameraManager] Không tìm thấy format HFR, fallback 30fps")
                }

                // Tắt Low Light Boost nếu có để iOS không tự động tụt FPS hoặc kéo dài shutter time trong phòng
                if videoDevice.isLowLightBoostSupported {
                    videoDevice.automaticallyEnablesLowLightBoostWhenAvailable = false
                }

                // Tắt sửa méo hình học ống kính góc rộng (tránh ISP/GPU warp lại từng khung hình 120fps -> giảm nhiệt)
                if videoDevice.isGeometricDistortionCorrectionSupported {
                    videoDevice.isGeometricDistortionCorrectionEnabled = false
                }

                // Tắt hoàn toàn Video HDR để không chụp ghép đa phơi sáng (short + long) gây hiện tượng bóng ma kép (ghosting)
                if videoDevice.automaticallyAdjustsVideoHDREnabled {
                    videoDevice.automaticallyAdjustsVideoHDREnabled = false
                }
                if videoDevice.isVideoHDREnabled {
                    videoDevice.isVideoHDREnabled = false
                }

                // Mặc định khởi động ở chế độ Continuous Auto Focus toàn dải để tự lấy nét chuẩn theo khoảng cách thực tế (50cm-80cm).
                // Khi người dùng chạm vào màn hình (hoặc bấm nút Khóa Nét), hàm focus() sẽ khóa cứng tiêu cự tại vị trí đó.
                if videoDevice.isFocusModeSupported(.continuousAutoFocus) {
                    videoDevice.focusMode = .continuousAutoFocus
                    if videoDevice.isAutoFocusRangeRestrictionSupported {
                        videoDevice.autoFocusRangeRestriction = .near
                    }
                    videoDevice.isSubjectAreaChangeMonitoringEnabled = true
                    DispatchQueue.main.async {
                        self.isFocusLocked = false
                    }
                    print("[CameraManager] 🎯 [\(targetPosition == .front ? "Cam Trước" : "Cam Sau")]: Khởi động ở Continuous Auto Focus (tự lấy nét chuẩn theo khoảng cách thực tế)")
                }
                // Cấu hình phơi sáng tự động chuẩn mặc định của Apple (Auto Sáng 1/120s, thu sáng tối đa, ISO thấp)
                self.applyExposureSettings(device: videoDevice)

                if videoDevice.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
                    videoDevice.whiteBalanceMode = .continuousAutoWhiteBalance
                }

                videoDevice.unlockForConfiguration()

                if self.captureSession.canAddOutput(self.videoDataOutput) {
                    // Đặt alwaysDiscardsLateVideoFrames = false để AVFoundation dùng buffer pool nội bộ
                    // giữ lại mọi frame 120fps khi encoder bận nén Keyframe (>8.33ms), đảm bảo không rơi 1 frame nào khi tua lại.
                    self.videoDataOutput.alwaysDiscardsLateVideoFrames = false
                    // Dùng định dạng gốc phần cứng NV12 (BiPlanar 420 YpCbCr). VideoToolbox encode trực tiếp
                    // không qua chuyển đổi RGB <-> YUV, triệt tiêu hoàn toàn hiện tượng vỡ nét/mờ màu khi tua lại.
                    self.videoDataOutput.videoSettings = [
                        kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
                    ]
                    self.videoDataOutput.setSampleBufferDelegate(self, queue: self.videoOutputQueue)
                    self.captureSession.addOutput(self.videoDataOutput)

                    // Cấu hình video connection chuẩn: tắt chống rung, tắt mirror ở nguồn, đặt orientation
                    self.currentDevicePosition = targetPosition
                    self.configureVideoOutputConnection()
                } else {
                    DispatchQueue.main.async {
                        self.errorMessage = "Không thể thêm video output."
                        completion(false)
                    }
                    return
                }

                self.captureSession.commitConfiguration()
                self.streamEpochOffset = nil
                self.captureSession.startRunning()
                self.updateVideoOrientation()

                DispatchQueue.main.async {
                    self.cameraPosition = targetPosition
                    completion(true)
                }
            } catch {
                self.captureSession.commitConfiguration()
                DispatchQueue.main.async {
                    self.errorMessage = "Lỗi cấu hình Camera: \(error.localizedDescription)"
                    completion(false)
                }
            }
        }
    }

    public private(set) var currentDevicePosition: AVCaptureDevice.Position = {
        let saved = UserDefaults.standard.string(forKey: "saved_camera_position")
        return (saved == "front") ? .front : .back
    }()
    @Published public var cameraPosition: AVCaptureDevice.Position = {
        let saved = UserDefaults.standard.string(forKey: "saved_camera_position")
        return (saved == "front") ? .front : .back
    }()

    public func startLiveStream(isAutoReconnect: Bool = false) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.startLiveStream(isAutoReconnect: isAutoReconnect)
            }
            return
        }

        // Đồng bộ hướng camera và tái cấu hình encoder theo đúng hướng thực tế trước khi bấm Live
        updateVideoOrientation()
        rebuildLiveSession()

        // Bật RTMP push — server (NMS + FFmpeg) sẽ slice thành HLS .ts/.m3u8.
        guard let session = liveSession else {
            self.errorMessage = "Chưa khởi tạo LFLiveSession. Gọi configureRtmp(...) trước."
            return
        }
        if streamKey.isEmpty {
            self.errorMessage = "Chưa có stream key. Gọi configureRtmp(...) trước."
            return
        }
        if rtmpIngestUrl.isEmpty {
            self.errorMessage = "Chưa có RTMP ingest URL. Gọi configureRtmp(...) trước."
            return
        }
        guard !isConnecting, !isStreaming else { return }

        let url = "\(rtmpIngestUrl)\(streamKey)"

        // Validate URL hợp lệ trước khi đẩy vào LFLiveKit. Nếu URL là localhost mà thiết bị đang
        // dùng 5G, LFLiveKit sẽ không kết nối được -> báo lỗi rõ ràng thay vì crash.
        guard let parsedURL = URL(string: url), let host = parsedURL.host, !host.isEmpty else {
            self.errorMessage = "RTMP URL không hợp lệ: \(url)"
            return
        }

        // Nếu host là localhost / 127.0.0.1 mà server trả về như vậy, cảnh báo user.
        if host == "localhost" || host == "127.0.0.1" {
            print("[CameraManager] ⚠️ RTMP host là localhost — chỉ hoạt động khi iPhone cùng Wi-Fi với server. Nếu đang dùng 5G, cần server trả về IP công khai / tunnel.")
        }

        // Đánh dấu ý định duy trì Live (tự nối lại nếu 4G/Wi-Fi rớt > 30s) và dừng cảm biến gia tốc 5Hz để mát máy
        self.shouldKeepStreaming = true
        self.cancelAutoReconnect()
        if !isAutoReconnect {
            self.autoReconnectAttempt = 0
        }
        self.sessionAttemptId += 1
        let attemptId = self.sessionAttemptId
        self.pauseMotionUpdates()

        let stream = LFLiveStreamInfo()
        stream.url = url

        // DEBUG: reset frame counter khi bắt đầu session mới
        self._frameCounter = 0

        // Tránh việc UI cho phép bấm Start nhiều lần trong khi RTMP còn đang handshake.
        // Mỗi lần bấm trước đây tạo một stream key mới, khiến web player cố tải các phiên cũ.
        isConnecting = true
        errorMessage = nil

        // ĐẶT BẰNG TRUE: Cung cấp khung hình video H.264 ngay từ đầu tới MediaMTX (không mở micro/AAC)
        self.isStreamingAtomic = true
        session.muted = true

        // Với input video tự cung cấp, LFLiveKit chỉ xử lý pixel buffer khi session đang running.
        // Nếu không bật cờ này, RTMP vẫn có thể publish thành công nhưng pushVideo không sinh
        // packet H.264 nào — chính xác là trạng thái server đã ghi nhận.
        session.running = true

        // QUAN TRỌNG: session.startLive() thực hiện DNS resolve + TCP connect RTMP bên trong, có thể
        // BLOCK thread gọi vào cho tới khi timeout (mặc định hệ thống ~60-75s) nếu server không
        // reachable (firewall, sai host, mạng chặn...). Đẩy ra sessionQueue để UI vẫn phản hồi mượt.
        sessionQueue.async { [weak self] in
            print("[CameraManager] → Gọi LFLiveSession.startLive() với URL: \(url)")
            let startTimestamp = Date()
            session.startLive(stream)
            // Mở van video sau 0.5s nếu chưa nhận .start callback (đề phòng một số bản LFLiveKit không bắn callback)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                guard let self = self, self.sessionAttemptId == attemptId, self.isConnecting || self.isStreaming else { return }
                self.isStreamingAtomic = true
            }
            // Defensive timeout: nếu sau 15 giây mà delegate vẫn không báo .start -> dừng trạng thái chờ
            // và tự lên lịch nối lại nếu người dùng vẫn đang duy trì Live.
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                guard let self = self, self.sessionAttemptId == attemptId else { return }
                if !self.isStreaming {
                    print("[CameraManager] ⚠️ Timeout 15s — delegate không báo .start, kiểm tra network/server")
                    self.isStreamingAtomic = false
                    self.isConnecting = false
                    self.liveSession?.stopLive()
                    self.liveSession?.running = false
                    if self.errorMessage == nil {
                        self.errorMessage = "Không nhận được phản hồi .start từ LFLiveKit sau 15s. Đang tự động thử nối lại..."
                    }
                    if self.shouldKeepStreaming {
                        self.scheduleAutoReconnect()
                    }
                }
            }
            print("[CameraManager]   → startLive() returned sau \(Int(Date().timeIntervalSince(startTimestamp) * 1000))ms (chưa phải lúc live thật)")
        }
    }

    public func stopLiveStream() {
        let doStop = { [weak self] in
            guard let self = self else { return }
            self.shouldKeepStreaming = false
            self.autoReconnectAttempt = 0
            self.sessionAttemptId += 1
            self.cancelAutoReconnect()
            // Tắt atomic flag TRƯỚC để captureOutput ngừng push frame ngay lập tức.
            self.isStreamingAtomic = false
            self.liveSession?.stopLive()
            self.liveSession?.running = false
            self.isConnecting = false
            self.isStreaming = false
            // Khôi phục gia tốc kế nếu camera vẫn đang mở để căn khung hình cho lần live kế tiếp
            if self.captureSession.isRunning {
                self.startMotionUpdates()
            }
        }
        if Thread.isMainThread {
            doStop()
        } else {
            DispatchQueue.main.async(execute: doStop)
        }
    }

    public func switchCamera(completion: ((Bool) -> Void)? = nil) {
        let newPosition: AVCaptureDevice.Position = (self.currentDevicePosition == .back) ? .front : .back
        UserDefaults.standard.set(newPosition == .back ? "back" : "front", forKey: "saved_camera_position")
        sessionQueue.async {
            self.captureSession.beginConfiguration()

            if let currentInput = self.videoDeviceInput {
                self.captureSession.removeInput(currentInput)
            }

            guard let newDevice = self.preferredVideoDevice(for: newPosition) else {
                self.captureSession.commitConfiguration()
                DispatchQueue.main.async {
                    self.errorMessage = "Không tìm thấy camera \(newPosition == .front ? "trước" : "sau")."
                    completion?(false)
                }
                return
            }

            do {
                let newInput = try AVCaptureDeviceInput(device: newDevice)
                if self.captureSession.canAddInput(newInput) {
                    self.captureSession.addInput(newInput)
                    self.videoDeviceInput = newInput
                }

                do {
                    try newDevice.lockForConfiguration()
                    // Đồng bộ chuẩn targetRates [120, 60] cho cả cam trước và cam sau
                    let result = self.selectBestHFRFormat(for: newDevice, targetRates: [120.0, 60.0])
                    if let (format, fps) = result {
                        newDevice.activeFormat = format
                        if format.supportedColorSpaces.contains(.sRGB) {
                            newDevice.activeColorSpace = .sRGB
                        }
                        let targetTimescale = Int32(fps)
                        newDevice.activeVideoMinFrameDuration = CMTimeMake(value: 1, timescale: targetTimescale)
                        newDevice.activeVideoMaxFrameDuration = CMTimeMake(value: 1, timescale: targetTimescale)
                        self.activeCaptureFPS = fps
                        DispatchQueue.main.async { self.currentFPS = fps }
                    } else {
                        // Front camera thường không có HFR — fallback 30fps
                        newDevice.activeVideoMinFrameDuration = CMTimeMake(value: 1, timescale: 30)
                        newDevice.activeVideoMaxFrameDuration = CMTimeMake(value: 1, timescale: 30)
                        self.activeCaptureFPS = 30.0
                        DispatchQueue.main.async { self.currentFPS = 30.0 }
                    }

                    // Tắt Low Light Boost và sửa méo hình học ống kính góc rộng để giảm tải ISP 120fps
                    if newDevice.isLowLightBoostSupported {
                        newDevice.automaticallyEnablesLowLightBoostWhenAvailable = false
                    }
                    if newDevice.isGeometricDistortionCorrectionSupported {
                        newDevice.isGeometricDistortionCorrectionEnabled = false
                    }

                    // Tắt hoàn toàn Video HDR để không chụp ghép đa phơi sáng gây bóng ma
                    if newDevice.automaticallyAdjustsVideoHDREnabled {
                        newDevice.automaticallyAdjustsVideoHDREnabled = false
                    }
                    if newDevice.isVideoHDREnabled {
                        newDevice.isVideoHDREnabled = false
                    }

                    // Cấu hình tự động lấy nét và đo sáng liên tục toàn dải (cả gần và xa vô cực)
                    if newDevice.isFocusModeSupported(.continuousAutoFocus) {
                        newDevice.focusMode = .continuousAutoFocus
                    }
                    if newDevice.isAutoFocusRangeRestrictionSupported {
                        newDevice.autoFocusRangeRestriction = .near
                    }
                    // Cấu hình phơi sáng tối ưu theo vị trí camera (cam trước vs cam sau)
                    self.applyExposureSettings(device: newDevice)

                    if newDevice.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
                        newDevice.whiteBalanceMode = .continuousAutoWhiteBalance
                    }

                    newDevice.unlockForConfiguration()
                } catch {
                    print("[CameraManager] Không lock được device để set HFR: \(error)")
                }

                self.captureSession.commitConfiguration()
                // Cập nhật vị trí camera tức thì trên session queue trước khi rebuild encoder
                self.currentDevicePosition = newPosition
                // Cấu hình lại connection mới: tắt chống rung số (không crop/warp hình), tắt mirror nguồn
                self.configureVideoOutputConnection()
                self.liveSession?.captureDevicePosition = newPosition
                // Tái cấu hình lại Encoder RTMP khớp chuẩn 1:1 với camera mới (khi chưa phát live)
                if !self.streamKey.isEmpty && !self.rtmpIngestUrl.isEmpty && !self.isStreamingAtomic && !self.isConnecting {
                    self.rebuildLiveSession()
                }
                DispatchQueue.main.async {
                    self.cameraPosition = newPosition
                    self.currentZoomFactor = 1.0
                    completion?(true)
                }
            } catch {
                self.captureSession.commitConfiguration()
                DispatchQueue.main.async {
                    self.errorMessage = "Lỗi đổi camera: \(error.localizedDescription)"
                    completion?(false)
                }
            }
        }
    }

    /// Chuyển đổi tọa độ chuẩn hóa từ Web (0..1, 0..1 từ góc trên-trái khung hình video)
    /// sang không gian tọa độ cảm biến quang học của AVCaptureDevice (focusPointOfInterest / exposurePointOfInterest)
    public func convertVideoNormalizedPointToDevicePoint(_ normPoint: CGPoint) -> CGPoint {
        let isFront = (self.cameraPosition == .front)
        let orientation = self.currentCaptureOrientation

        switch orientation {
        case .portrait:
            if isFront {
                return CGPoint(x: normPoint.y, y: normPoint.x)
            } else {
                return CGPoint(x: normPoint.y, y: 1.0 - normPoint.x)
            }
        case .portraitUpsideDown:
            if isFront {
                return CGPoint(x: 1.0 - normPoint.y, y: 1.0 - normPoint.x)
            } else {
                return CGPoint(x: 1.0 - normPoint.y, y: normPoint.x)
            }
        case .landscapeRight:
            if isFront {
                return CGPoint(x: 1.0 - normPoint.x, y: normPoint.y)
            } else {
                return CGPoint(x: normPoint.x, y: normPoint.y)
            }
        case .landscapeLeft:
            if isFront {
                return CGPoint(x: normPoint.x, y: 1.0 - normPoint.y)
            } else {
                return CGPoint(x: 1.0 - normPoint.x, y: 1.0 - normPoint.y)
            }
        @unknown default:
            return CGPoint(x: normPoint.y, y: 1.0 - normPoint.x)
        }
    }

    /// Lấy nét từ xa qua Web (tự động chuyển đổi ma trận tọa độ cảm biến)
    public func focusFromRemote(normPoint: CGPoint, shouldLock: Bool = true) {
        let devicePoint = convertVideoNormalizedPointToDevicePoint(normPoint)
        print("[CameraManager] 🎯 Tap-to-Focus từ Web: norm=(\(String(format: "%.2f", normPoint.x)), \(String(format: "%.2f", normPoint.y))) -> sensor=(\(String(format: "%.2f", devicePoint.x)), \(String(format: "%.2f", devicePoint.y)))")
        focus(at: devicePoint, shouldLock: shouldLock)
    }

    /// Lấy nét tại điểm chạm và KHÓA CỨNG tiêu cự mặt bàn (ngăn hiện tượng đảo nét khi tay người chia bài đưa vào)
    public func focus(at devicePoint: CGPoint, shouldLock: Bool = false) {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            do {
                try device.lockForConfiguration()

                // Cấu hình điểm lấy nét
                if device.isFocusPointOfInterestSupported && device.isFocusModeSupported(.autoFocus) {
                    device.focusPointOfInterest = devicePoint
                    device.focusMode = .autoFocus
                }

                // Đo sáng ưu tiên vùng chạm nhưng vẫn giữ phơi sáng TỰ ĐỘNG LIÊN TỤC (không khóa cứng 1 lần như .autoExpose
                // để tránh ảnh bị tối/sáng sai khi ánh sáng phòng thay đổi). applyExposureSettings đặt lại exposureMode -> áp dụng POI.
                if device.isExposurePointOfInterestSupported {
                    device.exposurePointOfInterest = devicePoint
                }
                self.applyExposureSettings(device: device)

                if shouldLock {
                    // Tắt giám sát thay đổi vùng cảnh để KHÔNG tự động chuyển về Continuous Auto Focus khi tay người di chuyển
                    device.isSubjectAreaChangeMonitoringEnabled = false
                    // Khóa luôn cân bằng trắng để ISP không tính toán lại AWB 120 lần/giây khi tay chia bài lướt qua
                    if device.isWhiteBalanceModeSupported(.locked) {
                        device.whiteBalanceMode = .locked
                    }
                    DispatchQueue.main.async {
                        self.isFocusLocked = true
                    }
                    // .autoFocus lấy nét 1 lần rồi tự giữ nguyên -> chờ ống kính ổn định rồi lưu vị trí cho lần mở app sau
                    if device.position == .front {
                        self.sessionQueue.asyncAfter(deadline: .now() + 1.0) { [weak self] in
                            self?.persistFrontLensWhenSettled(attempt: 0)
                        }
                    }
                    print("[CameraManager] 🔒 Đã KHÓA NÉT + AWB cố định tại điểm chạm mặt bàn (Không đảo nét & giảm tải ISP)")
                } else {
                    if device.isSubjectAreaChangeMonitoringEnabled == false {
                        device.isSubjectAreaChangeMonitoringEnabled = true
                    }
                    if device.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
                        device.whiteBalanceMode = .continuousAutoWhiteBalance
                    }
                }

                device.unlockForConfiguration()
                print("[CameraManager] 🎯 Đã lấy nét & đo sáng tại điểm (\(String(format: "%.2f", devicePoint.x)), \(String(format: "%.2f", devicePoint.y)))")
            } catch {
                print("[CameraManager] Không thể lock device để lấy nét: \(error)")
            }
        }
    }




    /// Điều khiển bù trừ sáng (Exposure Bias) từ xa qua Web
    public func setRemoteExposure(bias: Float) {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            do {
                try device.lockForConfiguration()
                let clamped = max(device.minExposureTargetBias, min(bias, device.maxExposureTargetBias))
                device.setExposureTargetBias(clamped, completionHandler: nil)
                device.unlockForConfiguration()
                print("[CameraManager] ☀️ Đã chỉnh bù sáng từ xa: \(String(format: "%.1f", clamped)) EV")
            } catch {
                print("[CameraManager] Không thể lock device để chỉnh Exposure: \(error)")
            }
        }
    }

    /// Điều khiển thu phóng ống kính / cảm biến (videoZoomFactor) từ xa qua Web.
    /// Giới hạn trần 4.0x, gán trực tiếp (bỏ ramp 120fps gây nóng ISP & tăng đột biến bitrate H.264)
    /// và không kích hoạt re-render SwiftUI khi màn hình đen đang bật.
    public func setRemoteZoom(factor: CGFloat) {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            let minZoom = max(CGFloat(1.0), device.minAvailableVideoZoomFactor)
            let formatMax = device.activeFormat.videoMaxZoomFactor
            let maxZoom = min(min(device.maxAvailableVideoZoomFactor, formatMax), CGFloat(4.0))
            let clamped = max(minZoom, min(factor, maxZoom))
            guard abs(device.videoZoomFactor - clamped) >= 0.02 else { return }
            do {
                try device.lockForConfiguration()
                defer { device.unlockForConfiguration() }
                if device.isRampingVideoZoom {
                    device.cancelVideoZoomRamp()
                }
                device.videoZoomFactor = clamped
                DispatchQueue.main.async {
                    if !BlackScreenManager.shared.isActive {
                        self.currentZoomFactor = clamped
                    }
                }
                print("[CameraManager] 🔍 Đã thu phóng camera từ xa: \(String(format: "%.1fx", clamped)) (range \(String(format: "%.1f", minZoom))..\(String(format: "%.1f", maxZoom)))")
            } catch {
                print("[CameraManager] Không thể lock device để thu phóng Zoom: \(error)")
            }
        }
    }

    /// Mở khóa nét để chuyển về tự động lấy nét liên tục hoặc khóa nét tại chỗ
    public func toggleFocusLock() {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            do {
                try device.lockForConfiguration()
                if self.isFocusLocked {
                    // Mở khóa -> về lại continuous auto focus & AWB
                    if device.isFocusModeSupported(.continuousAutoFocus) {
                        device.focusMode = .continuousAutoFocus
                    }
                    if device.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
                        device.whiteBalanceMode = .continuousAutoWhiteBalance
                    }
                    self.applyExposureSettings(device: device)
                    device.isSubjectAreaChangeMonitoringEnabled = true
                    DispatchQueue.main.async {
                        self.isFocusLocked = false
                    }
                    print("[CameraManager] 🔄 Đã mở khóa nét -> Tự động lấy nét liên tục")
                } else {
                    // Khóa đúng vị trí ống kính hiện tại (vừa lấy nét xong) + khóa cân bằng trắng để giảm tải ISP 120fps
                    let lens = device.lensPosition
                    if device.isLockingFocusWithCustomLensPositionSupported {
                        device.setFocusModeLocked(lensPosition: lens, completionHandler: nil)
                    } else if device.isFocusModeSupported(.locked) {
                        device.focusMode = .locked
                    }
                    if device.isWhiteBalanceModeSupported(.locked) {
                        device.whiteBalanceMode = .locked
                    }
                    device.isSubjectAreaChangeMonitoringEnabled = false
                    if device.position == .front {
                        self.saveFrontLensPosition(lens)
                    }
                    DispatchQueue.main.async {
                        self.isFocusLocked = true
                    }
                    print("[CameraManager] 🔒 Đã khóa tiêu cự tại Lens=\(String(format: "%.2f", lens))")
                }
                device.unlockForConfiguration()
            } catch {
                print("[CameraManager] Lỗi toggle focus lock: \(error)")
            }
        }
    }

    // MARK: - Hiệu chỉnh & lưu vị trí ống kính Cam Trước

    private func savedFrontLensPosition() -> Float {
        if let n = UserDefaults.standard.object(forKey: CameraManager.savedFrontLensKey) as? NSNumber {
            let v = n.floatValue
            if v >= 0.0 && v <= 1.0 { return v }
        }
        return CameraManager.defaultFrontLensPosition
    }

    private func saveFrontLensPosition(_ lens: Float) {
        guard lens >= 0.0 && lens <= 1.0 else { return }
        UserDefaults.standard.set(lens, forKey: CameraManager.savedFrontLensKey)
        print("[CameraManager] 💾 Đã lưu vị trí nét Cam trước Lens=\(String(format: "%.2f", lens))")
    }

    /// Chạy trên sessionQueue: chờ ống kính lấy nét xong (tối đa ~2.5s) rồi lưu vị trí
    private func persistFrontLensWhenSettled(attempt: Int) {
        guard let device = videoDeviceInput?.device, device.position == .front, isFocusLocked else { return }
        if device.isAdjustingFocus && attempt < 3 {
            sessionQueue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                self?.persistFrontLensWhenSettled(attempt: attempt + 1)
            }
            return
        }
        saveFrontLensPosition(device.lensPosition)
    }

    /// Khôi phục chế độ tự động lấy nét liên tục (Continuous Auto Focus)
    public func resetContinuousFocus() {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            guard !self.isFocusLocked else { return }
            do {
                try device.lockForConfiguration()
                if device.isFocusModeSupported(.continuousAutoFocus) {
                    device.focusMode = .continuousAutoFocus
                }
                if device.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
                    device.whiteBalanceMode = .continuousAutoWhiteBalance
                }
                if device.isAutoFocusRangeRestrictionSupported {
                    device.autoFocusRangeRestriction = .near
                }
                self.applyExposureSettings(device: device)
                if device.isSubjectAreaChangeMonitoringEnabled {
                    device.isSubjectAreaChangeMonitoringEnabled = false
                }
                device.unlockForConfiguration()
                print("[CameraManager] 🔄 Khôi phục Continuous Auto Focus")
            } catch {
                print("[CameraManager] Lỗi reset auto focus: \(error)")
            }
        }
    }

    /// Áp dụng phơi sáng & dải màu hoàn toàn tự động chuẩn phần cứng Apple:
    /// - Không ép hạ Bias thủ công hay khóa dải màu hẹp sRGB (để ISP tự động dùng format Wide Color / Dynamic Tone Mapping gốc với maxISO cao).
    /// - Việc chuyển đổi không gian màu về chuẩn Rec.709 (BT.709) được thực hiện tự động bằng phần cứng tại bước encode H.264 (VTCompressionSession).
    public func applyExposureSettings(device: AVCaptureDevice) {
        // Luôn tắt Video HDR để tránh chồng ảnh kép ở 120fps
        if device.automaticallyAdjustsVideoHDREnabled {
            device.automaticallyAdjustsVideoHDREnabled = false
        }
        if device.isVideoHDREnabled {
            device.isVideoHDREnabled = false
        }

        let isFront = (device.position == .front)

        // Thiết lập bù sáng EV (Exposure Target Bias)
        let targetBias: Float
        let biasLabel: String
        switch self.exposureBiasLevel {
        case 1:
            targetBias = min(0.7, device.maxExposureTargetBias)
            biasLabel = "+0.7 EV ☀️"
        case 2:
            targetBias = min(1.5, device.maxExposureTargetBias)
            biasLabel = "+1.5 EV 🌟"
        default:
            targetBias = min(0.3, device.maxExposureTargetBias)
            biasLabel = "+0.3 EV ☀️"
        }
        device.setExposureTargetBias(targetBias, completionHandler: nil)
        DispatchQueue.main.async {
            self.exposureBiasText = biasLabel
        }

        if isFront {
            // Cam trước: Khi bật nút 1/240s ⚡ (mặc định bật), khóa cứng tốc độ màn trập tối đa 1/240s
            // để triệt tiêu hoàn toàn nhòe bóng (motion blur) khi chia/lật bài, giúp từng frame khi tua lại sắc nét tuyệt đối.
            // Khi tắt nút ⚡ -> nhả về .invalid (1/120s) để ưu tiên độ sáng tối đa trong phòng tối.
            if device.isExposureModeSupported(.continuousAutoExposure) {
                device.exposureMode = .continuousAutoExposure
            }

            let fastDuration = CMTimeMake(value: 1, timescale: 240)
            let useFast = self.isActionShutterEnabled
                && device.activeFormat.minExposureDuration <= fastDuration
                && device.activeFormat.maxExposureDuration >= fastDuration
            device.activeMaxExposureDuration = useFast ? fastDuration : .invalid

            let text = useFast ? "1/240s ⚡" : "Auto Sáng"
            DispatchQueue.main.async {
                self.currentShutterText = text
            }
            print("[CameraManager] ⚡ [Cam Trước] Auto Exposure (Bias \(targetBias)) | Màn trập: \(text)")
            return
        }

        // Cam Sau: Cảm biến lớn f/1.5-f/1.8 thu sáng mạnh.
        // Khi bật nút ⚡: Khóa màn trập 1/240s để bắt chuyển động nhanh
        // Khi tắt nút (Auto Sáng): Để màn trập tự do (lên tới 1/120s) và ISO tự động đẩy sáng tối ưu theo phòng
        if device.isExposureModeSupported(.continuousAutoExposure) {
            device.exposureMode = .continuousAutoExposure
            if self.isActionShutterEnabled {
                let fastDuration = CMTimeMake(value: 1, timescale: 240)
                if device.activeFormat.minExposureDuration <= fastDuration && device.activeFormat.maxExposureDuration >= fastDuration {
                    device.activeMaxExposureDuration = fastDuration
                    DispatchQueue.main.async {
                        self.currentShutterText = "1/240s ⚡"
                    }
                    print("[CameraManager] ⚡ Khóa Max Exposure [Cam Sau] ở 1/240s")
                } else {
                    let maxDuration = CMTimeMake(value: 1, timescale: 120)
                    device.activeMaxExposureDuration = maxDuration
                    DispatchQueue.main.async {
                        self.currentShutterText = "1/120s ⚡"
                    }
                }
            } else {
                device.activeMaxExposureDuration = .invalid
                DispatchQueue.main.async {
                    self.currentShutterText = "Auto Sáng"
                }
                print("[CameraManager] 🔄 Cam Sau: Auto Sáng (thu sáng tối đa trong phòng, Bias \(targetBias))")
            }
        } else if self.isActionShutterEnabled && device.isExposureModeSupported(.custom) {
            let shutterDenominator: Int32 = self.isActionShutterEnabled ? 240 : 120
            let maxDuration = CMTimeMake(value: 1, timescale: shutterDenominator)
            let minDur = device.activeFormat.minExposureDuration
            let maxDur = device.activeFormat.maxExposureDuration
            let clampedDuration = max(minDur, min(maxDuration, maxDur))

            let minISO = device.activeFormat.minISO
            let maxISO = device.activeFormat.maxISO
            let targetISO = max(minISO, min(800.0, maxISO))

            device.setExposureModeCustom(duration: clampedDuration, iso: targetISO) { _ in }
            DispatchQueue.main.async {
                self.currentShutterText = "1/\(shutterDenominator)s ⚡"
            }
            print("[CameraManager] ⚡ Đã áp dụng Shutter 1/\(shutterDenominator)s, ISO \(targetISO)")
        }
    }

    /// Bật/Tắt chế độ màn trập 1/240s
    public func toggleActionShutter() {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            do {
                try device.lockForConfiguration()
                self.isActionShutterEnabled = !self.isActionShutterEnabled
                self.applyExposureSettings(device: device)
                device.unlockForConfiguration()
            } catch {
                print("[CameraManager] Lỗi toggle action shutter: \(error)")
            }
        }
    }

    /// Chuyển đổi mức bù sáng EV: Chuẩn -> +0.7 EV (Sáng) -> +1.5 EV (Rất Sáng)
    public func cycleExposureBias() {
        sessionQueue.async { [weak self] in
            guard let self = self, let device = self.videoDeviceInput?.device else { return }
            do {
                try device.lockForConfiguration()
                self.exposureBiasLevel = (self.exposureBiasLevel + 1) % 3
                self.applyExposureSettings(device: device)
                device.unlockForConfiguration()
            } catch {
                print("[CameraManager] Lỗi cycle exposure bias: \(error)")
            }
        }
    }
}

// MARK: - AVCaptureVideoDataOutputSampleBufferDelegate

extension CameraManager: AVCaptureVideoDataOutputSampleBufferDelegate {
    public func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        autoreleasepool {
            guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

            // Đọc atomic flag thay vì @Published var isStreaming để tránh warning "publishing changes
            // from background threads" và truy cập thread-safe.
            // AI đã được gỡ bỏ hoàn toàn để giải phóng 100% CPU/GPU, iPhone chạy mát rượi

            guard isStreamingAtomic else { return }

            // Lấy timestamp phần cứng của frame từ sampleBuffer
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)

            // Log console chỉ chạy ở bản DEBUG để tránh tốn CPU format chuỗi + ghi os_log liên tục ở bản Release.
            #if DEBUG
            _frameCounter += 1
            if _frameCounter % 240 == 1 {
                print("[CameraManager] 📹 Pushed ~\(self._frameCounter) frames [\(self.currentDevicePosition == .front ? "Cam Trước" : "Cam Sau")], latest PTS=\(CMTimeGetSeconds(pts))s")
            }
            #endif

            // Bọc trong objc exception handler để nếu liveSession đã bị dealloc, queue đầy, hoặc
            // bất kỳ lỗi nội bộ nào của LFLiveKit, ta nuốt exception thay vì crash toàn app.
            // Swift không có try-catch cho ObjC exception gốc, nên ta đặt cờ atomic và để LFLiveKit
            // xử lý; nếu pushVideo trả về early do session invalid thì frame đó bị drop, không crash.
            let ptsMs = UInt64((CMTimeGetSeconds(pts) * 1000.0).rounded())
            liveSession?.pushVideo(pixelBuffer, timeStamp: ptsMs)
        }
    }
}

// MARK: - LFLiveSessionDelegate

/// Implement delegate để LFLiveKit không bị crash khi gọi callback. Trước đây không có delegate
/// -> nhiều fork LFLiveKit (đặc biệt bản vá cho iOS 14+) sẽ EXC_BAD_ACCESS khi sessionDidChangeState
/// hoặc session:didFailWithError được fire.
extension CameraManager: LFLiveSessionDelegate {
    public func liveSession(_ session: LFLiveSession?, liveStateDidChange state: LFLiveState) {
        // Bỏ qua callback trễ của phiên LFLiveSession CŨ (ví dụ sau khi đổi bitrate khi đang live:
        // phiên cũ bắn .stop sau khi phiên mới đã start) để không tắt nhầm luồng đang phát.
        if let s = session, let current = liveSession, s !== current {
            print("[LFLive] Bỏ qua state \(state.rawValue) từ phiên cũ")
            return
        }
        switch state {
        case .ready:
            print("[LFLive] Ready — chưa push")
        case .pending:
            print("[LFLive] Pending — đang kết nối RTMP server")
        case .start:
            print("[LFLive] Start — đang live")
            // Xác nhận UI đã live. Frame forwarding đã được mở ngay từ lúc bắt đầu kết nối
            // để tương thích với các bản LFLiveKit không gửi callback .start.
            self.isStreamingAtomic = true
            DispatchQueue.main.async {
                self.autoReconnectAttempt = 0
                self.cancelAutoReconnect()
                self.isConnecting = false
                self.errorMessage = nil
                self.isStreaming = true
            }
        case .error:
            print("[LFLive] Error — kết nối RTMP thất bại")
            self.isStreamingAtomic = false
            DispatchQueue.main.async {
                self.isConnecting = false
                self.isStreaming = false
                if self.shouldKeepStreaming {
                    self.errorMessage = "Mất kết nối RTMP, đang tự động nối lại..."
                    self.scheduleAutoReconnect()
                } else {
                    self.errorMessage = "Lỗi kết nối RTMP. Kiểm tra: (1) Server đang chạy? (2) IP/host đúng? (3) Nếu dùng 5G, phải có public URL / tunnel — không phải localhost."
                }
            }
        case .stop:
            print("[LFLive] Stop — đã dừng")
            self.isStreamingAtomic = false
            DispatchQueue.main.async {
                self.isConnecting = false
                self.isStreaming = false
                if self.shouldKeepStreaming {
                    self.scheduleAutoReconnect()
                }
            }
        case .refresh:
            // Case mới trong LFLiveState của bản LFLiveKit hiện tại — được bắn khi session tự
            // reconnect/refresh kết nối RTMP (ví dụ sau khi mạng chập chờn) mà không coi là lỗi
            // hẳn (.error) hay dừng hẳn (.stop). Không đổi isStreamingAtomic/isStreaming ở đây,
            // chỉ log để theo dõi; nếu sau đó fail thật, delegate sẽ tự bắn .error hoặc .stop.
            print("[LFLive] Refresh — đang làm mới kết nối RTMP")
        @unknown default:
            break
        }
    }

    public func liveSession(_ session: LFLiveSession?, debugInfo: LFLiveDebug?) {
        #if DEBUG
        if let info = debugInfo {
            print("[LFLive debug] \(info)")
        }
        #endif
    }

    public func liveSession(_ session: LFLiveSession?, errorCode: LFLiveSocketErrorCode, errorMessage msg: String?) {
        if let s = session, let current = liveSession, s !== current {
            print("[LFLive] Bỏ qua socket error [\(errorCode)] từ phiên cũ")
            return
        }
        print("[LFLive socket error] code=\(errorCode) msg=\(msg ?? "nil")")
        self.isStreamingAtomic = false
        DispatchQueue.main.async {
            self.isConnecting = false
            self.isStreaming = false
            if self.shouldKeepStreaming {
                self.errorMessage = "Mất kết nối RTMP [\(errorCode)], đang tự động nối lại..."
                self.scheduleAutoReconnect()
            } else {
                self.errorMessage = "Lỗi RTMP socket [\(errorCode)]: \(msg ?? "không rõ")"
            }
        }
    }
}


// MARK: - AI Detector Stub (Đã tắt hoàn toàn AI để giải phóng 100% tài nguyên CPU/GPU giúp iPhone chạy mát)
public class CardDetector: NSObject, ObservableObject {
    public static let shared = CardDetector()
    @Published public var isModelLoaded: Bool = false
    public func resetState() {}
    public func processFrame(pixelBuffer: CVPixelBuffer, normX: Double, normY: Double, normW: Double, normH: Double, isFront: Bool) {}
}
