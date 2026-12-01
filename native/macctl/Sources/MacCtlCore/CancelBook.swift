import Foundation

/// Which agent sessions were stopped, and whether a stop reaches the action in progress. Her Esc and the screen
/// locking stop whatever session is acting now; the server stops one run by its session, and only that one: an
/// action of another run that acted last is never the one stopped, and the stopped run's requests still waiting in
/// the queue are refused when their turn comes (Session.checkCanAct). Not thread-safe: Flags holds it behind a lock.
public struct CancelBook: Sendable {
    /// The session that acts now (the last one that began).
    public private(set) var current: String?
    private var cancelled = Set<String>()
    private static let limit = 500

    public init() {}

    public mutating func begin(_ session: String?) {
        current = session
    }

    /// Esc, the screen locking: the session acting now is stopped. Returns it.
    @discardableResult
    public mutating func cancelCurrent() -> String? {
        if let current { remember(current) }
        return current
    }

    /// The server stopping one run: that session is refused from now on. True when it is the one acting now (then
    /// the action in progress stops too).
    @discardableResult
    public mutating func cancel(session: String) -> Bool {
        remember(session)
        return session == current
    }

    public func isCancelled(_ session: String?) -> Bool {
        guard let session else { return false }
        return cancelled.contains(session)
    }

    /// Kept bounded: a long-lived helper forgets the oldest stops all at once, never the one just made.
    private mutating func remember(_ session: String) {
        if cancelled.count >= Self.limit { cancelled.removeAll() }
        cancelled.insert(session)
    }
}
