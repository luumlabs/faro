import Foundation

/// State shared with the Esc watcher's thread and the stdin reader. Everything behind one lock.
public final class Flags: @unchecked Sendable {
    public static let shared = Flags()
    private let lock = NSLock()
    private var book = CancelBook()
    private var _abort = false
    private var _interruptions = 0
    private var _active = false

    public init() {}

    private func with<T>(_ f: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return f()
    }

    /// The agent is acting right now (the overlay is up): only then does Esc mean "stop".
    public var active: Bool {
        get { with { _active } }
        set { with { _active = newValue } }
    }

    /// An in-flight action should stop at its next step (typing checks between characters).
    public var abortRequested: Bool { with { _abort } }

    public func begin(_ session: String?) {
        with {
            book.begin(session)
            _abort = false
            _active = true
        }
    }

    /// What one cancel stopped: the session now refused, and whether it is the one acting (its overlay comes down).
    public struct Cancelled: Equatable, Sendable {
        public var session: String?
        public var wasCurrent: Bool
    }

    /// Stops a session: it stays refused until the server starts another one. Without one (Esc, the lock), the session
    /// that acted last. With one (the server stopping that run), exactly that one: an act of it still waiting in the
    /// queue is refused when it comes up, and another run that acted last is left alone.
    @discardableResult
    public func cancel(session: String? = nil) -> Cancelled {
        with {
            let target = session ?? book.current
            let current = target == book.current
            if current {
                _abort = true
                _active = false
            }
            if let session { book.cancel(session: session) } else { book.cancelCurrent() }
            return Cancelled(session: target, wasCurrent: current)
        }
    }

    public func isCancelled(_ session: String?) -> Bool {
        with { book.isCancelled(session) }
    }

    public func clearAbort() { with { _abort = false } }
    /// «Tomar el control» on its way: counted, so an act that began before it stops at its next step even when the
    /// abort flag is cleared meanwhile (Session.touch clears it for every step of a running session).
    public func interrupt() { with { _abort = true; _interruptions += 1 } }
    public var interruptions: Int { with { _interruptions } }
}
