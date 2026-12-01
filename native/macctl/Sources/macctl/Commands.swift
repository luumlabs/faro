import AppKit
import ApplicationServices
import MacCtlCore

@MainActor
enum Commands {
    static let version = "2.0.0"
    static let typeDefaultDelayMs = 4

    /// Default watchdog: 30s, stretched for long `type`/`setvalue` text so typing isn't cut off.
    static func defaultTimeout(_ a: ParsedArgs) -> Double {
        guard a.command == "type" || a.command == "setvalue", let text = a.string("text") else { return 30 }
        let delay = Double(((try? a.int("delay")) ?? nil) ?? typeDefaultDelayMs)
        let estimate = Double(text.count) * (delay + 2) / 1000
        return max(30, estimate * 1.5 + 15)
    }
    static var timeoutSeconds: Double = 30
    static var started = Date()

    static let specs: [String: CommandSpec] = {
        var s: [String: CommandSpec] = [
            "help": CommandSpec(),
            "version": CommandSpec(),
            "permissions": CommandSpec(flags: ["prompt", "screen"]),
            "calendar": CommandSpec(options: ["payload"]),
            "apps": CommandSpec(flags: ["all"]),
            "open": CommandSpec(options: ["app"]),
            "activate": CommandSpec(options: ["app"]),
            "quit": CommandSpec(options: ["app", "wait", "pid", "launched"], flags: ["force", "tidy"]),
            "tree": CommandSpec(options: ["app", "depth", "max", "format", "ref", "window"], flags: ["frames"]),
            "press": CommandSpec(options: ["app", "ref", "action", "expect"]),
            "setvalue": CommandSpec(options: ["app", "ref", "text", "method", "expect"]),
            "focus": CommandSpec(options: ["app", "ref", "expect"]),
            "menu": CommandSpec(options: ["app", "path"]),
            "click": CommandSpec(options: ["x", "y", "button", "count", "modifiers"]),
            "move": CommandSpec(options: ["x", "y"]),
            "scroll": CommandSpec(options: ["dx", "dy", "x", "y", "unit"]),
            "type": CommandSpec(options: ["text", "app", "chunk", "delay"]),
            "key": CommandSpec(options: ["combo", "app", "repeat"]),
            "screenshot": CommandSpec(options: ["out", "app", "max-width", "display"]),
            "windows": CommandSpec(options: ["app"]),
        ]
        for (k, v) in s { s[k] = CommandSpec(options: v.options.union(["timeout"]), flags: v.flags) }
        return s
    }()

    static func run(_ a: ParsedArgs) async throws -> JSON {
        switch a.command {
        case "help": return usage()
        case "version": return ["version": .string(version)]
        case "permissions": return permissions(a)
        case "calendar": return try await FaroCalendar.run(a)
        case "apps": return apps(a)
        case "open": return try await open(a)
        case "activate": return try await activate(a)
        case "quit": return try quit(a)
        case "tree": return try tree(a)
        case "press": return try press(a)
        case "setvalue": return try await setValue(a)
        case "focus": return try await focus(a)
        case "menu": return try await menu(a)
        case "click": return try await click(a)
        case "move": return try move(a)
        case "scroll": return try await scroll(a)
        case "type": return try await typeText(a)
        case "key": return try await key(a)
        case "screenshot": return try await screenshot(a)
        case "windows": return try windows(a)
        default: throw MacCtlError(ErrorCode.usage, "unknown command '\(a.command)'")
        }
    }

    // MARK: - Read-only

    static func permissions(_ a: ParsedArgs) -> JSON {
        // `--prompt --screen`: only the Screen Recording list (the app asks for each list when she opens it).
        if a.flag("prompt") { Perm.prompt(screenOnly: a.flag("screen")) }
        return .object(Perm.report())
    }

    static func apps(_ a: ParsedArgs) -> JSON {
        let running = Apps.running().filter { a.flag("all") || $0.activationPolicy == .regular }
        let recs = Apps.records(running)
        let items: [JSON] = recs.map {
            ["name": .string($0.name), "bundleId": .from($0.bundleId), "pid": .int(Int($0.pid)), "active": .bool($0.active)]
        }
        return ["apps": .array(items)]
    }

    static func windows(_ a: ParsedArgs) throws -> JSON {
        let app = try a.string("app").map { try Apps.resolve($0) }
        return try Windows.list(app: app)
    }

