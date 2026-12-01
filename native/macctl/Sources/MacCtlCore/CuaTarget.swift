import Foundation
import CoreGraphics

/// Match the observed element, never a pressable ancestor that happens to contain its center.
public enum CuaTarget {
    public static func token(elements: [[String: Any]], role: String, frame: CGRect) -> String? {
        guard !role.isEmpty, frame.width > 0, frame.height > 0 else { return nil }
        let matches = elements.filter { element in
            guard element["role"] as? String == role, let f = element["frame"] as? [String: Any],
                  let x = f["x"] as? Double, let y = f["y"] as? Double,
                  let w = f["w"] as? Double, let h = f["h"] as? Double else { return false }
            return zip([x,y,w,h], [frame.minX,frame.minY,frame.width,frame.height]).allSatisfy { $0.isFinite && abs($0 - $1) <= 2 }
        }
        return matches.count == 1 ? matches[0]["element_token"] as? String : nil
    }
}
