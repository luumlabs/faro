import AppKit
import ApplicationServices
import MacCtlCore

/*
 * The resident computer-use engine (`macctl serve`). Like Codex's: the agent reads an app's state (an
 * accessibility outline where every element has a number, plus a screenshot when asked) and acts on those numbers.
 * Every step takes the least intrusive route that works:
 *
 *   ax          an accessibility action or attribute (press, set value, insert text, select, scroll bar): no event,
 *               no focus change, works with the app in the background;
 *   pid         events posted to the app's process only: the app stays behind, the person's pointer stays put;
 *   foreground  the app comes forward for a moment and the previous one returns; only when the step asks for it or
 *               the person has not touched the Mac for a while, and never while the screen is locked.
 *
 * Element numbers are stable for the life of the engine (the same button keeps its number across reads), so state
 * after an action comes back as a diff: what appeared, changed or went away.
 */

/// An AXUIElement usable as a dictionary key (CFEqual/CFHash identify the same remote element).
struct ElementKey: Hashable {
    let el: AXUIElement
    static func == (a: ElementKey, b: ElementKey) -> Bool { CFEqual(a.el, b.el) }
    func hash(into h: inout Hasher) { h.combine(CFHash(el)) }
}

@MainActor
final class Registry {
    static var all: [pid_t: Registry] = [:]

    static func of(_ pid: pid_t) -> Registry {
        if let r = all[pid] { return r }
        all = all.filter { Apps.isAlive($0.key) }
        let r = Registry()
        all[pid] = r
        return r
    }

    private var ids: [ElementKey: Int] = [:]
    private var els: [Int: AXUIElement] = [:]
    private var next = 1
    /// The last rendering sent for a window, for diffs.
    var last: (window: String, lines: [StateLine])?
    /// Cached menu shortcuts (key equivalents → menu item).
    var shortcuts: (at: Date, items: [(char: String, mods: Int, el: AXUIElement)])?

    func id(_ el: AXUIElement) -> Int {
        let k = ElementKey(el: el)
        if let i = ids[k] { return i }
        if els.count > 40_000 {
            // Numbers keep growing, so an old number never points at a new element.
            ids.removeAll()
            els.removeAll()
            last = nil
        }
        let i = next
        next += 1
        ids[k] = i
        els[i] = el
        return i
    }

    func element(_ id: Int) -> AXUIElement? { els[id] }
}

@MainActor
enum Engine {
    static var lockPolicy: LockPolicy = .background

    struct Ctx {
        var app: NSRunningApplication
        var appEl: AXUIElement
        var name: String
        var reg: Registry
        /// This call found the app closed and started it: said in what it returns, so the server can put it away after.
        var launched = false
        var pid: pid_t { app.processIdentifier }
    }

    // MARK: Apps

    /// The app to read or operate. Not running: launched in the background (it does not come to the front).
    static func context(_ query: String?, action: String, launch: Bool = true) async throws -> Ctx {
        try Perm.requireAccessibility()
        let app: NSRunningApplication
        var launched = false
        if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty, Apps.find(q) == nil {
            guard launch else { throw MacCtlError(ErrorCode.appNotFound, "no running app matches '\(q)'") }
            app = try await launchBackground(q)
            launched = true
        } else {
            app = try Apps.resolve(query)
        }
        try Safety.check(app, action: action)
        if action != "live", PrivateInput.shared.quarantined(app.processIdentifier) {
            throw MacCtlError(ErrorCode.privateWindow, "This window contains private input from before a restart. Your person can use it in the live view; close that window before the agent reads it again.")
        }
        let name = Apps.name(app)
        let appEl = AXH.appElement(app.processIdentifier)
        try AXH.enableManualAccessibility(appEl, appName: name)
        if WebPage.isChromium(app.bundleIdentifier), AXH.bool(AXH.get(appEl, "AXEnhancedUserInterface")) != true {
            // Chromium only exposes web content to accessibility clients that ask for it.
            AXH.set(appEl, "AXEnhancedUserInterface", kCFBooleanTrue)
            Apps.pause(0.2)
        }
        return Ctx(app: app, appEl: appEl, name: name, reg: Registry.of(app.processIdentifier), launched: launched)
    }