    static func screenshot(_ a: ParsedArgs) async throws -> JSON {
        let out = try a.requireNonEmpty("out")
        let maxWidth = try a.int("max-width") ?? 1440
        guard maxWidth >= 0 else { throw MacCtlError(ErrorCode.invalidArgument, "--max-width must be >= 0 (0 = full resolution)") }
        try Perm.requireScreenRecording()
        let app = try a.string("app").map { try Apps.resolve($0) }
        // Denied apps (password managers, Keychain, Faro itself) are never captured; on a full-display
        // capture their windows are left out (see Screenshot.capture).
        if let app { try Safety.check(app, action: "capture") }
        // A browser's window can be showing a password manager's page, and only the server can tell, by its address
        // (shared/vault-hosts.ts). So the addresses of the pages in the picture go back with it; and where they
        // cannot be read (no Accessibility) a browser is not pictured at all: its window alone is refused, and it
        // is left out of a picture of the screen.
        try PrivateInput.shared.requirePublicCapture(pid: app?.processIdentifier)
        var pages: [AXUIElement] = []
        var unread: [pid_t] = []
        for browser in app.map({ [$0] }) ?? Apps.running() where WebPage.isBrowser(browser.bundleIdentifier) {
            guard Perm.accessibility, let c = try? await Engine.context(String(browser.processIdentifier), action: "capture", launch: false),
                  let windows = try? Engine.windows(c) else {
                if app != nil {
                    throw MacCtlError(ErrorCode.privateCapture, "Without reading \(Apps.name(browser)) through accessibility Faro cannot tell which page its window shows; no picture of a browser then")
                }
                unread.append(browser.processIdentifier)
                continue
            }
            for window in windows where AXH.bool(AXH.get(window, kAXMinimizedAttribute)) != true { pages += Pages.top(of: window) }
        }
        var shot = JSONObject(try await Screenshot.capture(out: out, app: app, maxWidth: maxWidth, displayIndex: try a.int("display"), hiding: unread))
        let places = Pages.places(pages)
        if !places.isEmpty { shot.set("pages", .array(places.map { .string($0) })) }
        return shot.json
    }

    // MARK: - Tree

