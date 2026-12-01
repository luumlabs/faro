import AppKit
import ApplicationServices
import MacCtlCore
import Security

enum Perm {
    /// Names the app whose row in System Settings decides (MacCtlCore/Responsible.swift): under Faro, Faro.app.
    static var accessibilityHint: String {
        Responsible.current()?.hint(for: .accessibility)
            ?? "macctl lacks Accessibility permission. Grant it to the app that launches macctl in System Settings > Privacy & Security > Accessibility."
    }
    static var screenHint: String {
        Responsible.current()?.hint(for: .screenRecording)
            ?? "macctl lacks Screen Recording permission. Grant it to the app that launches macctl in System Settings > Privacy & Security > Screen & System Audio Recording."
    }

    static var accessibility: Bool { AXIsProcessTrusted() }
    static var screenRecording: Bool { CGPreflightScreenCaptureAccess() }

    /// What `permissions`, `status` and the `ready` event report: both permissions and whose they are.
    static func report() -> [(String, JSON)] {
        [("accessibility", .bool(accessibility)), ("screenRecording", .bool(screenRecording)),
         ("responsible", Responsible.current()?.json ?? .null)]
    }

    static func requireAccessibility() throws {
        guard AXIsProcessTrusted() else { throw MacCtlError(ErrorCode.noAccessibility, accessibilityHint) }
        AXH.setGlobalTimeout()
    }

    /// Posting synthetic input is silently dropped without Accessibility trust, so refuse up front.
    static func requireEventPosting() throws {
        guard AXIsProcessTrusted() || CGPreflightPostEventAccess() else {
            throw MacCtlError(ErrorCode.noAccessibility, accessibilityHint)
        }
    }

    static func requireScreenRecording() throws {
        guard CGPreflightScreenCaptureAccess() else { throw MacCtlError(ErrorCode.noScreenRecording, screenHint) }
    }

    /// Asks macOS to put the app on its privacy lists (it shows there switched off, for her to switch on).
    /// `screenOnly`: just Screen Recording. This request is what makes the app appear on that list at all.
    static func prompt(screenOnly: Bool = false) {
        if !screenOnly {
            let opts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(opts)
        }
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    }
}

/// The app macOS checks this process's privacy permissions against (see MacCtlCore/Responsible.swift). Read with
/// the responsibility call macOS itself uses (looked up at run time; nil if it ever goes away) and the code signature
/// on disk. Nothing here prompts or touches the privacy database.
enum Responsible {
    private typealias ResponsibleFor = @convention(c) (pid_t) -> pid_t
    nonisolated(unsafe) private static var cached: ResponsibleApp??

    static func current() -> ResponsibleApp? {
        if let c = cached { return c }
        let r = lookup()
        cached = .some(r)
        return r
    }

    private static func lookup() -> ResponsibleApp? {
        guard let sym = dlsym(dlopen(nil, RTLD_NOW), "responsibility_get_pid_responsible_for_pid") else { return nil }
        let pid = unsafeBitCast(sym, to: ResponsibleFor.self)(getpid())
        guard pid > 0 else { return nil }
        var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return nil }
        let exe = String(cString: buf)
        let bundlePath = ResponsibleApp.bundlePath(forExecutable: exe)
        let path = bundlePath ?? exe
        let bundle = bundlePath.flatMap { Bundle(path: $0) }
        let name = (bundle?.localizedInfoDictionary?["CFBundleDisplayName"] as? String)
            ?? (bundle?.infoDictionary?["CFBundleDisplayName"] as? String)
            ?? (bundle?.infoDictionary?["CFBundleName"] as? String)
            ?? ((path as NSString).lastPathComponent as NSString).deletingPathExtension
        var team: String?
        var adhoc = true
        var code: SecStaticCode?
        if SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code) == errSecSuccess, let code {
            var info: CFDictionary?
            if SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
               let d = info as? [String: Any]
            {
                team = d[kSecCodeInfoTeamIdentifier as String] as? String
                let flags = (d[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
                // kSecCodeSignatureAdhoc = 0x2; no team means no certificate either.
                adhoc = flags & 0x2 != 0 || team == nil
            }
        }
        return ResponsibleApp(pid: pid, path: path, name: name, bundleId: bundle?.bundleIdentifier, teamId: team, adhoc: adhoc, isSelf: pid == getpid())
    }
}

/// Which apps she brought to the front herself, as far as this process saw: the resident helper watches the
/// workspace, and `quit --tidy` leaves those alone (MacCtlCore/Tidy.swift). From any thread.
enum Front {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var seen = Activations()