    /// Launches an installed app (a real bundle in the Applications folders, not on the deny list) through
    /// LaunchServices from this process, in the background unless `activates`, and waits until it is up with a window.
    static func launchBackground(_ q: String, activates: Bool = false) async throws -> NSRunningApplication {
        guard let url = Apps.findInstalled(q) else {
            throw MacCtlError(ErrorCode.appNotFound, "no installed app matches '\(q)' (try the exact app name or bundle id)")
        }
        try Safety.checkInstalled(url, action: "open")
        let cfg = NSWorkspace.OpenConfiguration()
        // Without Faro's own variables (LaunchEnv).
        cfg.environment = LaunchEnv.forApp(ProcessInfo.processInfo.environment)
        cfg.activates = activates
        cfg.addsToRecentItems = false
        let app: NSRunningApplication
        do {
            app = try await NSWorkspace.shared.openApplication(at: url, configuration: cfg)
        } catch {
            throw MacCtlError(ErrorCode.launchFailed, "failed to launch \(url.lastPathComponent): \(error.localizedDescription)")
        }
        let pid = app.processIdentifier
        Apps.wait(timeout: 12) { Apps.isFinishedLaunching(pid) }
        if Perm.accessibility {
            let el = AXH.appElement(pid)
            Apps.wait(timeout: 4) { !AXH.elements(AXH.get(el, kAXWindowsAttribute)).isEmpty }
        } else {
            // Without Accessibility the window list of the window server says when the first window is up.
            Apps.wait(timeout: 4, interval: 0.1) { Windows.onScreen().contains { $0.pid == pid && $0.layer == 0 } }
        }
        return app
    }

    /// Opens an app, or brings it forward (`activate`). Only LaunchServices and NSRunningApplication, from this
    /// process: no Accessibility needed (reading and operating an app need it; opening one never did). The rules
    /// stay: an installed bundle in the Applications folders, never one on the deny list, nothing while the person
    /// holds the Mac or after her Esc, and coming forward only when the screen is unlocked.
    static func open(_ a: Req) async throws -> JSON {
        let q = try a.requireString("app").trimmingCharacters(in: .whitespacesAndNewlines)
        try Session.checkCanAct(a.string("session"))
        // Forward only when the screen is unlocked (nothing comes over the lock screen): locked, it opens behind.
        let activate = a.bool("activate") == true && routeAllowed(.foreground, explicit: true)
        var launched = false
        let app: NSRunningApplication
        if let running = Apps.find(q, allowPrefix: false) {
            app = running
        } else if Apps.findInstalled(q) != nil {
            app = try await launchBackground(q, activates: activate)
            launched = true
        } else if let running = Apps.find(q) {
            app = running
        } else {
            throw MacCtlError(ErrorCode.appNotFound, "no installed app matches '\(q)' (try the exact app name or bundle id)")
        }
        try Safety.check(app, action: "open")
        var o = JSONObject(Apps.info(app))
        o.set("ok", true)
        o.set("launched", .bool(launched))
        if launched { o.set("launchedAt", .from(Apps.process(app).launched)) }
        if activate {
            o.set("active", .bool(Apps.isFrontmost(app.processIdentifier) ? true : await Apps.activate(app)))
        } else if a.bool("activate") == true {
            o.set("active", false)
        }
        if Guard.locked { o.set("locked", true) }
        o.set("windows", .int(Windows.onScreen().filter { $0.pid == app.processIdentifier && $0.layer == 0 }.count))
        o.set("accessibility", .bool(Perm.accessibility))
        return o.json
    }

    // MARK: Windows

    static func windows(_ c: Ctx) throws -> [AXUIElement] {
        // A locked session can return the application itself as an AX window, producing a recursive
        // phantom tree. It is not a usable window and must not be advertised as one.
        try Guard.requireInteractiveSession()
        let (wv, err) = AXH.copy(c.appEl, kAXWindowsAttribute)
        try AXH.checkResponsive(err, app: c.name)
        return AXH.elements(wv)
    }