    static func tree(_ a: ParsedArgs) throws -> JSON {
        try Perm.requireAccessibility()
        let depth = try a.int("depth") ?? 10
        let maxNodes = try a.int("max") ?? 500
        let format = (a.string("format") ?? "json").lowercased()
        guard (0...100).contains(depth) else { throw MacCtlError(ErrorCode.invalidArgument, "--depth must be 0-100") }
        guard (1...20000).contains(maxNodes) else { throw MacCtlError(ErrorCode.invalidArgument, "--max must be 1-20000") }
        guard format == "json" || format == "text" else {
            throw MacCtlError(ErrorCode.invalidArgument, "--format must be json or text")
        }
        let frames = a.flag("frames")
        let app = try Apps.resolve(a.string("app"))
        // Reading is refused too: a password manager's tree can hold the secrets themselves.
        try Safety.check(app, action: "read")
        if PrivateInput.shared.quarantined(app.processIdentifier) {
            throw MacCtlError(ErrorCode.privateWindow, "This window contains private human input from a previous control session; close that window before the agent reads it")
        }
        let appName = Apps.name(app)
        let appEl = AXH.appElement(app.processIdentifier)
        try AXH.enableManualAccessibility(appEl, appName: appName)

        let elapsed = Date().timeIntervalSince(started)
        let budget = max(1, min(15, timeoutSeconds - elapsed - 2))
        var limits = CrawlLimits(maxDepth: depth, maxVisits: max(maxNodes * 3, 300), deadline: Date().addingTimeInterval(budget))
        var roots: [TreeNode] = []
        var truncated = false
        var warnings: [String] = []

        func crawl(_ el: AXUIElement, _ ref: RefPath) throws {
            guard limits.maxVisits > 0 else { truncated = true; return }
            let r = try Crawler.crawl(el, ref: ref, limits: limits, appName: appName)
            limits.maxVisits -= r.visited
            truncated = truncated || r.truncated
            if let w = r.warning { warnings.append(w) }
            roots.append(TreePruner.prune(r.root))
        }

        var out = JSONObject()
        out.set("app", Apps.info(app))

        if let refStr = a.string("ref") {
            let ref = try RefPath.parse(refStr)
            let el = try Resolver.resolve(ref, app: appEl, appName: appName)
            try crawl(el, ref)
            let (limited, dropped) = TreePruner.limit(roots, max: maxNodes)
            truncated = truncated || dropped > 0
            let nodeCount = limited.reduce(0) { $0 + $1.count }
            if format == "text" {
                var lines: [String] = []
                for r in limited { TreeText.render(r, frames: frames, into: &lines) }
                if truncated { lines.append("(truncated; use --ref on a node, or raise --max/--depth)") }
                out.set("format", "text")
                out.set("text", .string(lines.joined(separator: "\n")))
            } else {
                out.set("root", limited.first?.json ?? .null)
            }
            out.set("nodeCount", .int(nodeCount))
            out.set("truncated", .bool(truncated))
            if !warnings.isEmpty { out.set("warning", .string(warnings.joined(separator: "; "))) }
            return out.json
        }

        // Pick the focused (else main, else first) window, expressed as a w<N> ref when possible.
        let (wv, werr) = AXH.copy(appEl, kAXWindowsAttribute)
        try AXH.checkResponsive(werr, app: appName)
        let wins = AXH.elements(wv)
        var target: (AXUIElement, RefPath)?
        if let wi = try a.int("window") {
            guard wi >= 0, wi < wins.count else {
                throw MacCtlError(ErrorCode.refNotFound, "--window \(wi): \(appName) has \(wins.count) window(s)")
            }
            target = (wins[wi], RefPath(root: .window(wi)))
        } else if let f = AXH.element(AXH.get(appEl, kAXFocusedWindowAttribute))
            ?? AXH.element(AXH.get(appEl, kAXMainWindowAttribute))
        {
            if let i = wins.firstIndex(where: { CFEqual($0, f) }) {
                target = (f, RefPath(root: .window(i)))
            } else if let i = AXH.children(appEl).firstIndex(where: { CFEqual($0, f) }) {
                target = (f, RefPath(root: .application, path: [i]))
            } else if let w0 = wins.first {
                target = (w0, RefPath(root: .window(0)))
            }
        } else if let w0 = wins.first {
            target = (w0, RefPath(root: .window(0)))
        }
        var hasWindow = false
        if let (el, ref) = target {
            try crawl(el, ref)
            hasWindow = true
        }

        // Open context/pop-up menus hang off the application element.
        let appKids = AXH.children(appEl)
        for (i, k) in appKids.enumerated() where AXH.string(AXH.get(k, kAXRoleAttribute)) == "AXMenu" {
            try crawl(k, RefPath(root: .application, path: [i]))
        }

        // Menu bar, top level only (expand with `tree --ref m/<i>`).
        var menubar: [TreeNode] = []
        if let bar = AXH.element(AXH.get(appEl, kAXMenuBarAttribute)) {
            for (i, item) in AXH.children(bar).enumerated() {
                let (v, _) = AXH.multi(item, ["AXRole", "AXTitle", "AXEnabled"])
                menubar.append(TreeNode(ref: "m/\(i)", role: AXH.string(v[0]), title: AXH.string(v[1]), enabled: AXH.bool(v[2])))
            }
        }

        let (limited, dropped) = TreePruner.limit(roots, max: maxNodes)
        truncated = truncated || dropped > 0
        let windowNode = hasWindow ? limited.first(where: { $0.ref == target?.1.description }) : nil
        let menus = limited.filter { $0.ref != windowNode?.ref }
        let nodeCount = limited.reduce(0) { $0 + $1.count }

        if format == "text" {
            var lines = ["App: \(appName) (\(app.bundleIdentifier ?? "no bundle id"), pid \(app.processIdentifier))"]
            if let windowNode {
                TreeText.render(windowNode, frames: frames, into: &lines)
            } else {
                lines.append("(no window)")
            }
            if !menus.isEmpty {
                lines.append("Open menus:")
                for m in menus { TreeText.render(m, frames: frames, indent: 1, into: &lines) }
            }
            if !menubar.isEmpty {
                let items = menubar.map { "[\($0.ref)] \($0.title ?? "?")" + ($0.enabled == false ? " (disabled)" : "") }
                lines.append("Menu bar: " + items.joined(separator: " | "))
            }
            if truncated { lines.append("(truncated; use --ref on a node, or raise --max/--depth)") }
            if !warnings.isEmpty { lines.append("Warning: " + warnings.joined(separator: "; ")) }
            out.set("format", "text")
            out.set("text", .string(lines.joined(separator: "\n")))
        } else {
            out.set("window", windowNode?.json ?? .null)
            if !menus.isEmpty { out.set("menus", .array(menus.map(\.json))) }
            out.set("menubar", .array(menubar.map { n in
                var o = JSONObject()
                o.set("ref", .string(n.ref))
                o.set("title", .from(n.title))
                o.setIfPresent("enabled", n.enabled)
                return o.json
            }))
        }
        out.set("nodeCount", .int(nodeCount))
        out.set("truncated", .bool(truncated))
        if !warnings.isEmpty { out.set("warning", .string(warnings.joined(separator: "; "))) }
        return out.json
    }

    // MARK: - AX actions

