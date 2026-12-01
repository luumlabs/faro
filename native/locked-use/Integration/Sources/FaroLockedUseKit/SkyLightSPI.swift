import CoreGraphics
import Darwin

/// The only event-encoding SPI needed by the adapted lock-screen interactor.
/// No generic SkyLight controller or unlock SPI is included. A missing symbol
/// stops activation; the signed component/OS validation must be repeated after
/// an update. Reference: MIT upstream SkyLightSPI.swift, pinned in upstream.json.
final class SkyLightSPI: @unchecked Sendable {
    static let shared = SkyLightSPI()
    typealias SetLocation = @convention(c) (UnsafeMutableRawPointer?, Double, Double) -> Void
    private let handle: UnsafeMutableRawPointer?
    private let setLocation: SetLocation?

    private init() {
        handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW | RTLD_LOCAL)
        setLocation = handle.flatMap { dlsym($0, "CGEventSetWindowLocation") }.map { unsafeBitCast($0, to: SetLocation.self) }
    }

    func setWindowLocation(_ event: CGEvent, point: CGPoint) throws {
        guard let setLocation, point.x.isFinite, point.y.isFinite else {
            throw ComputerUseError.stateUnavailable("Window event encoding is unavailable on this macOS build")
        }
        setLocation(Unmanaged.passUnretained(event).toOpaque(), point.x, point.y)
    }
}
