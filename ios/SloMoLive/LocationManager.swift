import Foundation
import CoreLocation

/// LocationManager (ĐÃ TẮT HOÀN TOÀN GPS):
/// Không khởi tạo CLLocationManager, không xin quyền vị trí và không chạy timer nền
/// để triệt tiêu 100% tải chip GNSS / định vị Wi-Fi gây nóng máy khi quay Live 120fps.
public class LocationManager: NSObject, ObservableObject {
    public static let shared = LocationManager()

    @Published public var lastKnownLocation: CLLocationCoordinate2D? = nil
    @Published public var authorizationStatus: CLAuthorizationStatus = .notDetermined
    public var onGpsUpdated: ((Double, Double) -> Void)? = nil

    private override init() {
        super.init()
    }

    public func requestPermissions() {}
    public func startTracking() {}
    public func stopTracking() {}
}