    struct Target {
        var app: NSRunningApplication
        var appEl: AXUIElement
        var ref: RefPath
        var el: AXUIElement
        var name: String
    }

    static func resolveTarget(_ a: ParsedArgs, action: String) throws -> Target {
        try Perm.requireAccessibility()
        let ref = try RefPath.parse(try a.requireNonEmpty("ref"))
        let app = try Apps.resolve(a.string("app"))
        try Safety.check(app, action: action)
        let appEl = AXH.appElement(app.processIdentifier)
        let name = Apps.name(app)
        let el = try Resolver.resolve(ref, app: appEl, appName: name)
        if let expect = a.string("expect") {
            let f = AXH.fetch(el, ref: ref.description, withActions: false).node
            let candidates = [f.title, f.label, f.value, f.placeholder, f.role, f.subrole]
            if MenuPath.match(expect, in: candidates) == nil {
                let now = [f.role, f.title ?? f.label ?? f.value].compactMap { $0 }.joined(separator: " ")
                throw MacCtlError(ErrorCode.refMismatch, "ref \(ref) is now \(now.isEmpty ? "an unnamed element" : now), not '\(expect)'; the UI changed, re-run `tree`")
            }
        }
        return Target(app: app, appEl: appEl, ref: ref, el: el, name: name)
    }

    static func normalizeAction(_ s: String) -> String {
        let t = s.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("AX") { return t }
        let known = ["press": "AXPress", "showmenu": "AXShowMenu", "confirm": "AXConfirm", "cancel": "AXCancel",
                     "raise": "AXRaise", "increment": "AXIncrement", "decrement": "AXDecrement", "pick": "AXPick",
                     "open": "AXOpen", "scrolltovisible": "AXScrollToVisible"]
        return known[t.lowercased()] ?? "AX" + t.prefix(1).uppercased() + t.dropFirst()
    }

    static func press(_ a: ParsedArgs) throws -> JSON {
        let t = try resolveTarget(a, action: "press")
        let requested = a.string("action") ?? "AXPress"
        let summary = AXH.summary(t.el, ref: t.ref.description)
        let available = AXH.actions(t.el)
        let action = AXActionName.resolve(requested, available: available)
            ?? AXActionName.resolve(normalizeAction(requested), available: available)
            ?? normalizeAction(requested)
        let err = AXUIElementPerformAction(t.el, action as CFString)
        let shown = available.isEmpty ? "none" : available.map(AXActionName.display).joined(separator: ", ")
        var out = JSONObject()
        out.set("ok", true)
        out.set("action", .string(AXActionName.display(action)))
        out.set("element", summary)
        switch err {
        case .success:
            if !available.contains(action) {
                out.set("warning", .string("\(AXActionName.display(action)) is not among the element's advertised actions (\(shown)); it may have had no effect"))
            }
        case .cannotComplete:
            out.set("warning", .string(AXH.slowAckWarning))
        case .invalidUIElement:
            throw MacCtlError(ErrorCode.refNotFound, "ref \(t.ref) no longer exists; re-run `tree`")
        case .actionUnsupported:
            throw MacCtlError(ErrorCode.actionUnsupported, "\(t.ref) does not support \(requested); available actions: \(shown)")
        default:
            throw MacCtlError(ErrorCode.actionFailed, "\(requested) on \(t.ref) failed: \(AXH.describe(err)); available actions: \(shown)")
        }
        return out.json
    }