    /// The window to show: the one asked for, else the focused one, else the main one, else the first.
    static func targetWindow(_ c: Ctx, index: Int?) throws -> (el: AXUIElement, index: Int)? {
        let wins = try windows(c)
        if let index {
            guard index >= 0, index < wins.count else {
                throw MacCtlError(ErrorCode.refNotFound, "window \(index): \(c.name) has \(wins.count) window(s)")
            }
            return (wins[index], index)
        }
        if let f = AXH.element(AXH.get(c.appEl, kAXFocusedWindowAttribute)) ?? AXH.element(AXH.get(c.appEl, kAXMainWindowAttribute)),
           let i = wins.firstIndex(where: { CFEqual($0, f) })
        {
            return (wins[i], i)
        }
        return wins.first.map { ($0, 0) }
    }

    // MARK: State

    static func state(_ a: Req) async throws -> JSON {
        try Guard.requireInteractiveSession()
        let c = try await context(a.string("app"), action: "read")
        return try await state(c, a)
    }

    static func state(_ c: Ctx, _ a: Req) async throws -> JSON {
        let depth = min(40, max(1, a.int("depth") ?? 16))
        let maxNodes = min(3000, max(20, a.int("max") ?? 450))
        let target = try targetWindow(c, index: a.int("window"))
        let deadline = Date().addingTimeInterval(min(10, max(1, a.double("budget") ?? 6)))
        var limits = CrawlLimits(maxDepth: depth, maxVisits: max(maxNodes * 3, 300), deadline: deadline)
        let reg = c.reg
        let idFor: (AXUIElement) -> String = { String(reg.id($0)) }
        var roots: [TreeNode] = []
        var truncated = false
        var warnings: [String] = []

        func crawl(_ el: AXUIElement, _ ref: RefPath) throws {
            guard limits.maxVisits > 0 else { truncated = true; return }
            let r = try Crawler.crawl(el, ref: ref, limits: limits, appName: c.name, idFor: idFor)
            limits.maxVisits -= r.visited
            truncated = truncated || r.truncated
            if let w = r.warning { warnings.append(w) }
            roots.append(TreePruner.prune(r.root))
        }
        if let t = target { try crawl(t.el, RefPath(root: .window(t.index))) }
        // Open context menus and pop-ups hang off the application element.
        for (i, k) in AXH.children(c.appEl).enumerated() where AXH.string(AXH.get(k, kAXRoleAttribute)) == "AXMenu" {
            try crawl(k, RefPath(root: .application, path: [i]))
        }
        let (limited, dropped) = TreePruner.limit(roots, max: maxNodes)
        truncated = truncated || dropped > 0
        var lines: [StateLine] = []
        for r in limited { lines += StateText.lines(r) }

        var o = JSONObject()
        o.set("app", Apps.info(c.app))
        if c.launched {
            o.set("launched", true)
            o.set("launchedAt", .from(Apps.process(c.app).launched))
        }
        let wins: [AXUIElement]
        do { wins = try windows(c) }
        catch let error as MacCtlError where error.code == ErrorCode.screenLocked { throw error }
        catch { wins = [] }
        if let t = target {
            o.set("window", .from(AXH.string(AXH.get(t.el, kAXTitleAttribute))))
            if let fr = AXH.frame(t.el) {
                o.set("frame", Windows.frameJSON(fr))
                let exact = Windows.onScreen().filter { $0.pid == c.pid && $0.layer == 0 && abs($0.bounds.minX - fr.minX) < 2 && abs($0.bounds.minY - fr.minY) < 2 && abs($0.bounds.width - fr.width) < 2 && abs($0.bounds.height - fr.height) < 2 }
                if exact.count == 1 { o.set("windowId", .int(Int(exact[0].id))) }
            }
        }
        if wins.count > 1 {
            o.set("windows", .array(wins.enumerated().map { i, w in
                ["index": .int(i), "title": .from(AXH.string(AXH.get(w, kAXTitleAttribute))), "current": .bool(target?.index == i)]
            }))
        }
        // Menu bar, top level: numbered like everything else (press one to open it, or use the menu step).
        if let bar = AXH.element(AXH.get(c.appEl, kAXMenuBarAttribute)) {
            let items = AXH.children(bar).dropFirst()  // the Apple menu is not the app's
            let names = items.compactMap { item -> String? in
                guard let t = TextUtil.nonEmpty(AXH.string(AXH.get(item, kAXTitleAttribute))) else { return nil }
                return "[\(reg.id(item))] \(t)"
            }
            if !names.isEmpty { o.set("menubar", .string(names.joined(separator: " | "))) }
        }
        let focus = AXH.element(AXH.get(c.appEl, kAXFocusedUIElementAttribute))
        if let f = focus {
            o.set("focused", .string(StateText.line(AXH.fetch(f, ref: String(reg.id(f)), withActions: false).node)))
        }
        // In a browser, the pages this reading shows (the window's, and the one that holds the focus if it is in
        // another window): the server hides a password manager's and asks for no picture of it.
        if WebPage.isBrowser(c.app.bundleIdentifier) {
            let places = Pages.places((target.map { Pages.top(of: $0.el) } ?? []) + (focus.flatMap(Pages.around) ?? []))
            if !places.isEmpty { o.set("pages", .array(places.map { .string($0) })) }
        }

        let windowKey = target.map { String(reg.id($0.el)) } ?? "none"
        let full = lines.map(\.rendered).joined(separator: "\n")
        if a.bool("full") != true, let last = reg.last, last.window == windowKey {
            let d = StateDiff.compute(old: last.lines, new: lines)
            if d.isEmpty {
                o.set("unchanged", true)
            } else if d.worthIt(fullCount: lines.count) {
                o.set("diff", .string(d.render()))
            } else {
                o.set("text", .string(full))
            }
        } else {
            o.set("text", .string(full))
        }
        o.set("nodeCount", .int(lines.count))
        if truncated { o.set("truncated", true) }
        if target == nil { o.set("warning", "the app has no window open (it may be in another Space, minimized, or still launching)") }
        if !warnings.isEmpty { o.set("warning", .string(warnings.joined(separator: "; "))) }
        if a.bool("screenshot") == true {
            // Private input in the app: the reading goes on as text, and says there is no picture and why.
            do { o.set("screenshot", try await Snap.window(c, target?.el, out: a.string("out"), maxWidth: a.int("maxWidth") ?? 1440)) }
            catch let error as MacCtlError where error.code == ErrorCode.privateCapture { o.set("captureRefused", .string(error.code)) }
        }
        try Guard.requireInteractiveSession()
        reg.last = (windowKey, lines)
        return o.json
    }

