import Foundation

/// The environment an app that Faro opens starts with (a terminal session that Faro opened once carried Faro's own
/// variables — its data folder, its port, its helper's modes — and tests run there read them as theirs). Everything
/// of the person's session, nothing of Faro's or its helpers'.
public enum LaunchEnv {
    static let own = ["FARO_", "MACCTL_", "CUA_"]

    public static func forApp(_ env: [String: String]) -> [String: String] {
        env.filter { key, _ in !own.contains { key.hasPrefix($0) } }
    }
}