    static func setValue(_ a: ParsedArgs) async throws -> JSON {
        let text = try a.require("text")
        let method = (a.string("method") ?? "auto").lowercased()
        guard ["auto", "ax", "type"].contains(method) else {
            throw MacCtlError(ErrorCode.invalidArgument, "--method must be auto, ax or type")
        }
        let t = try resolveTarget(a, action: "set a value")
        let summary = AXH.summary(t.el, ref: t.ref.description)
        let role = AXH.string(AXH.get(t.el, kAXRoleAttribute))
        let subrole = AXH.string(AXH.get(t.el, kAXSubroleAttribute))
        let secure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
        var used: String?

        if method != "type" {
            AXH.set(t.el, kAXFocusedAttribute, kCFBooleanTrue)
            if AXH.isSettable(t.el, kAXValueAttribute) {
                let err = AXH.set(t.el, kAXValueAttribute, text as CFString)
                if err == .success || err == .cannotComplete {
                    let readBack = AXH.stringify(AXH.get(t.el, kAXValueAttribute))
                    if secure || readBack == text { used = "ax" }
                }
            }
            if used == nil, method == "ax" {
                throw MacCtlError(ErrorCode.actionFailed, "could not set AXValue on \(t.ref) (\(role ?? "?")); try --method type")
            }
        }

        if used == nil {
            try Perm.requireEventPosting()
            guard await Apps.activate(t.app) else {
                throw MacCtlError(ErrorCode.activationFailed, "could not bring \(t.name) to the front to type")
            }
            try Safety.checkFrontmost(action: "type")
            AXH.set(t.el, kAXFocusedAttribute, kCFBooleanTrue)
            Apps.pause(0.15)
            if AXH.bool(AXH.get(t.el, kAXFocusedAttribute)) != true, let fr = AXH.frame(t.el), fr.width > 0, fr.height > 0 {
                let center = CGPoint(x: fr.midX, y: fr.midY)
                try Safety.checkPoint(center, action: "click")
                Input.click(at: center, button: .left, count: 1, modifiers: [])
                Apps.pause(0.15)
            }
            try Input.press(KeyCombo(modifiers: .command, key: .character("a")))
            Input.pause(40)
            if text.isEmpty {
                Input.pressKeyCode(51)
            } else {
                Input.type(text, chunk: 1, delayMs: typeDefaultDelayMs)
            }
            Apps.pause(0.1)
            used = "type"
        }

        var out = JSONObject()
        out.set("ok", true)
        out.set("method", .from(used))
        out.set("element", summary)
        if !secure, let v = AXH.stringify(AXH.get(t.el, kAXValueAttribute)) {
            out.set("value", .string(TextUtil.truncate(v, AXH.valueLimit)))
        }
        return out.json
    }

    static func focus(_ a: ParsedArgs) async throws -> JSON {
        let t = try resolveTarget(a, action: "focus")
        let summary = AXH.summary(t.el, ref: t.ref.description)
        let active = await Apps.activate(t.app)
        let role = AXH.string(AXH.get(t.el, kAXRoleAttribute))
        var focused: Bool?
        if role == "AXWindow" {
            AXH.set(t.el, kAXMainAttribute, kCFBooleanTrue)
            AXUIElementPerformAction(t.el, kAXRaiseAction as CFString)
            focused = AXH.bool(AXH.get(t.el, kAXMainAttribute))
        } else {
            let err = AXH.set(t.el, kAXFocusedAttribute, kCFBooleanTrue)
            if err == .invalidUIElement {
                throw MacCtlError(ErrorCode.refNotFound, "ref \(t.ref) no longer exists; re-run `tree`")
            }
            focused = AXH.bool(AXH.get(t.el, kAXFocusedAttribute))
        }
        var out = JSONObject()
        out.set("ok", true)
        out.set("element", summary)
        out.set("focused", .from(focused))
        out.set("appActive", .bool(active))
        return out.json
    }

    static func menu(_ a: ParsedArgs) async throws -> JSON {
        try Perm.requireAccessibility()
        let path = try MenuPath.parse(try a.requireNonEmpty("path"))
        let app = try Apps.resolve(a.string("app"))
        try Safety.check(app, action: "use the menu of")
        let name = Apps.name(app)
        _ = await Apps.activate(app)
        let appEl = AXH.appElement(app.processIdentifier)
        do {
            return try MenuWalker.run(appEl: appEl, appName: name, path: path, openMenus: false)
        } catch let e as MacCtlError where e.code == ErrorCode.menuNotFound && path.count > 1 {
            // Some apps populate menus lazily; open them and retry.
            debugLog("menu retry with opening: \(e.message)")
            return try MenuWalker.run(appEl: appEl, appName: name, path: path, openMenus: true)
        }
    }

    // MARK: - Raw input

    static func point(_ a: ParsedArgs) throws -> CGPoint {
        CGPoint(x: try a.requireDouble("x"), y: try a.requireDouble("y"))
    }

    static func click(_ a: ParsedArgs) async throws -> JSON {
        try Perm.requireEventPosting()
        let p = try point(a)
        guard let button = Input.Button(rawValue: (a.string("button") ?? "left").lowercased()) else {
            throw MacCtlError(ErrorCode.invalidArgument, "--button must be left, right or middle")
        }
        let count = try a.int("count") ?? 1
        guard (1...3).contains(count) else { throw MacCtlError(ErrorCode.invalidArgument, "--count must be 1, 2 or 3") }
        let mods = try a.string("modifiers").map { try KeyCombo.parseModifiers($0) } ?? []
        try Safety.checkPoint(p, action: "click")
        // Same engine preference as the resident path: an AX click through the window costs no pointer.
        if let target = WindowHit.at(p), ProcessInfo.processInfo.environment["FARO_CUA_DEBUG"] != nil {
            FileHandle.standardError.write("cua: hit pid=\(target.pid) win=\(target.window)\n".data(using: .utf8)!)
        }
        if let target = WindowHit.at(p), let delivery = try await Cua.click(at: p, button: button.rawValue, count: count, modifiers: mods, pid: target.pid, window: target.window) {
            return ["ok": true, "x": .double(Double(p.x)), "y": .double(Double(p.y)), "button": .string(button.rawValue), "count": .int(count), "via": "cua-driver", "effect": .string(delivery.effect.rawValue), "observationRequired": .bool(delivery.effect != .confirmed)]
        }
        try Cua.checkCancellation()
        Input.click(at: p, button: button, count: count, modifiers: mods)
        return ["ok": true, "x": .double(Double(p.x)), "y": .double(Double(p.y)), "button": .string(button.rawValue), "count": .int(count)]
    }

