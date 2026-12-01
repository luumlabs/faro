import Foundation

/// The keys of one step sent with an app brought to the front (global events go to whatever is in front): each goes
/// only while that app still is. Once another app came to the front (she clicked hers), none of the rest goes, even if
/// the app comes back: they would land in the middle of what she is doing. Keys sent to one process always go.
public struct KeyGate: Sendable {
    public private(set) var lost = false
    public private(set) var sent = 0

    public init() {}

    /// Whether the next key goes; `inFront` is asked only for a key sent to the front app.
    public mutating func next(toProcess: Bool, inFront: () -> Bool) -> Bool {
        if !toProcess {
            if lost { return false }
            if !inFront() { lost = true; return false }
        }
        sent += 1
        return true
    }
}
