import Foundation
import CoreGraphics

/// The driver takes a click by point only as a pixel of its own capture of that window, never as a point of the
/// screen. This is that capture: accepted only when it shows exactly the requested process and window, whole, where
/// macctl sees the window too. Its image is not kept.
public struct CuaCapture {
    /// Consumed by the click that uses it: a capture grounds one action.
    public let id: String
    let bounds: CGRect
    let width: Int
    let height: Int

    public static func parse(_ result: [String: Any], pid: Int, window: Int, bounds: CGRect) -> CuaCapture? {
        guard result["isError"] as? Bool != true, let state = result["structuredContent"] as? [String: Any],
              state["screenshot_frame_valid"] as? Bool == true, state["degraded"] as? Bool != true, state["escalation"] == nil,
              state["pid"] as? Int == pid, state["window_id"] as? Int == window,
              let id = state["capture_id"] as? String, !id.isEmpty,
              let frame = state["window_bounds"] as? [String: Any],
              let x = frame["x"] as? Double, let y = frame["y"] as? Double,
              let w = frame["width"] as? Double, let h = frame["height"] as? Double,
              bounds.width > 0, bounds.height > 0,
              zip([x, y, w, h], [bounds.minX, bounds.minY, bounds.width, bounds.height]).allSatisfy({ $0.isFinite && abs($0 - $1) <= 2 }),
              let width = state["screenshot_width"] as? Int, let height = state["screenshot_height"] as? Int,
              width > 0, height > 0 else { return nil }
        return CuaCapture(id: id, bounds: CGRect(x: x, y: y, width: w, height: h), width: width, height: height)
    }

    /// The pixel of the capture that shows this point of the screen, or nil for a point outside the window.
    public func pixel(for point: CGPoint) -> CGPoint? {
        guard bounds.contains(point) else { return nil }
        return CGPoint(x: (point.x - bounds.minX) * Double(width) / bounds.width,
                       y: (point.y - bounds.minY) * Double(height) / bounds.height)
    }
}