    static func move(_ a: ParsedArgs) throws -> JSON {
        try Perm.requireEventPosting()
        let p = try point(a)
        Input.move(to: p)
        return ["ok": true, "x": .double(Double(p.x)), "y": .double(Double(p.y))]
    }

    static func scroll(_ a: ParsedArgs) async throws -> JSON {
        try Perm.requireEventPosting()
        let dx = try a.int("dx") ?? 0
        let dy = try a.int("dy") ?? 0
        guard dx != 0 || dy != 0 else { throw MacCtlError(ErrorCode.usage, "scroll: pass --dy and/or --dx (non-zero)") }
        let unit = (a.string("unit") ?? "line").lowercased()
        guard unit == "line" || unit == "pixel" else { throw MacCtlError(ErrorCode.invalidArgument, "--unit must be line or pixel") }
        var at = Input.mouseLocation
        let hasX = a.string("x") != nil, hasY = a.string("y") != nil
        if hasX != hasY { throw MacCtlError(ErrorCode.usage, "scroll: pass both --x and --y, or neither") }
        if hasX { at = try point(a) }
        try Safety.checkPoint(at, action: "scroll")
        if hasX {
            Input.move(to: at)
            Input.pause(40)
        }
        Input.scroll(dx: dx, dy: dy, pixels: unit == "pixel")
        return ["ok": true, "dx": .int(dx), "dy": .int(dy), "unit": .string(unit),
                "x": .double(round1(Double(at.x))), "y": .double(round1(Double(at.y)))]
    }

    /// Optionally activates `--app`, then verifies the frontmost app is allowed.
    static func prepareKeyboardTarget(_ a: ParsedArgs, action: String) async throws -> JSON? {
        try Perm.requireEventPosting()
        var target: JSON?
        if let q = a.string("app") {
            let app = try Apps.resolve(q)
            try Safety.check(app, action: action)
            guard await Apps.activate(app) else {
                throw MacCtlError(ErrorCode.activationFailed, "could not bring \(Apps.name(app)) to the front")
            }
            target = Apps.info(app)
        }
        try Safety.checkFrontmost(action: action)
        if target == nil, let f = Apps.frontmost() { target = Apps.info(f) }
        return target
    }

    static func typeText(_ a: ParsedArgs) async throws -> JSON {
        let text = try a.require("text")
        let chunk = try a.int("chunk") ?? 1
        let delay = try a.int("delay") ?? typeDefaultDelayMs
        guard (1...20).contains(chunk) else { throw MacCtlError(ErrorCode.invalidArgument, "--chunk must be 1-20") }
        guard (0...1000).contains(delay) else { throw MacCtlError(ErrorCode.invalidArgument, "--delay must be 0-1000 ms") }
        let target = try await prepareKeyboardTarget(a, action: "type into")
        Input.type(text, chunk: chunk, delayMs: delay)
        var out = JSONObject()
        out.set("ok", true)
        out.set("chars", .int(text.count))
        out.set("app", target ?? .null)
        return out.json
    }

    static func key(_ a: ParsedArgs) async throws -> JSON {
        let comboStr = try a.requireNonEmpty("combo")
        let combo = try KeyCombo.parse(comboStr)
        _ = try Input.resolve(combo)  // validate before touching focus
        let repeatCount = try a.int("repeat") ?? 1
        guard (1...100).contains(repeatCount) else { throw MacCtlError(ErrorCode.invalidArgument, "--repeat must be 1-100") }
        let target = try await prepareKeyboardTarget(a, action: "send keys to")
        for i in 0..<repeatCount {
            try Input.press(combo)
            if i < repeatCount - 1 { Input.pause(30) }
        }
        var out = JSONObject()
        out.set("ok", true)
        out.set("combo", .string(comboStr))
        out.set("repeat", .int(repeatCount))
        out.set("app", target ?? .null)
        return out.json
    }