    /// What an element is (for the server's approval gate, which judges the element, not the model's words).
    /// `element` from the last state, or `x`/`y` in screen points (what a click there would hit).
    static func describe(_ a: Req) async throws -> JSON {
        try Guard.requireInteractiveSession()
        let c = try await context(a.string("app"), action: "read", launch: false)
        var el = try element(c, a)
        if el == nil, let p = a.point() {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(c.appEl, Float(p.x), Float(p.y), &hit) == .success { el = hit }
        }
        var o = JSONObject()
        o.set("app", Apps.info(c.app))
        if let f = focused(c) {
            let (v, _) = AXH.multi(f, [kAXRoleAttribute, kAXSubroleAttribute])
            o.set("focusedSecure", .bool(SecretText.isSecureRole(AXH.string(v[0]), subrole: AXH.string(v[1]))))
        }
        guard let el else { return o.json }
        let n = AXH.fetch(el, ref: String(c.reg.id(el)), withActions: true).node
        o.set("id", .string(n.ref))
        o.set("role", .from(n.role))
        o.setIfPresent("subrole", n.subrole)
        o.setIfPresent("title", n.title)
        o.setIfPresent("label", n.label)
        o.setIfPresent("value", n.value)
        o.setIfPresent("placeholder", n.placeholder)
        o.setIfPresent("identifier", n.identifier)
        if let win = (n.role == "AXWindow" ? el : AXH.element(AXH.get(el, kAXWindowAttribute))) {
            o.setIfPresent("window", AXH.string(AXH.get(win, kAXTitleAttribute)))
            if let fr = AXH.frame(win) {
                let exact = Windows.onScreen().filter { $0.pid == c.pid && $0.layer == 0 && abs($0.bounds.minX - fr.minX) < 2 && abs($0.bounds.minY - fr.minY) < 2 && abs($0.bounds.width - fr.width) < 2 && abs($0.bounds.height - fr.height) < 2 }
                if exact.count == 1 { o.set("windowId", .int(Int(exact[0].id))) }
            }
        }
        o.set("secure", .bool(SecretText.isSecureRole(n.role, subrole: n.subrole)))
        if WebPage.isBrowser(c.app.bundleIdentifier) {
            let around = Pages.around(el)
            // What it would say is a page's words: on a password manager's the server hides them.
            let places = Pages.places(around ?? [])
            if !places.isEmpty { o.set("pages", .array(places.map { .string($0) })) }
            // Inside web content a login saved for the browser as an app is not the page's: only the site's is.
            if around?.isEmpty == false { o.set("webContent", true) }
            // In one of her browsers as its maker signed it, whose page the element is on: what the server picks her
            // Cofre's login by. A frame says its own origin, and whose page it is in when that is another's.
            if signedBrowser(c) {
                o.set("browser", true)
                let urls = (around ?? []).map(Pages.url)
                o.setIfPresent("pageOrigin", WebPage.origin(of: urls.first ?? nil))
                if urls.count > 1, WebPage.sameOrigin(urls) == nil { o.set("framedIn", .string(WebPage.place(of: urls.last ?? nil) ?? "unknown")) }
            }
        }
        o.set("actions", .array(n.actions.map { .string(StateText.compactRole($0)) }))
        o.set("line", .string(StateText.line(n)))
        return o.json
    }