    static func watch() {
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            let process = Apps.process(app)
            // Her doing: the server hears it too, because the helper that comes after this one knows nothing of it.
            if with({ $0.activated(process) }) {
                Writer.event("hers", [("pid", .int(Int(process.pid))), ("launched", .from(process.launched))])
            }
        }
    }

    /// The helper is about to bring this app to the front itself: not her doing.
    static func helperAsks(_ pid: pid_t) { with { $0.helperAsks(pid) } }

    static func byHer(_ app: Tidy.Process) -> Bool { with { $0.byHer(app) } }

    private static func with<T>(_ body: (inout Activations) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(&seen)
    }
}

enum Apps {
    static func name(_ a: NSRunningApplication) -> String {
        a.localizedName
            ?? a.bundleURL?.deletingPathExtension().lastPathComponent
            ?? a.executableURL?.lastPathComponent
            ?? "pid \(a.processIdentifier)"
    }

    static func info(_ a: NSRunningApplication) -> JSON {
        ["name": .string(name(a)), "bundleId": .from(a.bundleIdentifier), "pid": .int(Int(a.processIdentifier))]
    }

    /// The process an app is, as it is told from any other of that app: its pid and when it was launched. What goes
    /// back with `launched` (the server keeps it for `quit --tidy`), and what `quit --tidy` compares.
    static func process(_ a: NSRunningApplication) -> Tidy.Process {
        Tidy.Process(pid: a.processIdentifier, launched: a.launchDate?.timeIntervalSince1970)
    }