    // MARK: - App lifecycle

    static func open(_ a: ParsedArgs) async throws -> JSON {
        let q = try a.requireNonEmpty("app")
        if let running = Apps.find(q, allowPrefix: false) {
            try Safety.check(running, action: "open")
            let active = await Apps.activate(running)
            var o = JSONObject(Apps.info(running))
            o.set("ok", true)
            o.set("launched", false)
            o.set("active", .bool(active))
            return o.json
        }
        guard let url = Apps.findInstalled(q) else {
            throw MacCtlError(ErrorCode.appNotFound, "no installed app matches '\(q)' (try the exact app name or bundle id)")
        }
        try Safety.checkInstalled(url, action: "open")
        let cfg = NSWorkspace.OpenConfiguration()
        // Without Faro's own variables (LaunchEnv).
        cfg.environment = LaunchEnv.forApp(ProcessInfo.processInfo.environment)
        cfg.activates = true
        let app: NSRunningApplication
        do {
            app = try await NSWorkspace.shared.openApplication(at: url, configuration: cfg)
        } catch {
            throw MacCtlError(ErrorCode.launchFailed, "failed to launch \(url.lastPathComponent): \(error.localizedDescription)")
        }
        Apps.wait(timeout: 15) { Apps.isFinishedLaunching(app.processIdentifier) }
        let active = Apps.wait(timeout: 3) { Apps.isFrontmost(app.processIdentifier) }
        var o = JSONObject(Apps.info(app))
        o.set("ok", true)
        o.set("launched", true)
        o.set("active", .bool(active))
        o.set("path", .string(url.path))
        return o.json
    }

    static func activate(_ a: ParsedArgs) async throws -> JSON {
        let app = try Apps.resolve(try a.requireNonEmpty("app"))
        try Safety.check(app, action: "activate")
        let active = await Apps.activate(app)
        guard active else {
            throw MacCtlError(ErrorCode.activationFailed, "could not bring \(Apps.name(app)) to the front")
        }
        var o = JSONObject(Apps.info(app))
        o.set("ok", true)
        o.set("active", true)
        return o.json
    }

    static func quit(_ a: ParsedArgs) throws -> JSON {
        let app = try Apps.resolve(try a.requireNonEmpty("app"), allowPrefix: false)
        try Safety.check(app, action: "quit")
        let wait = try a.double("wait") ?? 5
        let pid = app.processIdentifier
        let force = a.flag("force")
        // --tidy: Faro puts away an app it opened itself. Only the process it started (--pid and --launched, as
        // `launched` gave them: she may have quit the app and opened it again), never the app in front (she is using
        // it now) nor one she brought in front herself since; and one that does not quit by itself (it asks about
        // unsaved changes) is hidden instead of being left in the way.
        let tidy = a.flag("tidy")
        let running = Apps.process(app)
        let opened = try a.int("pid").map { Tidy.Process(pid: Int32($0), launched: try a.double("launched")) }
        if tidy, let why = Tidy.kept(running: running, opened: opened, frontmost: Apps.isFrontmost(pid), hers: Front.byHer(running)) {
            var o = JSONObject(Apps.info(app))
            o.set("ok", true)
            o.set("terminated", false)
            o.set("kept", true)
            o.set("why", .string(why))
            return o.json
        }
        _ = force ? app.forceTerminate() : app.terminate()
        let gone = Apps.wait(timeout: max(0, wait)) { app.isTerminated || !Apps.isAlive(pid) }
        var o = JSONObject(Apps.info(app))
        o.set("ok", true)
        o.set("terminated", .bool(gone))
        if !gone, tidy {
            o.set("hidden", .bool(app.hide()))
        } else if !gone {
            o.set("warning", .string("app is still running after \(JSON.format(wait))s (it may be asking to save changes); inspect with tree, or use --force"))
        }
        return o.json
    }

    // MARK: - Help

