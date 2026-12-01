import Foundation
import CoreGraphics

/// Accept only a successful, display-only image of the requested process/window. No desktop fallback.
public struct CuaPreview {
    public let data: Data
    public let width: Int
    public let height: Int

    public static func parse(_ reply: [String: Any], pid: Int, window: Int, bounds: CGRect) -> CuaPreview? {
        guard reply["ok"] as? Bool == true,
              let result = reply["result"] as? [String: Any], result["isError"] as? Bool != true,
              let state = result["structuredContent"] as? [String: Any],
              state["display_only"] as? Bool == true, state["screenshot_frame_valid"] as? Bool == true,
              state["degraded"] as? Bool != true, state["escalation"] == nil,
              state["pid"] as? Int == pid, state["window_id"] as? Int == window,
              let frame = state["window_bounds"] as? [String: Any],
              let x = frame["x"] as? Double, let y = frame["y"] as? Double,
              let w = frame["width"] as? Double, let h = frame["height"] as? Double,
              zip([x, y, w, h], [bounds.minX, bounds.minY, bounds.width, bounds.height]).allSatisfy({ $0.isFinite && abs($0 - $1) <= 2 }),
              let width = state["screenshot_width"] as? Int, let height = state["screenshot_height"] as? Int,
              width > 0, height > 0, width <= 1280, height <= 1280,
              let content = result["content"] as? [[String: Any]] else { return nil }
        let images = content.filter { $0["type"] as? String == "image" }
        guard images.count == 1, images[0]["mimeType"] as? String == "image/png",
              let encoded = images[0]["data"] as? String, encoded.utf8.count < 8_000_000,
              let data = Data(base64Encoded: encoded), data.count < 6_000_000,
              data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else { return nil }
        return CuaPreview(data: data, width: width, height: height)
    }
}
