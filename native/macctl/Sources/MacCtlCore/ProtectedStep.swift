import Foundation

/// What a request needs from an installed protected access before it runs (Sources/macctl/ProtectedAccess.before).
/// Decisions only: the checks themselves are there.
public enum ProtectedStep: Equatable, Sendable {
    /// Says or changes nothing of her apps: status, settings, ending Faro's own session or handoff.
    case administrative
    /// Puts away an app Faro opened itself (`quit --tidy`), after its task's scope has closed (the server's tidyMac).
    /// Without a scope, so only on a Mac she unlocked herself with no protected task on it, which the broker confirms.
    case tidy
    /// Everything else: the task's own scope, granted by the Faro app.
    case scoped

    private static let administrativeCommands: Set<String> = [
        "ping", "hello", "status", "permissions", "config", "calendar", "protected_status", "protected_end", "live_return", "handoff_end",
    ]

    public init(command: String, args: [String: Any]) {
        // A flag counts as the helper's own parser reads it (Serve.legacy): a JSON true.
        func flag(_ name: String) -> Bool { (args[name] as? NSNumber)?.boolValue == true }
        if Self.administrativeCommands.contains(command) {
            self = .administrative
        } else if command == "session", (args["op"] as? String)?.lowercased() == "end" {
            // Hides Faro's own overlay and lets the Mac sleep again: what its idle timer does after 12 seconds.
            self = .administrative
        } else if command == "quit", flag("tidy"), !flag("force"), args["_protected"] == nil {
            self = .tidy
        } else {
            self = .scoped
        }
    }
}