    // MARK: Routes

    /// Whether a route may run now (lock policy, and whether bringing an app forward would disturb the person).
    static func routeAllowed(_ r: InputRoute, explicit: Bool) -> Bool {
        guard r.allowed(locked: Guard.locked, policy: lockPolicy) else { return false }
        if r == .foreground { return explicit || Guard.userIdleSeconds > 45 }
        return true
    }

    static func requireRoute(_ r: InputRoute, explicit: Bool) throws {
        guard routeAllowed(r, explicit: explicit) else {
            if Guard.locked { throw MacCtlError(ErrorCode.screenLocked, "the screen is locked: only background actions run") }
            throw MacCtlError(ErrorCode.needsForeground, "this step needs the app in front for a moment, and the person is using the Mac; retry with foreground: true if it is worth interrupting her")
        }
    }

    /// Finds the target AXWindow containing `point`, or falls back to the app's focused/main/first window.
    static func windowElement(_ c: Ctx, at point: CGPoint? = nil) -> AXUIElement? {
        if let point, AXIsProcessTrusted() {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(c.appEl, Float(point.x), Float(point.y), &hit) == .success, let hit {
                let role = AXH.string(AXH.get(hit, kAXRoleAttribute))
                if role == "AXWindow" { return hit }
                if let win = AXH.element(AXH.get(hit, kAXWindowAttribute)) { return win }
            }
            let wins = (try? windows(c)) ?? []
            if let matching = wins.first(where: { AXH.frame($0)?.contains(point) == true }) { return matching }
        }
        return (try? targetWindow(c, index: nil))?.el
    }