    static func running() -> [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }
    }

    static func records(_ apps: [NSRunningApplication]) -> [AppRecord] {
        let front = frontmost()?.processIdentifier
        return apps.map {
            AppRecord(
                name: name($0), bundleId: $0.bundleIdentifier, pid: $0.processIdentifier,
                regular: $0.activationPolicy == .regular, active: $0.processIdentifier == front)
        }
    }

    static func find(_ query: String, allowPrefix: Bool = true) -> NSRunningApplication? {
        let apps = running()
        guard let m = AppMatcher.match(query, in: records(apps), allowPrefix: allowPrefix) else { return nil }
        return apps.first { $0.processIdentifier == m.pid }
    }

    /// `--app` value, or the frontmost app when omitted.
    static func resolve(_ query: String?, allowPrefix: Bool = true) throws -> NSRunningApplication {
        if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            guard let a = find(q, allowPrefix: allowPrefix) else {
                throw MacCtlError(ErrorCode.appNotFound, "no running app matches '\(q)' (see `macctl apps`; launch it with `macctl open --app`)")
            }
            return a
        }
        guard let f = frontmost() else {
            throw MacCtlError(ErrorCode.appNotFound, "could not determine the frontmost app; pass --app")
        }
        return f
    }

    static func frontmost() -> NSRunningApplication? {
        if AXIsProcessTrusted() {
            let sys = AXUIElementCreateSystemWide()
            AXUIElementSetMessagingTimeout(sys, AXH.messagingTimeout)
            if let el = AXH.element(AXH.get(sys, kAXFocusedApplicationAttribute)) {
                var pid: pid_t = 0
                if AXUIElementGetPid(el, &pid) == .success, let a = NSRunningApplication(processIdentifier: pid) {
                    return a
                }
            }
        }
        // Let NSWorkspace process pending activation notifications first.
        RunLoop.current.run(until: Date().addingTimeInterval(0.01))
        return NSWorkspace.shared.frontmostApplication.flatMap { NSRunningApplication(processIdentifier: $0.processIdentifier) }
    }

    static func isFrontmost(_ pid: pid_t) -> Bool { frontmost()?.processIdentifier == pid }

    static func isAlive(_ pid: pid_t) -> Bool {
        if kill(pid, 0) == 0 { return true }
        return errno == EPERM
    }

    /// Lets the run loop process pending work for `seconds`, sleeping (not spinning) when the
    /// run loop has no input sources and returns immediately.
    static func pause(_ seconds: Double) {
        let until = Date().addingTimeInterval(seconds)
        RunLoop.current.run(until: until)
        let remaining = until.timeIntervalSinceNow
        if remaining > 0 { Thread.sleep(forTimeInterval: remaining) }
    }

    /// Polls `cond` every `interval` seconds until true or timeout.
    @discardableResult
    static func wait(timeout: Double, interval: Double = 0.05, _ cond: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while true {
            if cond() { return true }
            if Date() >= end { return false }
            pause(min(interval, max(0.001, end.timeIntervalSinceNow)))
        }
    }

    /// NSRunningApplication instances don't refresh their KVO state without an AppKit run loop,
    /// so ask a fresh instance.
    static func isFinishedLaunching(_ pid: pid_t) -> Bool {
        guard let fresh = NSRunningApplication(processIdentifier: pid) else { return !isAlive(pid) }
        return fresh.isFinishedLaunching || fresh.isTerminated
    }

    /// Brings the app (and optionally a specific window, un-minimizing/raising it) to the front.
    static func activate(_ app: NSRunningApplication, window: AXUIElement? = nil) async -> Bool {
        let pid = app.processIdentifier
        // Record helper-initiated activation before unhide/unminimize/raise so OS activation events never blame the user.
        Front.helperAsks(pid)
        if app.isHidden { app.unhide() }
        if let window, AXIsProcessTrusted() {
            if AXH.bool(AXH.get(window, kAXMinimizedAttribute)) == true {
                AXH.set(window, kAXMinimizedAttribute, kCFBooleanFalse)
                _ = Apps.wait(timeout: 0.4, interval: 0.04) { AXH.bool(AXH.get(window, kAXMinimizedAttribute)) != true }
            }
            AXH.set(window, kAXMainAttribute, kCFBooleanTrue)
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        }
        if isFrontmost(pid) { return true }
        _ = app.activate(options: [.activateAllWindows])
        if wait(timeout: 1.0, { isFrontmost(pid) }) {
            if let window, AXIsProcessTrusted() { AXUIElementPerformAction(window, kAXRaiseAction as CFString) }
            return true
        }
        if AXIsProcessTrusted() {
            let el = AXH.appElement(pid)
            AXH.set(el, kAXFrontmostAttribute, kCFBooleanTrue)
            if wait(timeout: 1.0, { isFrontmost(pid) }) {
                if let window { AXUIElementPerformAction(window, kAXRaiseAction as CFString) }
                return true
            }
        }
        if let url = app.bundleURL {
            let cfg = NSWorkspace.OpenConfiguration()
            // Without Faro's own variables (LaunchEnv).
            cfg.environment = LaunchEnv.forApp(ProcessInfo.processInfo.environment)
            cfg.activates = true
            _ = try? await NSWorkspace.shared.openApplication(at: url, configuration: cfg)
            if wait(timeout: 2.0, { isFrontmost(pid) }) {
                if let window, AXIsProcessTrusted() { AXUIElementPerformAction(window, kAXRaiseAction as CFString) }
                return true
            }
        }
        return isFrontmost(pid)
    }

    // MARK: Installed apps

    static var searchDirs: [URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return [
            "/Applications", "/Applications/Utilities", "/System/Applications",
            "/System/Applications/Utilities", home.appendingPathComponent("Applications").path,
            "/System/Library/CoreServices/Applications", "/System/Library/CoreServices",
            "/System/Volumes/Preboot/Cryptexes/App/System/Applications",
        ].map { URL(fileURLWithPath: $0, isDirectory: true) }
    }

    /// True for a bundle inside the standard application folders (links resolved). Anything else (a bundle an agent
    /// wrote into its work folder from Faro's sandboxed shell) would run outside that sandbox, as the person.
    static func isInstalledLocation(_ url: URL) -> Bool {
        let path = url.resolvingSymlinksInPath().standardizedFileURL.path
        return searchDirs.contains { dir in
            let d = dir.resolvingSymlinksInPath().standardizedFileURL.path
            return path.hasPrefix(d.hasSuffix("/") ? d : d + "/")
        }
    }

    /// Finds an installed app bundle by path, bundle id, file name, or localized display name. Paths and bundle ids
    /// resolve only to bundles in the standard application folders.
    static func findInstalled(_ query: String) -> URL? {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let fm = FileManager.default
        if q.contains("/") {
            let url = URL(fileURLWithPath: (q as NSString).expandingTildeInPath)
            return fm.fileExists(atPath: url.path) && url.pathExtension.lowercased() == "app" && isInstalledLocation(url) ? url : nil
        }
        if q.contains("."), !q.contains(" "), !q.lowercased().hasSuffix(".app"),
           let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: q), isInstalledLocation(url)
        {
            return url
        }
        var base = q
        if base.lowercased().hasSuffix(".app") { base = String(base.dropLast(4)) }
        let fold = { (s: String) in s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil) }
        let target = fold(base)

        var candidates: [URL] = []
        for dir in searchDirs {
            guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { continue }
            candidates += items.filter { $0.pathExtension == "app" }
        }
        // 1) bundle file name
        if let hit = candidates.first(where: { fold($0.deletingPathExtension().lastPathComponent) == target }) {
            return hit
        }
        // 2) localized display name / bundle name
        for url in candidates {
            if fold((fm.displayName(atPath: url.path) as NSString).deletingPathExtension) == target { return url }
            if let b = Bundle(url: url) {
                let names = [b.localizedInfoDictionary?["CFBundleDisplayName"], b.localizedInfoDictionary?["CFBundleName"],
                             b.infoDictionary?["CFBundleDisplayName"], b.infoDictionary?["CFBundleName"]]
                if names.contains(where: { ($0 as? String).map(fold) == target }) { return url }
            }
        }
        return nil
    }
}

