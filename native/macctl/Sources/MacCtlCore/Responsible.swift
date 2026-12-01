import Foundation

/*
 * Whose permission macOS checks. Accessibility and Screen Recording are not granted to the process that asks but
 * to its "responsible" process: the app the person launched, which every program it starts (and every program those
 * start) inherits. macctl runs under Faro's server, which runs under Faro.app, so macOS looks at Faro's row in
 * System Settings (bundle id com.faro.desktop, its code requirement), never at macctl's own identity. In
 * development it is Electron's row, and from a terminal the terminal's.
 */

/// The app macOS attributes this process's privacy checks to.
public struct ResponsibleApp: Equatable, Sendable {
    public var pid: Int32
    /// The .app bundle, or the bare executable when it is not inside one.
    public var path: String
    public var name: String
    public var bundleId: String?
    public var teamId: String?
    /// Ad hoc signed (or unsigned): macOS remembers its permission by the binary's hash, so every rebuild loses it.
    public var adhoc: Bool
    /// macctl was started on its own (by launchd, or disclaimed): its own row decides.
    public var isSelf: Bool

    public init(pid: Int32, path: String, name: String, bundleId: String?, teamId: String?, adhoc: Bool, isSelf: Bool = false) {
        self.pid = pid
        self.path = path
        self.name = name
        self.bundleId = bundleId
        self.teamId = teamId
        self.adhoc = adhoc
        self.isSelf = isSelf
    }

    /// The bundle an executable runs from: `/A/Faro.app/Contents/MacOS/Faro` → `/A/Faro.app`; nil for a bare binary.
    public static func bundlePath(forExecutable exe: String) -> String? {
        let parts = (exe as NSString).pathComponents
        guard parts.count >= 4 else { return nil }
        let n = parts.count
        guard parts[n - 2] == "MacOS", parts[n - 3] == "Contents", parts[n - 4].lowercased().hasSuffix(".app") else { return nil }
        return NSString.path(withComponents: Array(parts[0...(n - 4)]))
    }

    public var json: JSON {
        var o = JSONObject()
        o.set("pid", .int(Int(pid)))
        o.set("name", .string(name))
        o.set("bundleId", .from(bundleId))
        o.set("path", .string(path))
        o.set("teamId", .from(teamId))
        o.set("adhoc", .bool(adhoc))
        o.set("self", .bool(isSelf))
        return o.json
    }

    /// Where the person switches it on, for this app, in English (the server words it in Spanish).
    public func hint(for pane: PrivacyPane) -> String {
        let who = bundleId.map { "\(name) (\($0))" } ?? name
        let whose = isSelf ? "macctl itself (it was started on its own, not by an app)" : "\(who), the app that started macctl (not macctl itself)"
        var s = "macOS checks \(pane.english) for \(whose): turn \(name) on in System Settings > Privacy & Security > \(pane.english)."
        s += " If \(name) is already on there, the entry belongs to an older build: remove it with − and add it again."
        if adhoc { s += " \(name) is signed ad hoc, so macOS forgets the permission at every rebuild." }
        return s
    }
}

public enum PrivacyPane: String, Sendable {
    case accessibility
    case screenRecording

    public var english: String {
        switch self {
        case .accessibility: return "Accessibility"
        case .screenRecording: return "Screen & System Audio Recording"
        }
    }
}

/// Steps that press something (a button, a key, a menu, a line break typed into a field): their effect may take a
/// moment to show, and an agent that reads "unchanged" too soon presses again (a message sent twice).
public enum StepKind {
    static let pressing: Set<String> = ["click", "secondary", "perform_secondary_action", "press", "menu", "drag"]
    static let navigationKeys: Set<String> = [
        "tab", "shift+tab", "escape", "esc", "up", "down", "left", "right", "arrow_up", "arrow_down", "arrow_left",
        "arrow_right", "page_up", "page_down", "pageup", "pagedown", "home", "end",
    ]

    public static func presses(action: String, text: String?, key: String?) -> Bool {
        let a = action.lowercased()
        if pressing.contains(a) { return true }
        if a == "key" || a == "press_key" { return !navigationKeys.contains((key ?? "").lowercased()) }
        if a == "type" || a == "type_text" || a == "paste" { return (text ?? "").contains(where: { $0 == "\n" || $0 == "\r" }) }
        return false
    }
}