    /// Brings the app (and target window) forward, runs `body` with global events, and gives the front back to the previous app. Its keys
    /// go only while the app stays in front (Input.frontGuard): Input.frontLost says when they stopped.
    static func inForeground<T>(_ c: Ctx, window: AXUIElement? = nil, point: CGPoint? = nil, _ body: () throws -> T) async throws -> T {
        try Perm.requireEventPosting()
        let previous = Apps.frontmost()
        let resolvedWindow = window ?? windowElement(c, at: point)
        guard await Apps.activate(c.app, window: resolvedWindow) else {
            let diag = Windows.diagnose(targetPid: c.pid, targetEl: resolvedWindow, point: point)
            throw MacCtlError(ErrorCode.activationFailed, "could not bring \(c.name) to the front", info: diag.json)
        }
        defer {
            // Only while the app Faro brought forward is still there: one she went to meanwhile stays in front.
            if let p = previous, p.processIdentifier != c.pid, !Guard.locked, Apps.isFrontmost(c.pid) {
                Front.helperAsks(p.processIdentifier)
                _ = p.activate(options: [])
            }
        }
        try Safety.checkFrontmost(action: "operate")
        // Global events go to whatever is in front: only if that is still the app this step was judged on.
        guard Apps.isFrontmost(c.pid) else {
            let diag = Windows.diagnose(targetPid: c.pid, targetEl: resolvedWindow, point: point)
            throw MacCtlError(ErrorCode.activationFailed, "\(c.name) lost the front before the step ran (the person switched apps); nothing was sent", info: diag.json)
        }
        let outer = Input.frontGuard
        Input.frontGuard = { Apps.isFrontmost(c.pid) }
        defer { Input.frontGuard = outer }
        return try body()
    }

    /// The window under a point in this app (for addressing process-targeted mouse events).
    static func windowId(_ c: Ctx, at p: CGPoint) -> CGWindowID? {
        Windows.onScreen().first { $0.pid == c.pid && $0.layer == 0 && $0.bounds.contains(p) }?.id
    }

    // MARK: Elements

    static func element(_ c: Ctx, _ step: Req) throws -> AXUIElement? {
        if let id = step.int("element") {
            guard let el = c.reg.element(id) else {
                throw MacCtlError(ErrorCode.refNotFound, "element \(id) is unknown for \(c.name); read the app state again")
            }
            var role: CFTypeRef?
            let err = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &role)
            if err == .invalidUIElement {
                throw MacCtlError(ErrorCode.refNotFound, "element \(id) is gone (the UI changed); read the app state again")
            }
            try AXH.checkResponsive(err, app: c.name)
            return el
        }
        if let ref = step.string("ref") {
            return try Resolver.resolve(try RefPath.parse(ref), app: c.appEl, appName: c.name)
        }
        return nil
    }

    static func center(_ el: AXUIElement) -> CGPoint? {
        guard let f = AXH.frame(el), f.width > 0, f.height > 0 else { return nil }
        return CGPoint(x: f.midX, y: f.midY)
    }

    static func focused(_ c: Ctx) -> AXUIElement? { AXH.element(AXH.get(c.appEl, kAXFocusedUIElementAttribute)) }

    /// Started by Faro in «Automático» (MACCTL_SECURE_TYPING=1): a step Faro marked `secret` may go into a password field.
    static let secureTyping = ProcessInfo.processInfo.environment["MACCTL_SECURE_TYPING"]

    /// Passwords are typed by the person only (Faro hands her the keyboard), except a step Faro marked `secret` when it
    /// started this helper in «Automático»: a text the person gave in the conversation, or her own vault's password.
    static func refuseSecure(_ el: AXUIElement?, marked: Bool = false) throws {
        guard let el else { return }
        if SecureTyping.allowed(env: secureTyping, stepMarked: marked) { return }
        if isPassword(el) {
            throw MacCtlError(ErrorCode.secureField, "that is a password field: only the person types there (hand her the control)")
        }
    }

    static func isPassword(_ el: AXUIElement) -> Bool {
        let (v, _) = AXH.multi(el, [kAXRoleAttribute, kAXSubroleAttribute])
        return SecretText.isSecureRole(AXH.string(v[0]), subrole: AXH.string(v[1]))
    }

    /// The app is one of her browsers as its maker signed it (WebPage.signed): the running process, not what it
    /// calls itself.
    static func signedBrowser(_ c: Ctx) -> Bool {
        WebPage.isSigned(pid: c.pid, bundleId: c.app.bundleIdentifier)
    }

    /// The site of the page an element is on, read from the browser (never from what the page says of itself), when
    /// every document around the element is of that site (WebPage.sameOrigin): a field inside a frame of another
    /// site, or under a document whose address is not a site's (`about:blank`, a local file), answers nothing.
    static func pageOrigin(_ el: AXUIElement) -> String? {
        Pages.around(el).flatMap { WebPage.sameOrigin($0.map(Pages.url)) }
    }

    /// A step that carries `pageOrigin` holds a secret Faro chose for that site (her Cofre's password for the page
    /// the field was on when the server looked). Between that look and this write the tab can navigate or the page
    /// can swap the field, so it is checked again here, where the text is written: still a password field, still on
    /// a page of that origin and inside no page of another, in a browser its maker signed.
    static func requirePage(_ el: AXUIElement, _ s: Req, _ c: Ctx) throws {
        guard let expected = s.string("pageOrigin") else { return }
        guard signedBrowser(c), isPassword(el), pageOrigin(el) == expected else {
            throw MacCtlError(ErrorCode.pageChanged, "the page changed: that is no longer a password field of a page of \(expected) alone; nothing was written")
        }
    }

    /// Keys land on whatever holds the focus when they arrive: a secret is typed only while its field is still a
    /// password field, still the one with the focus and, when the keys go to the front, in the app still in front.
    /// The focus is the app's word (its focused element is that field). An app that names no focused element while
    /// it is behind is taken at the field's own word, except for a secret pinned to a page (`strict`), where a
    /// browser always names it.
    static func holdsKeys(_ el: AXUIElement, _ c: Ctx, front: Bool, strict: Bool) -> Bool {
        guard isPassword(el), !front || Apps.isFrontmost(c.pid) else { return false }
        if let holder = focused(c) { return CFEqual(holder, el) }
        return !strict && AXH.bool(AXH.get(el, kAXFocusedAttribute)) == true
    }

    static func summary(_ c: Ctx, _ el: AXUIElement) -> JSON {
        .string(StateText.line(AXH.fetch(el, ref: String(c.reg.id(el)), withActions: false).node))
    }
}

