import Foundation
import CoreLocation

/// LocationManager quản lý thu thập định vị GPS của thiết bị di động
/// và gửi liên tục về Server trong suốt quá trình phát Live Stream (Requirement 8a).
public class LocationManager: NSObject, ObservableObject, CLLocationManagerDelegate {
    public static let shared = LocationManager()
    private let locationManager = CLLocationManager()
    
    @Published public var lastKnownLocation: CLLocationCoordinate2D?
    @Published public var authorizationStatus: CLAuthorizationStatus = .notDetermined

    private var timer: Timer?
    private var isTrackingActive: Bool = false
    private var lastSentLocation: CLLocation?
    private var lastSentAt: Date?
    public var onGpsUpdated: ((Double, Double) -> Void)?

    private override init() {
        super.init()
        locationManager.delegate = self
        // Dùng độ chính xác 100m + chỉ lấy mẫu 1 lần khi bắt đầu Live (và kiểm tra nhẹ mỗi 120s)
        // để chip GPS tắt 99% thời gian, giảm nhiệt & tiết kiệm pin tối đa khi quay 120fps liên tục.
        locationManager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        locationManager.distanceFilter = 100
        locationManager.allowsBackgroundLocationUpdates = false
        locationManager.pausesLocationUpdatesAutomatically = true
    }

    public func requestPermissions() {
        locationManager.requestWhenInUseAuthorization()
    }

    public func startTracking() {
        let begin = { [weak self] in
            guard let self = self else { return }
            self.isTrackingActive = true
            self.lastSentLocation = nil
            self.lastSentAt = nil
            self.timer?.invalidate()

            // Nếu đã có tọa độ gần nhất và callback sẵn sàng, gửi ngay 1 lần để Server cập nhật tức thì
            if let loc = self.lastKnownLocation, let cb = self.onGpsUpdated {
                self.lastSentAt = Date()
                cb(loc.latitude, loc.longitude)
            }

            // Lấy 1 mẫu GPS duy nhất (iOS tự tắt chip GPS ngay sau khi nhận được tọa độ)
            self.locationManager.requestLocation()

            // Kiểm tra nhẹ mỗi 120s trên Main RunLoop (chỉ gửi HTTP POST nếu chưa gửi hoặc máy di chuyển >= 80m)
            self.timer = Timer.scheduledTimer(withTimeInterval: 120.0, repeats: true) { [weak self] _ in
                guard let self = self, self.isTrackingActive else { return }
                self.locationManager.requestLocation()
            }
        }
        if Thread.isMainThread {
            begin()
        } else {
            DispatchQueue.main.async(execute: begin)
        }
    }

    public func stopTracking() {
        let stop = { [weak self] in
            guard let self = self else { return }
            self.isTrackingActive = false
            self.locationManager.stopUpdatingLocation()
            self.timer?.invalidate()
            self.timer = nil
        }
        if Thread.isMainThread {
            stop()
        } else {
            DispatchQueue.main.async(execute: stop)
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        DispatchQueue.main.async {
            self.lastKnownLocation = location.coordinate
            guard self.isTrackingActive else { return }
            let now = Date()
            let shouldSend: Bool
            if let prevLoc = self.lastSentLocation, let prevAt = self.lastSentAt {
                let movedMeters = location.distance(from: prevLoc)
                shouldSend = (movedMeters >= 80.0 && now.timeIntervalSince(prevAt) >= 60.0)
            } else {
                shouldSend = true
            }
            if shouldSend {
                self.lastSentLocation = location
                self.lastSentAt = now
                self.onGpsUpdated?(location.coordinate.latitude, location.coordinate.longitude)
            }
        }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // Bắt buộc implement khi dùng requestLocation() để iOS không throw assertion error
        #if DEBUG
        print("[LocationManager] ⚠️ Không lấy được tọa độ GPS: \(error.localizedDescription)")
        #endif
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        DispatchQueue.main.async {
            self.authorizationStatus = manager.authorizationStatus
        }
    }
}
