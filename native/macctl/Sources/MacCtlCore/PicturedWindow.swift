import CoreGraphics
import Foundation

/// A step's x/y are pixels of a capture of one window, turned into screen points from where that window was then
/// (the server's toScreen). Once it moved or closed, those points are somewhere else: nothing is pressed there.
public enum PicturedWindow {
    /// Why the step's point no longer falls where the model saw it, or nil. `at`: the window's origin in the capture;
    /// `now`: its frame now (nil: gone).
    public static func stale(at: CGPoint, now: CGRect?) -> String? {
        guard let now else { return "the window these pixels were captured from is no longer there" }
        if abs(now.origin.x - at.x) > 1 || abs(now.origin.y - at.y) > 1 { return "the window moved since the capture these pixels come from" }
        return nil
    }
}