// MARK: - Screenshots of one window

@MainActor
enum Snap {
    /// Captures the window (even when covered by others) through ScreenCaptureKit. Image pixel (px, py) is screen
    /// point (origin.x + px / scale, origin.y + py / scale).
    static func window(_ c: Engine.Ctx, _ win: AXUIElement?, out: String?, maxWidth: Int) async throws -> JSON {
        try Perm.requireScreenRecording()
        let frame = win.flatMap(AXH.frame)
        guard let info = cgWindow(pid: c.pid, frame: frame) else {
            throw MacCtlError(ErrorCode.noWindow, "\(c.name) has no capturable window (minimized or in another Space?)")
        }
        let path = out ?? (NSTemporaryDirectory() as NSString).appendingPathComponent("macctl-\(UUID().uuidString).png")
        var o = JSONObject(try await Screenshot.captureWindow(id: info.id, rect: info.bounds, out: path, maxWidth: maxWidth))
        o.set("windowId", .int(Int(info.id)))
        return o.json
    }

    /// The CG window that matches the AX window's frame, else the app's largest normal window.
    static func cgWindow(pid: pid_t, frame: CGRect?) -> CGWindowInfo? {
        guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else { return nil }
        let mine: [CGWindowInfo] = list.compactMap { w in
            guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  let num = w[kCGWindowNumber as String] as? NSNumber,
                  let b = w[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: b as CFDictionary),
                  (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0, rect.width > 40, rect.height > 40
            else { return nil }
            return CGWindowInfo(id: CGWindowID(num.uint32Value), pid: pid, owner: nil, title: w[kCGWindowName as String] as? String,
                                bounds: rect, layer: 0, alpha: (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1)
        }
        if let frame, let hit = mine.first(where: { abs($0.bounds.minX - frame.minX) < 3 && abs($0.bounds.minY - frame.minY) < 3 && abs($0.bounds.width - frame.width) < 3 }) {
            return hit
        }
        return mine.max { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }
    }
}
