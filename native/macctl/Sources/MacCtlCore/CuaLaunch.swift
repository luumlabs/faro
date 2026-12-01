import Foundation
import Darwin

/// How macctl runs the Cua Driver that ships inside Faro: which file, with which arguments and environment, where its
/// private files go and how often it may be started. Decisions only; the process is Sources/macctl/CuaDriver.swift.
public enum CuaLaunch {
    /// The driver tools Faro calls. The driver is started unable to run any other (its clipboard, scripting, app
    /// launching and killing, browser, recording and configuration tools stay shut, whoever asks).
    public static let tools = ["get_window_state", "click", "type_text", "set_value", "press_key", "scroll", "start_session"]

    /// The driver's policy file (CUA_DRIVER_POLICY_FILE): an allow-list, binding in every permission mode. Its
    /// «bounded» mode would be narrower still, but its manifest must name each app by bundle id and expires within a
    /// day; which apps the agent may touch is Faro's decision, made per action, not a list fixed at launch.
    public static var policy: String { "allow:\n" + tools.map { "  - \($0)\n" }.joined() }

    /// Where the driver may be, given macctl's own resolved path: beside it (inside the app, Contents/Resources/bin)
    /// or, in the development tree, native/cua/bin beside native/macctl/bin.
    public static func candidates(macctl: String) -> [String] {
        let bin = (macctl as NSString).deletingLastPathComponent
        var paths = [bin + "/cua-driver"]
        if bin.hasSuffix("/native/macctl/bin") { paths.append(String(bin.dropLast("macctl/bin".count)) + "cua/bin/cua-driver") }
        return paths
    }

    /// The driver that goes with this macctl, or nil when there is none: one of those files exactly, reached through
    /// no link (so it is in macctl's own folder, not wherever a link placed there points), a program that only its
    /// owner can rewrite.
    public static func executable(macctl: String) -> String? {
        guard let own = resolved(macctl) else { return nil }
        return candidates(macctl: own).first { path in
            var info = stat()
            return resolved(path) == path && lstat(path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFREG
                && (info.st_mode & 0o022) == 0 && access(path, X_OK) == 0
        }
    }

    private static func resolved(_ path: String) -> String? {
        guard let real = realpath(path, nil) else { return nil }
        defer { free(real) }
        return String(cString: real)
    }

    /// What the driver must answer about itself before anything is asked of it: that it offers exactly Faro's tools
    /// (`offered`: the names of its tool list) and that a tool outside them — `probe`, which has no effect and no
    /// argument — is turned away by the policy (`denial`: the result of calling it). The policy is a file, and a file
    /// can be rewritten between macctl writing it and the driver reading it; a driver that took another one is not
    /// Faro's driver.
    public static let probe = "list_windows"

    public static func policyHolds(offered: [String], denial: [String: Any]) -> Bool {
        guard offered.count == tools.count, Set(offered) == Set(tools), !tools.contains(probe),
              denial["isError"] as? Bool == true,
              (denial["structuredContent"] as? [String: Any])?["code"] as? String == "permission_denied",
              let content = denial["content"] as? [[String: Any]] else { return false }
        return content.contains { ($0["text"] as? String)?.contains("tool '\(probe)' is not allowed by the YAML policy") == true }
    }

    static let folderPrefix = "faro-cua."

    /// The template (mkdtemp) of the driver's private folder, in this user's temporary folder: its policy, its
    /// working directory and its own temporary files. The name carries the pid of the macctl that owns it.
    public static func folderTemplate(tmp: String, owner: pid_t) -> String {
        (tmp.hasSuffix("/") ? String(tmp.dropLast()) : tmp) + "/\(folderPrefix)\(owner).XXXXXX"
    }

    /// The pid of the macctl a private folder belonged to (to clear what one that was killed left behind), or nil
    /// for any other name.
    public static func folderOwner(_ name: String) -> pid_t? {
        guard name.hasPrefix(folderPrefix) else { return nil }
        let parts = name.dropFirst(folderPrefix.count).split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2, parts[1].count == 6, let pid = pid_t(parts[0]), pid > 0 else { return nil }
        return pid
    }

    /// The driver with its runtime in the very process macctl starts (`mcp --direct`), talking on that process's
    /// standard input and output and nowhere else: no daemon, no socket. A socket in a folder, however private, can be
    /// connected to by any program of this user in the instant between the driver listening and macctl removing it,
    /// and from there the driver acts with Faro's Accessibility and Screen Recording for whoever asks. `--embedded`:
    /// inside the host's permissions, no prompt or app of its own. It draws no cursor in this mode (Faro draws its own).
    ///
    /// What this mode does not have is the daemon's switch that refuses the driver's few scripting routes
    /// (`serve --no-automation-prompts`), through which macOS would ask her, in Faro's name, whether Faro may control
    /// another app. macctl does not ask the driver for what takes those routes (Cua.scripted, Cua.text).
    public static let arguments = ["mcp", "--direct", "--embedded"]

    /// The whole environment of the driver: nothing of macctl's own is passed on.
    ///   - HOME stays hers: the driver reads there whether macOS already lets the app capture windows, and without
    ///     that record it refuses to capture. Its own folder (~/.cua-driver) cannot be moved elsewhere; with the
    ///     switches below it writes nothing in it.
    ///   - Its permission mode is fixed here: the runtime takes it from the environment, never from a caller.
    ///   - No usage reports, no looking for updates (both are requests to the network), and it does not keep the
    ///     display awake on its own: whether the Mac stays awake is Faro's setting.
    /// It ends when its standard input closes, that is, when macctl drops it or ends, however it ends.
    public static func environment(home: String, folder: String) -> [String: String] {
        [
            "HOME": home, "PATH": "/usr/bin:/bin", "TMPDIR": folder,
            "CUA_DRIVER_EMBEDDED": "1",
            "CUA_DRIVER_PERMISSION_MODE": "standard",
            "CUA_DRIVER_POLICY_FILE": "\(folder)/policy.yaml",
            "CUA_DRIVER_RS_TELEMETRY_ENABLED": "0",
            "CUA_DRIVER_RS_UPDATE_CHECK": "0",
            "CUA_DRIVER_KEEP_DISPLAY_AWAKE": "0",
        ]
    }

    /// How often the driver may be started. One that keeps dying is left alone for a while and macctl's own input
    /// engine carries on, instead of a new process at every action.
    public struct Starts: Sendable {
        public static let limit = 3
        public static let window: TimeInterval = 300
        private var recent: [Date] = []

        public init() {}

        public mutating func allow(now: Date = Date()) -> Bool {
            recent.removeAll { now.timeIntervalSince($0) >= Self.window }
            guard recent.count < Self.limit else { return false }
            recent.append(now)
            return true
        }
    }
}