enum Safety {
    /// Built-in list (secrets, Faro, terminals unless MACCTL_ALLOW_RUNNERS=1) plus the caller's MACCTL_DENY. Read once,
    /// when the helper starts: Faro starts a new one when the person changes mode.
    static let deny = DenyList.standard(
        env: ProcessInfo.processInfo.environment["MACCTL_DENY"],
        allowRunners: ProcessInfo.processInfo.environment["MACCTL_ALLOW_RUNNERS"] == "1")

    static func check(_ app: NSRunningApplication, action: String) throws {
        if deny.isDenied(app.bundleIdentifier) {
            throw MacCtlError(
                ErrorCode.denied,
                "refusing to \(action): \(Apps.name(app)) (\(app.bundleIdentifier ?? "?")) is protected (secrets, Faro itself, or a terminal)")
        }
        if ProtectedPanes.isSettings(app.bundleIdentifier), AXIsProcessTrusted() {
            // System Settings is fine, except the panes that guard the Mac's security.
            let el = AXH.appElement(app.processIdentifier)
            let titles = AXH.elements(AXH.get(el, kAXWindowsAttribute)).map { AXH.string(AXH.get($0, kAXTitleAttribute)) }
            if let t = titles.first(where: { ProtectedPanes.isProtected(windowTitle: $0) }) {
                throw MacCtlError(ErrorCode.denied, "refusing to \(action): System Settings shows '\(t ?? "?")', a security pane only the person uses")
            }
        }
    }

    /// An installed bundle about to be launched: a real .app in the standard application folders (findInstalled only
    /// returns those; checked again here) and not on the deny list.
    static func checkInstalled(_ url: URL, action: String) throws {
        guard url.pathExtension.lowercased() == "app", Apps.isInstalledLocation(url) else {
            throw MacCtlError(ErrorCode.denied, "refusing to \(action) \(url.path): only apps installed in the Applications folders")
        }
        if let b = Bundle(url: url)?.bundleIdentifier, deny.isDenied(b) {
            throw MacCtlError(ErrorCode.denied, "refusing to \(action) \(url.lastPathComponent) (\(b)): it is protected (secrets, Faro itself, or a terminal)")
        }
        if Bundle(url: url)?.bundleIdentifier == nil {
            throw MacCtlError(ErrorCode.denied, "refusing to \(action) \(url.lastPathComponent): it has no bundle identifier")
        }
    }

    /// Keyboard input goes to the frontmost app.
    static func checkFrontmost(action: String) throws {
        guard let f = Apps.frontmost() else { return }
        try check(f, action: action)
    }

    /// Mouse input goes to the app owning the topmost window under the point. Points over no
    /// app window (menu bar, desktop) are attributed to the frontmost app.
    static func checkPoint(_ p: CGPoint, action: String, targetPID: pid_t? = nil, targetWindow: AXUIElement? = nil, targetWindowId: CGWindowID? = nil) throws {
        var owner = Windows.ownerPID(at: p) ?? Apps.frontmost()?.processIdentifier
        if let targetPID, !PointOwner.matches(owner: owner, target: targetPID) {
            // WindowServer z-order can lag briefly behind app activation; raise target window once and allow a brief settle.
            if Apps.isFrontmost(targetPID) {
                if let targetWindow, AXIsProcessTrusted() {
                    AXH.set(targetWindow, kAXMainAttribute, kCFBooleanTrue)
                    AXUIElementPerformAction(targetWindow, kAXRaiseAction as CFString)
                }
                _ = Apps.wait(timeout: 0.35, interval: 0.025) {
                    let current = Windows.ownerPID(at: p) ?? Apps.frontmost()?.processIdentifier
                    return PointOwner.matches(owner: current, target: targetPID)
                }
                owner = Windows.ownerPID(at: p) ?? Apps.frontmost()?.processIdentifier
            }
            if !PointOwner.matches(owner: owner, target: targetPID) {
                let diag = Windows.diagnose(targetPid: targetPID, targetWindow: targetWindowId, targetEl: targetWindow, point: p)
                let detail = diag.summaryText
                throw MacCtlError(ErrorCode.actionFailed, "the point is covered by another app\(detail.isEmpty ? "" : " (\(detail))"); read the window before trying again", info: diag.json)
            }
        }
        if let pid = Windows.ownerPID(at: p), let app = NSRunningApplication(processIdentifier: pid),
           app.bundleIdentifier != nil
        {
            try check(app, action: action)
            return
        }
        try checkFrontmost(action: action)
    }
}
