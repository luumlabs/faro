import Foundation

/// How long she has been away from the Mac, without counting Faro's own keys. macOS's idle reading for the session
/// counts every event posted into it, so the keys Faro types with an app in front would read as her coming back.
/// Two sources tell hers apart: the Esc watcher's event tap, which sees each event and whether Faro marked it
/// (`saw`); and, when the newest event in the session is not Faro's last posted one, that event (`idle`).
/// Times are seconds on one monotonic clock.
public struct PresenceClock: Sendable {
    /// Faro's last event posted into her session (to the front app, not to one process).
    public private(set) var ours: Double?
    /// Her last input as last known.
    public private(set) var hers: Double?
    /// An event this close after Faro's last one is taken for Faro's (the session stamps it a moment later).
    public static let slack = 0.25

    public init() {}

    public mutating func posted(at t: Double) { ours = max(ours ?? t, t) }

    /// An event of hers (not marked as Faro's) seen at `t`.
    public mutating func saw(hersAt t: Double) { hers = max(hers ?? t, t) }

    /// Seconds since her last input. `combined`: the session's seconds since its last event of any kind, read at `now`.
    public mutating func idle(combined: Double, now: Double) -> Double {
        let last = now - combined
        if let ours, last <= ours + Self.slack {
            // The newest event is Faro's own: hers is the last one known before it (unknown: the reading stands).
            guard let hers else { return combined }
            return max(0, now - hers)
        }
        saw(hersAt: last)
        return max(0, now - (hers ?? last))
    }
}