    static func usage() -> JSON {
        let lines = [
            "macctl <command> [--option value] — prints one JSON object; errors: {\"error\",\"code\"} + exit 1",
            "permissions [--prompt]",
            "apps [--all]",
            "open --app <name|bundleId|path>   activate --app <...>   quit --app <...> [--force] [--tidy [--pid <n> --launched <seconds>]] [--wait 5]",
            "tree [--app <...>] [--depth 10] [--max 500] [--format json|text] [--ref <ref>] [--window <n>] [--frames]",
            "press --ref <ref> [--app <...>] [--action AXPress] [--expect <title|label>]",
            "setvalue --ref <ref> --text <text> [--app <...>] [--method auto|ax|type] [--expect <...>]",
            "focus --ref <ref> [--app <...>] [--expect <...>]",
            "menu --path \"File>Save As…\" [--app <...>]",
            "click --x <n> --y <n> [--button left|right|middle] [--count 1|2|3] [--modifiers cmd+shift]",
            "move --x <n> --y <n>",
            "scroll [--dy <n>] [--dx <n>] [--x <n> --y <n>] [--unit line|pixel]   (positive dy = down)",
            "type --text <text> [--app <...>] [--chunk 1] [--delay 4]   (chunk = characters per key event, max 20)",
            "key --combo cmd+shift+t [--app <...>] [--repeat 1]",
            "screenshot --out <file.png> [--app <...>] [--max-width 1440] [--display <index>]",
            "windows [--app <...>]",
            "serve   resident engine: JSON lines on stdin/stdout (state, act, open, session, handoff, cancel; see Serve.swift)",
            "All commands accept --timeout <seconds> (default 30). Env: MACCTL_DENY=bundle.id,other.* (added to the built-in list), MACCTL_ALLOW_RUNNERS=1 (terminals and script editors usable), MACCTL_SECURE_TYPING=1 (steps marked secret may type into password fields), MACCTL_LOCK_POLICY=background|stop",
            "Refs: w<N>/i/j (window N of AXWindows, then AXChildren indices), m/i (menu bar), f (focused element), a/i (app children)",
        ]
        return ["version": .string(version), "usage": .array(lines.map { .string($0) })]
    }
}

// MARK: - Menu walking

enum MenuWalker {
    static func title(_ el: AXUIElement) -> String? { AXH.string(AXH.get(el, kAXTitleAttribute)) }

    static func run(appEl: AXUIElement, appName: String, path: [String], openMenus: Bool) throws -> JSON {
        let (bv, berr) = AXH.copy(appEl, kAXMenuBarAttribute)
        try AXH.checkResponsive(berr, app: appName)
        guard let bar = AXH.element(bv) else {
            throw MacCtlError(ErrorCode.menuNotFound, "\(appName) has no accessible menu bar")
        }
        var container = bar
        var trail: [String] = []
        var refPath = RefPath(root: .menuBar)
        var opened: AXUIElement?

        func cancelOpenMenus() {
            guard opened != nil else { return }
            Input.pressKeyCode(53)  // Escape
            Input.pause(30)
            Input.pressKeyCode(53)
        }

        for (level, query) in path.enumerated() {
            let items = AXH.children(container)
            let titles = items.map(title)
            guard let idx = MenuPath.match(query, in: titles) else {
                cancelOpenMenus()
                let where_ = trail.isEmpty ? "the menu bar" : "'" + trail.joined(separator: ">") + "'"
                let avail = titles.compactMap { TextUtil.nonEmpty($0) }.joined(separator: ", ")
                throw MacCtlError(ErrorCode.menuNotFound, "'\(query)' not found in \(where_) of \(appName). Available: \(avail.isEmpty ? "(none)" : avail)")
            }
            let item = items[idx]
            refPath = refPath.child(idx)
            trail.append(titles[idx] ?? query)

            if level == path.count - 1 {
                if AXH.bool(AXH.get(item, kAXEnabledAttribute)) == false {
                    cancelOpenMenus()
                    throw MacCtlError(ErrorCode.menuItemDisabled, "menu item '\(trail.joined(separator: ">"))' is disabled")
                }
                let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
                var out = JSONObject()
                out.set("ok", true)
                out.set("path", .string(trail.joined(separator: ">")))
                out.set("ref", .string(refPath.description))
                switch err {
                case .success: break
                case .cannotComplete:
                    out.set("warning", .string(AXH.slowAckWarning))
                default:
                    cancelOpenMenus()
                    throw MacCtlError(ErrorCode.actionFailed, "pressing '\(trail.joined(separator: ">"))' failed: \(AXH.describe(err))")
                }
                return out.json
            }

            if openMenus {
                AXUIElementPerformAction(item, kAXPressAction as CFString)
                if opened == nil { opened = item }
                Apps.pause(0.3)
            }
            let kids = AXH.children(item)
            guard let subIdx = kids.firstIndex(where: { AXH.string(AXH.get($0, kAXRoleAttribute)) == "AXMenu" }) else {
                cancelOpenMenus()
                throw MacCtlError(ErrorCode.menuNotFound, "'\(trail.joined(separator: ">"))' has no submenu")
            }
            container = kids[subIdx]
            refPath = refPath.child(subIdx)
        }
        throw MacCtlError(ErrorCode.menuNotFound, "empty menu path")
    }
}
