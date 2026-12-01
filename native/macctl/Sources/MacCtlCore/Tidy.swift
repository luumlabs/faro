import Foundation

/// Putting away an app Faro started itself (`quit --tidy`): only the very process it started, and only while that
/// process is still Faro's. Decisions only; the app is asked to quit in Sources/macctl/Commands.swift.
public enum Tidy {
    /// A running process as it is told from any other: its pid and when it was launched (a pid is used again).
    public struct Process: Equatable, Sendable {
        public var pid: Int32
        /// Seconds since 1970, as `NSRunningApplication.launchDate` gives it.
        public var launched: Double?

        public init(pid: Int32, launched: Double?) {
            self.pid = pid; self.launched = launched
        }

        /// The same process: the same pid, launched within the same second.
        public func same(as other: Process) -> Bool {
            guard pid == other.pid, let mine = launched, let theirs = other.launched else { return false }
            return abs(mine - theirs) < 1
        }
    }

    /// Why an app is left as it is, or nil when it may be asked to quit: it is not the process Faro started (she quit
    /// it and opened it again), she has it in front, or she brought it in front herself since Faro started it.
    /// `opened`: what Faro noted when it started the app; without it, only the app in front is told.
    public static func kept(running: Process, opened: Process?, frontmost: Bool, hers: Bool) -> String? {
        if let opened, !running.same(as: opened) { return "another process" }
        if frontmost { return "in front" }
        return hers ? "she used it" : nil
    }
}

/// Which apps she brought to the front by her own hand, from the activations the workspace reports. One the helper
/// asked for itself a moment before is its own, and one that comes with an app's launch is the launch's.
public struct Activations: Sendable {
    /// How long after the helper asks for an app in front, or after an app is launched, its coming to the front is
    /// not taken as hers.
    public static let grace: TimeInterval = 5

    private var asked: [Int32: Date] = [:]
    private var hers: [Tidy.Process] = []

    public init() {}

    /// The helper is about to bring this app to the front itself.
    public mutating func helperAsks(_ pid: Int32, at: Date = Date()) {
        asked = asked.filter { at.timeIntervalSince($0.value) < Activations.grace }
        asked[pid] = at
    }

    /// The workspace says this app came to the front. True when it was her doing (the server is told, so what she
    /// did survives a restart of the helper).
    @discardableResult
    public mutating func activated(_ app: Tidy.Process, at: Date = Date()) -> Bool {
        if let own = asked[app.pid], at.timeIntervalSince(own) < Activations.grace { return false }
        if let launched = app.launched, at.timeIntervalSince1970 - launched < Activations.grace { return false }
        hers.removeAll { $0.pid == app.pid }
        hers.append(app)
        if hers.count > 200 { hers.removeFirst() }
        return true
    }

    /// Whether she brought this very process to the front herself.
    public func byHer(_ app: Tidy.Process) -> Bool {
        hers.contains { $0.same(as: app) }
    }
}
