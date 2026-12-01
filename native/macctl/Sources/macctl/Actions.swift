import AppKit
import ApplicationServices
import MacCtlCore

/// A request's arguments (parsed JSON), with lenient typed accessors.
struct Req {
    let raw: [String: Any]
    init(_ raw: [String: Any]) { self.raw = raw }

    func string(_ k: String) -> String? {
        if let s = raw[k] as? String { return s }
        if let n = raw[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.stringValue }
        return nil
    }

    func requireString(_ k: String) throws -> String {
        guard let s = string(k), !s.trimmingCharacters(in: .whitespaces).isEmpty else {
            throw MacCtlError(ErrorCode.usage, "missing '\(k)'")
        }
        return s
    }

    func int(_ k: String) -> Int? {
        if let n = raw[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.intValue }
        if let s = raw[k] as? String { return Int(s.trimmingCharacters(in: .whitespaces)) }
        return nil
    }

    func double(_ k: String) -> Double? {
        if let n = raw[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.doubleValue.isFinite ? n.doubleValue : nil }
        if let s = raw[k] as? String { return Double(s.trimmingCharacters(in: .whitespaces)) }
        return nil
    }

    func bool(_ k: String) -> Bool? {
        if let n = raw[k] as? NSNumber { return n.boolValue }
        if let s = raw[k] as? String { return ["1", "true", "yes"].contains(s.lowercased()) }
        return nil
    }

    func point(_ x: String = "x", _ y: String = "y") -> CGPoint? {
        guard let px = double(x), let py = double(y) else { return nil }
        return CGPoint(x: px, y: py)
    }

    func steps() -> [Req]? { (raw["steps"] as? [Any])?.compactMap { ($0 as? [String: Any]).map(Req.init) } }
}

/// What one step did and how it reached the app.
struct StepResult {
    var action: String
    var route: InputRoute
    var element: JSON?
    var note: String?
    var engine: String = "macctl"
    var effect: String?
    var durationMs: Int?
    var observationError: String?

    var json: JSON {
        var o = JSONObject()
        o.set("action", .string(action))
        o.set("route", .string(route.rawValue))
        o.set("engine", .string(engine))
        if let effect { o.set("effect", .string(effect)) }
        if let durationMs { o.set("durationMs", .int(durationMs)) }
        if let observationError { o.set("observationError", ["code": .string(observationError)]) }
        if let element { o.set("element", element) }
        if let note { o.set("note", .string(note)) }
        return o.json
    }
}

@MainActor
enum Act {
    static let maxSteps = 30
    private static var cursorConversation: String?

    static func delivered(_ action: String, _ result: Cua.Delivery, element: JSON? = nil) -> StepResult {
        StepResult(action: action, route: result.route, element: element,
                   note: result.effect == .confirmed ? "cua-driver confirmed the input effect"
                       : result.route == .pid ? "cua-driver sent the \(action) to the app in the background; verify the window, and if nothing changed retry with foreground: true"
                       : "cua-driver delivered input; verify the window before any further action",
                   engine: "cua-driver", effect: result.effect.rawValue, durationMs: result.milliseconds,
                   observationError: result.observationError)
    }

    static func cursor(_ point: CGPoint?, _ c: Engine.Ctx, pressed: Bool = false) {
        Overlay.record(point, pid: c.pid, window: point.flatMap { Engine.windowId(c, at: $0) }, conversation: cursorConversation, pressed: pressed)
        if pressed { Overlay.tap(point) } else { Overlay.pointAt(point) }
    }

    /// Runs steps in order on one app, then returns its state (as a diff when that is smaller).
    static func run(_ a: Req) async throws -> JSON {
        // Taken before anything that can take a while (launching the app can take seconds): a «Tomar el control» that
        // arrives during it stops this act too.
        let interruptions = Flags.shared.interruptions
        let previousConversation = cursorConversation
        cursorConversation = a.string("conversationId")
        defer { cursorConversation = previousConversation }
        let session = a.string("session")
        try Session.checkCanAct(session)
        try Guard.requireInteractiveSession()
        Session.beginAct(session, agent: a.string("agent"))
        defer { Session.finishAct() }
        let c = try await Engine.context(a.string("app"), action: "operate")
        guard let steps = a.steps(), !steps.isEmpty else { throw MacCtlError(ErrorCode.usage, "act: 'steps' must be a non-empty list") }
        guard steps.count <= maxSteps else { throw MacCtlError(ErrorCode.invalidArgument, "act: at most \(maxSteps) steps per call") }
        let explicitForeground = a.bool("foreground") == true
        let window = (try? Engine.targetWindow(c, index: nil))?.flatMap { $0.el }
        let near = window.flatMap { AXH.frame($0) }
        // In a browser, the pages these steps act on (the window's now, and each element's own): what a step says
        // of its element is a page's words, which the server hides on a password manager's.
        let browser = WebPage.isBrowser(c.app.bundleIdentifier)
        var touched = browser ? window.map { Pages.top(of: $0) } ?? [] : []
        var results: [JSON] = []
        var observationRequired = false
        var observationError: String?
        func takenOver(_ i: Int, _ step: Req) -> StepError? {
            guard Flags.shared.interruptions != interruptions else { return nil }
            return StepError(index: i, action: step.string("action") ?? "?", done: results,
                             error: MacCtlError(ErrorCode.personControl, "the person has taken control of the Mac; wait until she gives it back"))
        }
        for (i, step) in steps.enumerated() {
            if let e = takenOver(i, step) { throw e }
            do {
                try Session.checkCanAct(session)
                try Guard.requireInteractiveSession()
                Session.touch(session, agent: a.string("agent"), app: c.name, near: near)
                if browser, let el = try Engine.element(c, step) { touched += Pages.around(el) ?? [] }
                let r = try await perform(step, c, explicitForeground: explicitForeground || step.bool("foreground") == true)
                results.append(r.json)
                observationError = r.observationError
                // A delivered input with an uncertain effect must be observed before continuing a batch.
                if r.engine == "cua-driver", r.effect != "confirmed" || observationError != nil { observationRequired = true; break }
            } catch let e as MacCtlError {
                throw StepError(index: i, action: step.string("action") ?? "?", done: results, error: e)
            }
            if let e = takenOver(i, step) { throw e }
            if Flags.shared.abortRequested {
                throw StepError(index: i, action: step.string("action") ?? "?", done: results,
                                error: MacCtlError(ErrorCode.cancelled, "the person stopped the agent (Esc)"))
            }
            if i < steps.count - 1 { Apps.pause(0.05) }
        }
        var o = JSONObject()
        o.set("ok", .bool(results.count == steps.count))
        if c.launched {
            o.set("launched", true)
            o.set("launchedAt", .from(Apps.process(c.app).launched))
            o.set("app", Apps.info(c.app))
        }
        if results.count < steps.count { o.set("remainingSteps", .int(steps.count - results.count)) }
        if observationRequired { o.set("observationRequired", true) }
        o.set("steps", .array(results))
        let places = Pages.places(touched)
        if !places.isEmpty { o.set("pages", .array(places.map { .string($0) })) }
        if let observationError {
            o.set("observationError", ["code": .string(observationError)])
            return o.json
        }
        if a.bool("state") != false || observationRequired {
            // Let the app react (a sheet sliding in, a list loading) before reading it again.
            let settle = min(3, max(0, a.double("wait") ?? 0.25))
            Apps.pause(settle)
            var st = a.raw
            st["app"] = String(c.pid)
            var state: JSON
            do {
                state = try await Engine.state(c, Req(st))
            } catch {
                // Any observation failure (lock, capture, closed window) must preserve submitted inputs.
                o.set("observationRequired", true)
                o.set("observationError", ["code": .string(Guard.refresh() ? ErrorCode.screenLocked : (error as? MacCtlError)?.code ?? ErrorCode.actionFailed)])
                return o.json
            }
            // A press that shows nothing yet usually shows it a moment later (a sheet animating, a list loading, a
            // message going out). Reporting "unchanged" now is how an agent ends up pressing twice: look once more.
            let pressed = steps.contains { StepKind.presses(action: $0.string("action") ?? "", text: $0.string("text"), key: $0.string("key")) }
            if pressed, state["unchanged"]?.boolValue == true, settle < 1, !Flags.shared.abortRequested {
                Apps.pause(0.75)
                do {
                    state = try await Engine.state(c, Req(st))
                } catch {
                    o.set("observationRequired", true)
                    o.set("observationError", ["code": .string(Guard.refresh() ? ErrorCode.screenLocked : (error as? MacCtlError)?.code ?? ErrorCode.actionFailed)])
                    return o.json
                }
            }
            o.set("state", state)
        }
        return o.json
    }

    static func perform(_ s: Req, _ c: Engine.Ctx, explicitForeground fg: Bool) async throws -> StepResult {
        let action = (s.string("action") ?? "").lowercased()
        // Only set_value checks the page again where it writes (Engine.requirePage): a pin on any other step
        // would be a secret going out unchecked.
        if s.string("pageOrigin") != nil, !["set_value", "setvalue"].contains(action) {
            throw MacCtlError(ErrorCode.invalidArgument, "pageOrigin goes with set_value only")
        }
        // x/y the server read off a window's capture: only while that window is where it was pictured.
        if let w = s.raw["pictured"] as? [String: Any], let id = (w["id"] as? NSNumber)?.uint32Value,
           let x = (w["x"] as? NSNumber)?.doubleValue, let y = (w["y"] as? NSNumber)?.doubleValue,
           let why = PicturedWindow.stale(at: CGPoint(x: x, y: y), now: Windows.all().first { $0.id == CGWindowID(id) }?.bounds) {
            throw MacCtlError(ErrorCode.actionFailed, "\(why): nothing was done; capture the app again (or use the element's number)")
        }
        switch action {
        case "click": return try await click(s, c, fg)
        case "secondary", "perform_secondary_action", "press": return try secondary(s, c)
        case "set_value", "setvalue": return try await setValue(s, c, fg)
        case "type", "type_text": return try await typeText(s, c, fg)
        case "key", "press_key": return try await key(s, c, fg)
        case "scroll": return try await scroll(s, c, fg)
        case "drag": return try await drag(s, c, fg)
        case "select_text": return try selectText(s, c)
        case "paste": return try await paste(s, c, fg)
        case "focus": return try focus(s, c)
        case "menu": return try menu(s, c)
        case "wait":
            Apps.pause(min(5, max(0, s.double("seconds") ?? 0.5)))
            return StepResult(action: "wait", route: .ax)
        default:
            throw MacCtlError(ErrorCode.invalidArgument, "unknown step action '\(action)' (click, secondary, set_value, type, key, scroll, drag, select_text, paste, focus, menu, wait)")
        }
    }

    // MARK: Click

    static let primaryActions = ["AXPress", "AXConfirm", "AXPick", "AXOpen"]
    static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]

    private static func shouldForegroundRecover(explicitFg: Bool) -> Bool {
        !explicitFg && Engine.routeAllowed(.foreground, explicit: false)
    }

    /// Runs a Cua background delivery, retrying once for transient pre-dispatch refusals (`lane_busy`, `px_frame_mismatch`).
    private static func tryCua(_ work: () async throws -> Cua.Delivery?) async throws -> Cua.Delivery? {
        do {
            return try await work()
        } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
            if CuaFailure.isRetryableCuaRefusal(e.info?["refusalCode"]?.stringValue) {
                Apps.pause(0.15)
                return try await work()
            }
            throw e
        }
    }

    static func click(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        guard let button = Input.Button(rawValue: shortButton(s.string("button") ?? "left")) else {
            throw MacCtlError(ErrorCode.invalidArgument, "button must be left, right or middle")
        }
        let count = min(3, max(1, s.int("count") ?? 1))
        let mods = try s.string("modifiers").map { try KeyCombo.parseModifiers($0) } ?? []
        let plain = button == .left && count == 1 && mods.isEmpty

        if let el = try Engine.element(c, s) {
            try refuseCopyItem(el, c)
            let summary = Engine.summary(c, el)
            cursor(Engine.center(el), c)
            let available = AXH.actions(el)
            var cuaFailure: MacCtlError?
            if !fg, plain, let point = Engine.center(el), let window = Engine.windowId(c, at: point) {
                do {
                    if let delivery = try await tryCua({ try await Cua.click(at: point, button: buttonToken(button), count: count, modifiers: mods, pid: c.pid, window: window, element: el) }) {
                        cursor(point, c, pressed: true)
                        return delivered("click", delivery, element: summary)
                    }
                } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
                    cuaFailure = e
                }
            }
            let axAllowed = cuaFailure.map { CuaFailure.canFallbackToAXElement($0.info?["refusalCode"]?.stringValue) } ?? true
            if plain, axAllowed {
                for act in primaryActions where available.contains(act) {
                    let err = AXUIElementPerformAction(el, act as CFString)
                    if err == .success || err == .cannotComplete {
                        return StepResult(action: "click", route: .ax, element: summary, note: err == .cannotComplete ? AXH.slowAckWarning : nil)
                    }
                }
                if AXH.isSettable(el, kAXSelectedAttribute), AXH.set(el, kAXSelectedAttribute, kCFBooleanTrue) == .success {
                    return StepResult(action: "click", route: .ax, element: summary, note: "selected")
                }
                let role = AXH.string(AXH.get(el, kAXRoleAttribute)) ?? ""
                if textRoles.contains(role), AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue) == .success {
                    return StepResult(action: "click", route: .ax, element: summary, note: "focused")
                }
            }
            if let cuaFailure {
                if shouldForegroundRecover(explicitFg: fg), let p = Engine.center(el) {
                    var r = try await clickPoint(p, c, button: button, count: count, mods: mods, fg: true, hitTest: false, targetWindow: AXH.element(AXH.get(el, kAXWindowAttribute)))
                    r.element = summary
                    r.note = "recovered in foreground after cua refusal"
                    return r
                }
                throw cuaFailure
            }
            if button == .right, count == 1, available.contains("AXShowMenu"),
               AXUIElementPerformAction(el, "AXShowMenu" as CFString) == .success
            {
                return StepResult(action: "click", route: .ax, element: summary, note: "context menu")
            }
            if available.contains("AXScrollToVisible") { AXUIElementPerformAction(el, "AXScrollToVisible" as CFString) }
            guard let p = Engine.center(el) else {
                throw MacCtlError(ErrorCode.actionFailed, "element has no on-screen frame to click; try a secondary action from its list")
            }
            var r = try await clickPoint(p, c, button: button, count: count, mods: mods, fg: fg, hitTest: false, targetWindow: AXH.element(AXH.get(el, kAXWindowAttribute)))
            r.element = summary
            return r
        }
        guard let p = s.point() else { throw MacCtlError(ErrorCode.usage, "click needs 'element' or 'x' and 'y'") }
        // A point on a context menu's Copy is that item too.
        if PrivateInput.shared.anySecret(pid: c.pid) {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(c.appEl, Float(p.x), Float(p.y), &hit) == .success, let hit {
                try refuseCopyItem(hit, c)
                if let parent = AXH.element(AXH.get(hit, kAXParentAttribute)) { try refuseCopyItem(parent, c) }
            }
        }
        return try await clickPoint(p, c, button: button, count: count, mods: mods, fg: fg, hitTest: plain)
    }

    static func shortButton(_ b: String) -> String {
        switch b.lowercased() {
        case "l": return "left"
        case "r": return "right"
        case "m": return "middle"
        default: return b.lowercased()
        }
    }

    /// The target app was checked when the step began; process-targeted events reach only it, whatever window
    /// covers that point on screen. In front, the app that really is in front is checked again.
    static func clickPoint(_ p: CGPoint, _ c: Engine.Ctx, button: Input.Button, count: Int, mods: KeyModifiers, fg: Bool, hitTest: Bool, targetWindow: AXUIElement? = nil) async throws -> StepResult {
        cursor(p, c, pressed: true)
        // A plain click on something the app exposes is pressed through accessibility: no event at all.
        if hitTest {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(c.appEl, Float(p.x), Float(p.y), &hit) == .success, let el = hit {
                if !fg, let window = Engine.windowId(c, at: p) {
                    if let delivery = try? await tryCua({ try await Cua.click(at: p, button: buttonToken(button), count: count, modifiers: mods, pid: c.pid, window: window, element: el) }) {
                        return delivered("click", delivery, element: Engine.summary(c, el))
                    }
                }
                if textRoles.contains(AXH.string(AXH.get(el, kAXRoleAttribute)) ?? ""), AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue) == .success {
                    return StepResult(action: "click", route: .ax, element: Engine.summary(c, el), note: "focused")
                }
                    if AXH.actions(el).contains("AXPress"), AXUIElementPerformAction(el, "AXPress" as CFString) == .success {
                        return StepResult(action: "click", route: .ax, element: Engine.summary(c, el))
                    }
            }
        }
        let winEl = targetWindow ?? Engine.windowElement(c, at: p)
        let winId = Engine.windowId(c, at: p)
        if fg, Engine.routeAllowed(.foreground, explicit: true) {
            try await Engine.inForeground(c, window: winEl, point: p) {
                try Safety.checkPoint(p, action: "click", targetPID: c.pid, targetWindow: winEl, targetWindowId: winId)
                Input.preservingPointer { Input.click(at: p, button: button, count: count, modifiers: mods) }
            }
            return StepResult(action: "click", route: .foreground)
        }
        try Engine.requireRoute(.pid, explicit: false)
        try Perm.requireEventPosting()
        // Faro's own cursor shows the action; the engine delivering it is Cua when Faro has it, whose click reaches a
        // window that is not in front without moving the person's pointer. Our synthesis stays as the fallback.
        if let window = winId {
            do {
                if let delivery = try await tryCua({ try await Cua.pixelClick(at: p, button: buttonToken(button), count: count, modifiers: mods, pid: c.pid, window: window) }) {
                    return delivered("click", delivery)
                }
            } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
                if shouldForegroundRecover(explicitFg: fg) {
                    try await Engine.inForeground(c, window: winEl, point: p) {
                        try Safety.checkPoint(p, action: "click", targetPID: c.pid, targetWindow: winEl, targetWindowId: window)
                        Input.preservingPointer { Input.click(at: p, button: button, count: count, modifiers: mods) }
                    }
                    return StepResult(action: "click", route: .foreground, note: "recovered in foreground after cua refusal")
                }
                throw e
            }
        }
        try Cua.checkCancellation()
        Input.preservingPointer {
            Input.toProcess(c.pid, window: winId) { Input.click(at: p, button: button, count: count, modifiers: mods) }
        }
        return StepResult(action: "click", route: .pid, note: "sent to the app in the background; if nothing changed, retry with foreground: true")
    }

    /// Cua names the buttons in its own tool set.
    static func buttonToken(_ b: Input.Button) -> String {
        switch b {
        case .left: return "left"
        case .right: return "right"
        case .middle: return "middle"
        }
    }

    // MARK: Accessibility actions

    static func secondary(_ s: Req, _ c: Engine.Ctx) throws -> StepResult {
        guard let el = try Engine.element(c, s) else { throw MacCtlError(ErrorCode.usage, "secondary needs 'element'") }
        try refuseCopyItem(el, c)
        let requested = s.string("name") ?? s.string("axAction") ?? "AXPress"
        let available = AXH.actions(el)
        let action = AXActionName.resolve(requested, available: available)
            ?? AXActionName.resolve(Commands.normalizeAction(requested), available: available)
        guard let action else {
            let shown = available.isEmpty ? "none" : available.map { StateText.compactRole(AXActionName.display($0)) }.joined(separator: ", ")
            throw MacCtlError(ErrorCode.actionUnsupported, "the element does not offer '\(requested)'; its actions: \(shown)")
        }
        cursor(Engine.center(el), c)
        let err = AXUIElementPerformAction(el, action as CFString)
        guard err == .success || err == .cannotComplete else {
            throw MacCtlError(ErrorCode.actionFailed, "\(requested) failed: \(AXH.describe(err))")
        }
        return StepResult(action: "secondary", route: .ax, element: Engine.summary(c, el), note: err == .cannotComplete ? AXH.slowAckWarning : nil)
    }

    static func focus(_ s: Req, _ c: Engine.Ctx) throws -> StepResult {
        guard let el = try Engine.element(c, s) else { throw MacCtlError(ErrorCode.usage, "focus needs 'element'") }
        if AXH.string(AXH.get(el, kAXRoleAttribute)) == "AXWindow" {
            AXH.set(el, kAXMainAttribute, kCFBooleanTrue)
            AXUIElementPerformAction(el, kAXRaiseAction as CFString)
        } else {
            AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
        }
        cursor(Engine.center(el), c)
        return StepResult(action: "focus", route: .ax, element: Engine.summary(c, el))
    }

    static func menu(_ s: Req, _ c: Engine.Ctx) throws -> StepResult {
        let path = try MenuPath.parse(try s.requireString("path"))
        // Copy and Cut from the menu take the focused field's text out, as their shortcuts do.
        if let last = path.last, PrivateInput.shared.secretFocused(pid: c.pid, focus: Engine.focused(c)), CopyItem.isCopyTitle(last, copyTitles(c)) {
            throw takingSecret()
        }
        // Menu items are pressed through accessibility; the app does not need to be in front.
        let r = try Input.toProcess(c.pid) {
            do {
                return try MenuWalker.run(appEl: c.appEl, appName: c.name, path: path, openMenus: false)
            } catch let e as MacCtlError where e.code == ErrorCode.menuNotFound && path.count > 1 {
                return try MenuWalker.run(appEl: c.appEl, appName: c.name, path: path, openMenus: true)
            }
        }
        return StepResult(action: "menu", route: .ax, element: r["path"], note: r["warning"]?.stringValue)
    }

    // MARK: Values and text

    static func setValue(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        guard let el = try Engine.element(c, s) else { throw MacCtlError(ErrorCode.usage, "set_value needs 'element'") }
        let value = s.string("value") ?? s.string("text") ?? ""
        try Engine.refuseSecure(el, marked: s.bool("secret") == true)
        // A secret pinned to a page goes to that page's password field or nowhere: checked before anything is
        // touched, and again at each place below where the text is written.
        try Engine.requirePage(el, s, c)
        cursor(Engine.center(el), c)
        let role = AXH.string(AXH.get(el, kAXRoleAttribute)) ?? ""
        // A field of a page that is no password field: typed as a person types (typeOnPage), whether the text is marked
        // secret or not (TypingRoute: the field decides).
        let secureField = SecretText.isSecureRole(role, subrole: AXH.string(AXH.get(el, kAXSubroleAttribute)))
        let ordinary = TypingRoute.ordinaryField(secureField: secureField, pinnedToPage: s.string("pageOrigin") != nil)
        if ordinary, textRoles.contains(role), ancestor(el, role: "AXWebArea", maxUp: 256) != nil,
           let typed = try await typeOnPage(value, into: el, c, fg: fg, replace: true, action: "set_value") {
            return typed
        }
        // Pop-up buttons: open the menu and pick the item by its title.
        var cuaTextFailure: MacCtlError?
        if !fg, ordinary, textRoles.contains(role), let point = Engine.center(el), let window = Engine.windowId(c, at: point) {
            do {
                if let delivery = try await tryCua({ try await Cua.text(value, at: point, replace: true, pid: c.pid, window: window, element: el) }) {
                    return delivered("set_value", delivery, element: Engine.summary(c, el))
                }
            } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
                cuaTextFailure = e
            }
        }
        if role == "AXPopUpButton" || role == "AXMenuButton" {
            AXUIElementPerformAction(el, kAXPressAction as CFString)
            Apps.pause(0.25)
            let menus = AXH.children(el).filter { AXH.string(AXH.get($0, kAXRoleAttribute)) == "AXMenu" }
            let items = menus.flatMap { AXH.children($0) }
            let titles = items.map { AXH.string(AXH.get($0, kAXTitleAttribute)) }
            if let i = MenuPath.match(value, in: titles) {
                AXUIElementPerformAction(items[i], kAXPressAction as CFString)
                Apps.pause(0.08)
                return StepResult(action: "set_value", route: .ax, element: Engine.summary(c, el))
            }
            Input.toProcess(c.pid) { Input.pressKeyCode(53) }
            let avail = titles.compactMap { TextUtil.nonEmpty($0) }.joined(separator: ", ")
            throw MacCtlError(ErrorCode.actionFailed, "no option '\(value)'; options: \(avail.isEmpty ? "(none)" : avail)")
        }
        if s.string("pageOrigin") != nil || secureField {
            // What Faro writes into a password field is hers alone from here on: the field is not read back and
            // its app is not pictured, whatever the app does with the field next (PrivateInput). Marked before the
            // write, and nothing is written if it cannot be.
            try PrivateInput.shared.markSecret(el, pid: c.pid)
            // A password field is written through accessibility or typed, never one after the other: it reads back
            // as bullets, so a write that landed cannot be told from one that did not by comparing text, and typing
            // «to make sure» doubles the password wherever the select-all before it does not reach the field (a
            // browser window that is not in front).
            // On a page, only Chromium hands the page a value written through accessibility; WebKit sets it without
            // the page hearing of it (a form that listens for input would take the field for empty), so a field on a
            // page of any other app is typed. A field that is on no page is the app's own, written like any other.
            let heard = WebPage.isChromium(c.app.bundleIdentifier) || ancestor(el, role: "AXWebArea", maxUp: 256) == nil
            if heard, AXH.isSettable(el, kAXValueAttribute), try setSecret(el, value, s, c) {
                return StepResult(action: "set_value", route: .ax, element: Engine.summary(c, el))
            }
            let route = try await typeSecret(value, into: el, s, c, fg: fg, replace: true)
            return StepResult(action: "set_value", route: route, element: Engine.summary(c, el))
        }
        if let cuaTextFailure {
            let axFallback = CuaFailure.canFallbackToAXElement(cuaTextFailure.info?["refusalCode"]?.stringValue)
            if !axFallback {
                if shouldForegroundRecover(explicitFg: fg) {
                    return try await recoverTextForeground(value, into: el, c, fg: fg, replace: true, action: "set_value")
                }
                throw cuaTextFailure
            }
        }
        if AXH.isSettable(el, kAXValueAttribute) {
            let numeric = ["AXSlider", "AXIncrementor", "AXValueIndicator", "AXLevelIndicator"].contains(role)
            var wanted: Double?
            if numeric {
                let lo = (AXH.get(el, kAXMinValueAttribute) as? NSNumber)?.doubleValue
                let hi = (AXH.get(el, kAXMaxValueAttribute) as? NSNumber)?.doubleValue
                // Never a guess: a text that is no number would otherwise become 0 (a volume slider mutes) and be reported as set.
                guard let n = NumericValue.parse(value, min: lo, max: hi) else {
                    let range = lo.flatMap { l in hi.map { " (from \(l) to \($0))" } } ?? ""
                    throw MacCtlError(ErrorCode.invalidArgument, "'\(value)' is not a number for this \(role)\(range); give its value as a number")
                }
                wanted = n
            }
            let v: AnyObject = wanted.map { NSNumber(value: $0) } ?? (value as CFString)
            let err = AXH.set(el, kAXValueAttribute, v)
            if err == .success || err == .cannotComplete {
                let back = AXH.stringify(AXH.get(el, kAXValueAttribute))
                if numeric || back == value || err == .cannotComplete {
                    var r = StepResult(action: "set_value", route: .ax, element: Engine.summary(c, el))
                    // What the control holds now, when it is not what was asked (it keeps to its range and steps).
                    if let wanted, let now = (AXH.get(el, kAXValueAttribute) as? NSNumber)?.doubleValue, abs(now - wanted) > 1e-9 {
                        r.note = "the control now holds \(AXH.stringify(AXH.get(el, kAXValueAttribute)) ?? String(now))"
                    }
                    return r
                }
            }
        }
        if let cuaTextFailure {
            if shouldForegroundRecover(explicitFg: fg) {
                return try await recoverTextForeground(value, into: el, c, fg: fg, replace: true, action: "set_value")
            }
            throw cuaTextFailure
        }
        // Type it: focus, select everything, type (to the process, else in front). Only once the keys reach the
        // field: sent to whatever else holds the app's focus, cmd+A and the text would replace her draft.
        AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
        try requireKeysReach(el, c)
        let route = try await keyboard(c, fg: fg) {
            try Input.press(KeyCombo(modifiers: .command, key: .character("a")))
            Input.pause(30)
            if value.isEmpty { Input.pressKeyCode(51) } else { Input.type(value, chunk: 1, delayMs: 2) }
        }
        return StepResult(action: "set_value", route: route, element: Engine.summary(c, el))
    }

    /// Milliseconds between characters typed into a page (a long text goes faster, still a key at a time).
    static func pace(_ text: String) -> Int { text.count > 400 ? 12 : 30 }

    /// A page's field gets the text as a person types it (text that appears at once reads as
    /// pasted, and the page raises its guard): a key at a time at a typing pace, with macctl's own keys (the driver's
    /// typing writes some of it at once through accessibility). To replace, what is there is selected first. A line
    /// break is never a bare Return (a chat would send what is written so far): Shift+Return in a field of several
    /// lines, a space in a field of one. The keys go to the field's window as the app's main one, with the field
    /// holding the focus when typing starts: Esc, or her coming back while
    /// Chromium is typed in front (it drops keys sent to a window behind, so there it is typed in front only while she
    /// is away, or when asked) stop it there. Nil: nothing was sent (the caller writes it as before).
    static func typeOnPage(_ text: String, into el: AXUIElement, _ c: Engine.Ctx, fg: Bool, recovered: Bool = false, replace: Bool, action: String) async throws -> StepResult? {
        guard !text.isEmpty, let win = AXH.element(AXH.get(el, kAXWindowAttribute)) else { return nil }
        let chromium = WebPage.isChromium(c.app.bundleIdentifier)
        let front = fg || recovered || (chromium && Engine.routeAllowed(.foreground, explicit: false))
        if chromium, !front { return nil }
        // Its window is where the app's keys go: made so without bringing the app forward, unless she is in it.
        if AXH.bool(AXH.get(win, kAXMainAttribute)) != true {
            if Apps.frontmost()?.processIdentifier == c.pid, !Engine.routeAllowed(.foreground, explicit: fg) { return nil }
            AXH.set(win, kAXMainAttribute, kCFBooleanTrue)
            _ = Apps.wait(timeout: 1, interval: 0.05) { AXH.bool(AXH.get(win, kAXMainAttribute)) == true }
            guard AXH.bool(AXH.get(win, kAXMainAttribute)) == true else { return nil }
        }
        AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
        // An app behind may say nothing of its focus; the field itself says whether it holds it.
        func holdsFocus() -> Bool {
            if let f = AXH.element(AXH.get(c.appEl, kAXFocusedUIElementAttribute)) { return CFEqual(f, el) }
            return AXH.bool(AXH.get(el, kAXFocusedAttribute)) == true
        }
        _ = Apps.wait(timeout: 0.5, interval: 0.05) { holdsFocus() }
        guard holdsFocus() else { return nil }
        if replace {
            let length = (AXH.stringify(AXH.get(el, kAXValueAttribute)) ?? "").utf16.count
            var range = CFRange(location: 0, length: length)
            if length > 0, let all = AXValueCreate(.cfRange, &range) { AXH.set(el, kAXSelectedTextRangeAttribute, all) }
        }
        let before = AXH.stringify(AXH.get(el, kAXValueAttribute))
        let severalLines = AXH.string(AXH.get(el, kAXRoleAttribute)) == "AXTextArea"
        let lines = AgentText.lines(text)
        let pace = pace(text)
        var sent = 0
        var route: InputRoute = .pid
        func stopped(_ why: String) -> MacCtlError {
            MacCtlError(ErrorCode.actionFailed, "typing stopped after \(sent) of \(text.count) characters: \(why); read the field before going on (do not type it all again)")
        }
        func check() throws {
            do { try Cua.checkCancellation() } catch { if sent == 0 { throw error }; throw stopped("she stopped it") }
            if CuaFailure.shouldStopRecoveredTyping(explicitFg: fg, foreground: front, sent: sent, userActive: !Engine.routeAllowed(.foreground, explicit: false)) {
                throw stopped("she came back to the Mac")
            }
            // Ordinary typing follows the app's current field, including one she selects meanwhile.
            // Secret typing has its own per-character destination checks below.
        }
        for (n, line) in lines.enumerated() {
            if n > 0 {
                try check()
                route = try await keyboard(c, fg: fg, recovered: front && !fg, window: win, own: true) {
                    if severalLines { try Input.press(KeyCombo(modifiers: .shift, key: .keyCode(36))) } else { Input.type(" ", chunk: 1, delayMs: pace) }
                }
                if Input.frontLost { throw stopped("another app came to the front") }
                sent += 1
            }
            var rest = Substring(line)
            while !rest.isEmpty {
                try check()
                let piece = String(rest.prefix(60))
                rest = rest.dropFirst(piece.count)
                route = try await keyboard(c, fg: fg, recovered: front && !fg, window: win, own: true) { Input.type(piece, chunk: 1, delayMs: pace) }
                if Input.frontLost { sent += Input.keysSent; throw stopped("another app came to the front") }
                sent += piece.count
            }
        }
        // Read only the original, ordinary field. No automatic retry: some keys may have landed elsewhere.
        let note = AgentText.typingNote(before: before, after: AXH.stringify(AXH.get(el, kAXValueAttribute)), background: route == .pid)
        return StepResult(action: action, route: route, element: Engine.summary(c, el), note: note)
    }

    /// A secret typed key by key into its password field (SecretTyping: the focus before each character, the field
    /// one longer after each). None is sent until the field holds the focus and, when it is to be replaced, reads
    /// empty: emptied through accessibility, else by keys that carry nothing of the secret. With nothing sent the
    /// step is refused like a page that changed; otherwise the error says how far it got (`info`): how many
    /// characters had been sent and how many of them the field is known to hold, for the server to say what may have
    /// gone elsewhere.
    static func typeSecret(_ value: String, into el: AXUIElement, _ s: Req, _ c: Engine.Ctx, fg: Bool, replace: Bool) async throws -> InputRoute {
        let front = fg && Engine.routeAllowed(.foreground, explicit: true)
        let targetWin = windowFor(el, c)
        func held() -> Bool { (try? Engine.requirePage(el, s, c)) != nil && Engine.holdsKeys(el, c, front: front, strict: s.string("pageOrigin") != nil) }
        func length() -> Int? { AXH.stringify(AXH.get(el, kAXValueAttribute))?.count }
        let characters = value.map { String($0) }
        var stop: SecretTyping.Stop?
        AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
        // Each character waits for the field to hold the focus (held), and says how far it got: that is the report.
        let route = try await keyboard(c, fg: fg, window: targetWin, own: true) {
            // Re-assert focus once inside the target window context before sending any character.
            if !held() {
                if let win = targetWin, AXH.bool(AXH.get(win, kAXMainAttribute)) != true, front || Apps.frontmost()?.processIdentifier != c.pid {
                    AXH.set(win, kAXMainAttribute, kCFBooleanTrue)
                }
                AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
            }
            if !Apps.wait(timeout: 0.45, interval: 0.02, held) {
                // One safe AX focus retry after the window settles — never types until `held()` passes.
                AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
                guard Apps.wait(timeout: 0.35, interval: 0.02, held) else {
                    stop = SecretTyping.Stop(reason: "the password field did not take the focus", sent: 0, landed: nil, focused: false)
                    return
                }
            }
            var base = length()
            if replace, base != 0 {
                if AXH.isSettable(el, kAXValueAttribute) { AXH.set(el, kAXValueAttribute, "" as CFString) }
                if base == nil || !Apps.wait(timeout: 0.3, interval: 0.02, { length() == 0 }) {
                    try Input.press(KeyCombo(modifiers: .command, key: .character("a")))
                    Input.pause(30)
                    Input.pressKeyCode(51)
                }
                if base != nil {
                    guard Apps.wait(timeout: 0.6, interval: 0.02, { length() == 0 }) else {
                        stop = SecretTyping.Stop(reason: "the password field could not be emptied", sent: 0, landed: nil, focused: held())
                        return
                    }
                    base = 0
                }
            }
            stop = SecretTyping.send(characters, base: base, holds: held,
                                     key: { Input.type($0, chunk: 1, delayMs: base == nil ? 2 : 0) },
                                     holding: { counts in Apps.wait(timeout: 1.5, interval: 0.004) { length().map(counts.contains) == true } },
                                     cancelled: { Flags.shared.abortRequested })
        }
        guard let stop else { return route }
        guard stop.sent > 0 else { throw MacCtlError(ErrorCode.pageChanged, "\(stop.reason); nothing was typed") }
        throw MacCtlError(ErrorCode.secretInterrupted, "\(stop.reason) after \(stop.sent) of \(characters.count) characters had been typed",
                          info: ["sent": .int(stop.sent), "of": .int(characters.count), "landed": .from(stop.landed), "focused": .bool(stop.focused)])
    }

    /// A secret written to a password field through accessibility alone. The field reads back as bullets, never as
    /// its text, so the write is known by its length: the field is emptied first, then holds as many characters as
    /// the secret. Chromium answers before the page has the value, hence the short waits. False when the value did
    /// not land: the field is left empty and the caller types it. Typing it as well after a write that did land
    /// would put the secret there twice, or send the keys to whatever holds the focus, which in a window that is not
    /// the key one is another field.
    static func setSecret(_ el: AXUIElement, _ value: String, _ s: Req, _ c: Engine.Ctx) throws -> Bool {
        func length() -> Int { AXH.stringify(AXH.get(el, kAXValueAttribute))?.count ?? 0 }
        func write(_ text: String) throws -> Bool {
            try Engine.requirePage(el, s, c)
            let err = AXH.set(el, kAXValueAttribute, text as CFString)
            guard err == .success || err == .cannotComplete else { return false }
            return Apps.wait(timeout: 0.6, interval: 0.03) { length() == text.count }
        }
        if length() > 0, try !write("") { return false }
        if try value.isEmpty || write(value) { return true }
        _ = try write("")
        return false
    }

    static func typeText(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        let text = s.string("text") ?? ""
        let named = try Engine.element(c, s)
        var target = named
        if let t = target { AXH.set(t, kAXFocusedAttribute, kCFBooleanTrue) }
        target = target ?? Engine.focused(c)
        try Engine.refuseSecure(target, marked: s.bool("secret") == true)
        // Into a password field (only a step Faro marked gets this far): hers alone from here on, as in setValue.
        let password = target.flatMap { Engine.isPassword($0) ? $0 : nil }
        if let password { try PrivateInput.shared.markSecret(password, pid: c.pid) }
        cursor(target.flatMap(Engine.center), c)
        // Into a page's field that is no password field: as a person types (typeOnPage).
        let ordinary = TypingRoute.ordinaryField(secureField: password != nil, pinnedToPage: s.string("pageOrigin") != nil)
        if ordinary, let target, ancestor(target, role: "AXWebArea", maxUp: 256) != nil,
           let typed = try await typeOnPage(text, into: target, c, fg: fg, replace: false, action: "type") {
            return typed
        }
        var cuaTypeFailure: MacCtlError?
        if !fg, ordinary, let target, let point = Engine.center(target), let window = Engine.windowId(c, at: point) {
            do {
                if let delivery = try await tryCua({ try await Cua.text(text, at: point, replace: false, pid: c.pid, window: window, element: target) }) {
                    return delivered("type", delivery, element: Engine.summary(c, target))
                }
            } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
                cuaTypeFailure = e
            }
        }
        // Inserted at the caret through accessibility: the app can stay in the background. A newline is inserted
        // as text here, not pressed as Return, so a form is not submitted by accident.
        let axTypeAllowed = cuaTypeFailure.map { CuaFailure.canFallbackToAXElement($0.info?["refusalCode"]?.stringValue) } ?? true
        if axTypeAllowed, let t = target, AXH.isSettable(t, kAXSelectedTextAttribute) {
            let before = AXH.stringify(AXH.get(t, kAXValueAttribute))
            let err = AXH.set(t, kAXSelectedTextAttribute, text as CFString)
            let after = AXH.stringify(AXH.get(t, kAXValueAttribute))
            if err == .success, after != before || text.isEmpty {
                return StepResult(action: "type", route: .ax, element: Engine.summary(c, t))
            }
        }
        if let cuaTypeFailure {
            if shouldForegroundRecover(explicitFg: fg) {
                return try await recoverTextForeground(text, into: target, c, fg: fg, replace: false, action: "type", requireEl: named)
            }
            throw cuaTypeFailure
        }
        if let password {
            let route = try await typeSecret(text, into: password, s, c, fg: fg, replace: false)
            return StepResult(action: "type", route: route, element: Engine.summary(c, password))
        }
        let before = target.flatMap { AXH.stringify(AXH.get($0, kAXValueAttribute)) }
        // A field the step named takes the keys only once it holds the focus (else they land in another one).
        if let named { try requireKeysReach(named, c) }
        let route = try await keyboard(c, fg: fg) { Input.type(text, chunk: 1, delayMs: 3) }
        var r = StepResult(action: "type", route: route, element: target.map { Engine.summary(c, $0) })
        if route == .pid, let t = target, let b = before, AXH.stringify(AXH.get(t, kAXValueAttribute)) == b, !text.isEmpty {
            r.note = "the field did not change; retry with foreground: true"
        }
        return r
    }

    static func selectText(_ s: Req, _ c: Engine.Ctx) throws -> StepResult {
        guard let el = try Engine.element(c, s) else { throw MacCtlError(ErrorCode.usage, "select_text needs 'element'") }
        // A secret Faro wrote is not read (AXH.fetch shows its field as private input): finding a text in it would read it.
        if PrivateInput.shared.inSecret(el) { throw takingSecret() }
        let needle = try s.requireString("text")
        guard let value = AXH.stringify(AXH.get(el, kAXValueAttribute)) else {
            throw MacCtlError(ErrorCode.actionFailed, "the element has no text value to select in")
        }
        guard let range = TextFind.range(of: needle, in: value, prefix: s.string("prefix"), suffix: s.string("suffix")) else {
            throw MacCtlError(ErrorCode.actionFailed, "'\(needle)' is not in that element's text")
        }
        var r: CFRange
        switch (s.string("selection") ?? "text").lowercased() {
        case "cursor_before": r = CFRange(location: range.location, length: 0)
        case "cursor_after": r = CFRange(location: range.location + range.length, length: 0)
        default: r = CFRange(location: range.location, length: range.length)
        }
        AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
        guard let v = AXValueCreate(.cfRange, &r), AXH.set(el, kAXSelectedTextRangeAttribute, v) == .success else {
            throw MacCtlError(ErrorCode.actionFailed, "the app did not accept the selection")
        }
        return StepResult(action: "select_text", route: .ax, element: Engine.summary(c, el))
    }

    static func paste(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        let text = s.string("text") ?? ""
        let format = (s.string("format") ?? "text").lowercased()
        let secret = s.bool("secret") == true
        let named = try Engine.element(c, s)
        if let t = named { AXH.set(t, kAXFocusedAttribute, kCFBooleanTrue) }
        let target = named ?? Engine.focused(c)
        try Engine.refuseSecure(target, marked: secret)
        let password = target.map(Engine.isPassword) == true
        // Paste lands wherever the app's focus is: in a named element only once it holds it (or the app does not say
        // where its focus is), as with set_value, type and key.
        if let named { try requireKeysReach(named, c) }
        if let target, password { try PrivateInput.shared.markSecret(target, pid: c.pid) }
        let before = target.flatMap { AXH.stringify(AXH.get($0, kAXValueAttribute)) }
        let pb = NSPasteboard.general
        let ours = Clipboard.lend(pb, text: text, html: format == "html", concealed: secret || password)
        var uncertain = false
        defer {
            // Her clipboard comes back once the app has taken Faro's text: the field shows it, or a while has passed.
            let hold = PasteGuard.hold(uncertain: uncertain)
            if let target, before != nil {
                _ = Apps.wait(timeout: hold.wait, interval: 0.05) { AXH.stringify(AXH.get(target, kAXValueAttribute)) != before }
                Apps.pause(0.1)
            } else {
                Apps.pause(hold.fixed)
            }
            Clipboard.giveBack(pb, ifStill: ours)
        }
        let combo = KeyCombo(modifiers: .command, key: .character("v"))
        if let item = Shortcuts.find(c, combo) {
            let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
            if PasteGuard.menuDelivered(err.rawValue) {
                // A late answer is a paste still running: pressing cmd+V too would paste twice (her clipboard, the second time).
                uncertain = err != .success
                return StepResult(action: "paste", route: .ax, element: target.map { Engine.summary(c, $0) }, note: uncertain ? AXH.slowAckWarning : nil)
            }
        }
        let route = try await keyboard(c, fg: fg) { try Input.press(combo) }
        return StepResult(action: "paste", route: route, element: target.map { Engine.summary(c, $0) })
    }

    // MARK: Keys

    static func key(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        let comboStr = try s.requireString("key")
        let combo = try KeyCombo.parse(comboStr)
        _ = try Input.resolve(combo)
        let times = min(50, max(1, s.int("repeat") ?? 1))
        let named = try Engine.element(c, s)
        if let el = named {
            AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
            try requireKeysReach(el, c)
        }
        // A character typed into a password field is typing a password.
        if combo.modifiers.subtracting(.shift).isEmpty, case .character = combo.key { try Engine.refuseSecure(Engine.focused(c)) }
        // Copy takes what holds the focus, read after the step's element took it (naming a field's group or window
        // leaves it in the field), not all the step's element holds.
        if copiesText(combo), named.map(PrivateInput.shared.inSecret) == true || PrivateInput.shared.secretFocused(pid: c.pid, focus: Engine.focused(c)) {
            throw takingSecret()
        }
        var cuaKeyFailure: MacCtlError?
        if !fg, times == 1, let point = (named ?? Engine.focused(c)).flatMap(Engine.center), let window = Engine.windowId(c, at: point) {
            do {
                if let delivery = try await tryCua({ try await Cua.key(combo, pid: c.pid, window: window) }) {
                    cursor(point, c)
                    return delivered("key", delivery)
                }
            } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
                cuaKeyFailure = e
            }
        }
        // Shortcuts that belong to a menu item are pressed through accessibility, with the app in the background. One
        // the app answers late has acted (as in Act.click): pressing it again by keys would do it twice.
        if times == 1, !combo.modifiers.isEmpty, let item = Shortcuts.find(c, combo) {
            let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
            if PasteGuard.menuDelivered(err.rawValue) {
                return StepResult(action: "key", route: .ax, element: Engine.summary(c, item), note: err == .success ? "menu shortcut" : "menu shortcut; \(AXH.slowAckWarning)")
            }
        }
        let keyWin = windowFor(named ?? Engine.focused(c), c)
        if let cuaKeyFailure {
            if shouldForegroundRecover(explicitFg: fg) {
                let route = try await keyboard(c, fg: fg, recovered: true, window: keyWin) {
                    for i in 0..<times {
                        if Flags.shared.abortRequested || Input.frontLost { break }
                        try Input.press(combo)
                        if i < times - 1 { Input.pause(25) }
                    }
                }
                return StepResult(action: "key", route: route, note: "\(comboStr) (recovered in foreground after cua refusal)")
            }
            throw cuaKeyFailure
        }
        let route = try await keyboard(c, fg: fg, window: keyWin) {
            for i in 0..<times {
                if Flags.shared.abortRequested || Input.frontLost { break }
                try Input.press(combo)
                if i < times - 1 { Input.pause(25) }
            }
        }
        return StepResult(action: "key", route: route, note: comboStr)
    }

    /// Whether keys sent to the app now reach this element: it holds the app's focus, or sits inside or holds what
    /// does. Nil when neither the app nor the element says where the focus is (then the keys go as they always did).
    static func keysReach(_ el: AXUIElement, _ c: Engine.Ctx) -> Bool? {
        if AXH.bool(AXH.get(el, kAXFocusedAttribute)) == true { return true }
        guard let focus = Engine.focused(c) else { return nil }
        if CFEqual(focus, el) { return true }
        func inside(_ inner: AXUIElement, _ outer: AXUIElement) -> Bool {
            var node = AXH.element(AXH.get(inner, kAXParentAttribute))
            for _ in 0..<6 {
                guard let n = node else { return false }
                if CFEqual(n, outer) { return true }
                node = AXH.element(AXH.get(n, kAXParentAttribute))
            }
            return false
        }
        return inside(focus, el) || inside(el, focus)
    }

    /// Keys for a named element go only once it holds the focus: the app's focus elsewhere (her document in its main
    /// window, another field) would get them instead. Nothing is sent when it does not take it.
    static func requireKeysReach(_ el: AXUIElement, _ c: Engine.Ctx) throws {
        if !Apps.wait(timeout: 0.35, interval: 0.05, { keysReach(el, c) != false }) {
            AXH.set(el, kAXFocusedAttribute, kCFBooleanTrue)
            _ = Apps.wait(timeout: 0.35, interval: 0.05) { keysReach(el, c) != false }
        }
        if keysReach(el, c) == false {
            throw MacCtlError(ErrorCode.actionFailed, "the element did not take the focus, so nothing was sent (another element of the app holds it); click the element first, or use foreground: true")
        }
    }

    /// The keys of a step sent with the app in front stopped because another app came to the front.
    static func frontTaken() -> MacCtlError {
        MacCtlError(ErrorCode.actionFailed, "the keys stopped after \(Input.keysSent): another app came to the front while they were sent with this app in front (the person is using the Mac); read the field before going on (do not send it all again)")
    }

    /// cmd+C and cmd+X: they take the focused field's text to the clipboard.
    static func copiesText(_ combo: KeyCombo) -> Bool {
        guard combo.modifiers == .command, case .character(let ch) = combo.key else { return false }
        return ch == "c" || ch == "x" || ch == "C" || ch == "X"
    }

    /// A field holding a password Faro wrote for her (PrivateInput.inSecret) keeps its text: its reads and pictures
    /// already leave it out, and copying, cutting or searching it would read it. What she typed herself is not held
    /// back here.
    static func takingSecret() -> MacCtlError {
        MacCtlError(ErrorCode.privateField, "that field holds a password Faro wrote for her (the step's element, or the one with the focus): its text is not copied, cut or searched; she can do it from the live view")
    }

    /// The titles this app gives Copy and Cut: its menu bar's cmd+C and cmd+X items.
    static func copyTitles(_ c: Engine.Ctx) -> [String] {
        ["c", "x"].compactMap { Shortcuts.find(c, KeyCombo(modifiers: .command, key: .character(Character($0)))) }
            .compactMap { AXH.string(AXH.get($0, kAXTitleAttribute)) }
    }

    /// Copy or Cut pressed in a menu (a context menu opened on the field takes the same way as the menu bar's) while
    /// the app's focus is in a secret Faro wrote, or from that field's own menu.
    static func refuseCopyItem(_ item: AXUIElement, _ c: Engine.Ctx) throws {
        guard PrivateInput.shared.anySecret(pid: c.pid), AXH.string(AXH.get(item, kAXRoleAttribute)) == "AXMenuItem" else { return }
        let (v, _) = AXH.multi(item, ["AXMenuItemCmdChar", "AXMenuItemCmdModifiers", "AXTitle"])
        guard CopyItem.takesText(char: AXH.string(v[0]), modifiers: (v[1] as? NSNumber)?.intValue, title: AXH.string(v[2]), copyTitles: copyTitles(c)) else { return }
        if PrivateInput.shared.inSecret(item) || PrivateInput.shared.secretFocused(pid: c.pid, focus: Engine.focused(c), item: item) { throw takingSecret() }
    }

    private static func windowFor(_ el: AXUIElement?, _ c: Engine.Ctx) -> AXUIElement? {
        if let el {
            if AXH.string(AXH.get(el, kAXRoleAttribute)) == "AXWindow" { return el }
            if let win = AXH.element(AXH.get(el, kAXWindowAttribute)) { return win }
            if let p = Engine.center(el) { return Engine.windowElement(c, at: p) }
        }
        return Engine.windowElement(c, at: nil)
    }

    private static func recoverTextForeground(
        _ value: String,
        into el: AXUIElement?,
        _ c: Engine.Ctx,
        fg: Bool,
        replace: Bool,
        action: String,
        requireEl: AXUIElement? = nil
    ) async throws -> StepResult {
        if let el, let typed = try await typeOnPage(value, into: el, c, fg: fg, recovered: true, replace: replace, action: action) {
            return typed
        }
        if let focusEl = requireEl ?? (action == "set_value" ? el : nil) {
            AXH.set(focusEl, kAXFocusedAttribute, kCFBooleanTrue)
            try requireKeysReach(focusEl, c)
        }
        let win = windowFor(el ?? requireEl, c)
        var sent = 0
        var route: InputRoute = .pid
        func stopped(_ why: String) -> MacCtlError {
            MacCtlError(ErrorCode.actionFailed, "typing stopped after \(sent) of \(value.count) characters: \(why); read the field before going on (do not type it all again)")
        }
        if value.isEmpty {
            route = try await keyboard(c, fg: fg, recovered: true, window: win) {
                if replace {
                    try Input.press(KeyCombo(modifiers: .command, key: .character("a")))
                    Input.pause(30)
                    Input.pressKeyCode(51)
                }
            }
        } else {
            var rest = Substring(value)
            var first = true
            while !rest.isEmpty {
                try Cua.checkCancellation()
                if CuaFailure.shouldStopRecoveredTyping(explicitFg: fg, foreground: true, sent: sent, userActive: !Engine.routeAllowed(.foreground, explicit: false)) {
                    throw stopped("she came back to the Mac")
                }
                let piece = String(rest.prefix(24))
                rest = rest.dropFirst(piece.count)
                let doSelectAll = replace && first
                first = false
                route = try await keyboard(c, fg: fg, recovered: true, window: win, own: true) {
                    if doSelectAll {
                        try Input.press(KeyCombo(modifiers: .command, key: .character("a")))
                        Input.pause(30)
                    }
                    Input.type(piece, chunk: 1, delayMs: 2)
                }
                if Input.frontLost {
                    sent += Input.keysSent
                    throw stopped("another app came to the front")
                }
                sent += piece.count
            }
        }
        return StepResult(action: action, route: route, element: el.map { Engine.summary(c, $0) }, note: "recovered in foreground after cua refusal")
    }

    /// Keyboard input to the app's process, or with the app in front when asked (or the Mac is idle). In front, the
    /// keys stop when another app takes the front: an error says how many went, unless the caller reads
    /// Input.frontLost itself (`own`).
    static func keyboard(
        _ c: Engine.Ctx,
        fg: Bool,
        recovered: Bool = false,
        window: AXUIElement? = nil,
        own: Bool = false,
        _ body: () throws -> Void
    ) async throws -> InputRoute {
        Input.gate = KeyGate()
        if (fg || recovered), Engine.routeAllowed(.foreground, explicit: fg) {
            try await Engine.inForeground(c, window: window ?? Engine.windowElement(c, at: nil), body)
            if Input.frontLost, !own { throw frontTaken() }
            return .foreground
        }
        try Engine.requireRoute(.pid, explicit: false)
        try Perm.requireEventPosting()
        try Input.toProcess(c.pid, body)
        return .pid
    }

    // MARK: Scroll and drag

    static func scroll(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        let dir = (s.string("direction") ?? "down").lowercased()
        let pages = max(0.1, min(20, s.double("pages") ?? 1))
        let vertical = ["up", "down", "u", "d"].contains(dir)
        let sign: Double = ["down", "d", "right", "r"].contains(dir) ? 1 : -1
        var el = try Engine.element(c, s)
        var point = s.point()
        if el == nil, let p = point {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(c.appEl, Float(p.x), Float(p.y), &hit) == .success { el = hit }
        }
        // The scroll bar's value, through accessibility.
        if let start = el, let area = ancestor(start, role: "AXScrollArea") {
            let bar = AXH.element(AXH.get(area, vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute))
            if let bar, AXH.isSettable(bar, kAXValueAttribute), let cur = (AXH.get(bar, kAXValueAttribute) as? NSNumber)?.doubleValue {
                let visible = AXH.frame(area)
                let content = AXH.children(area).compactMap(AXH.frame).max { ($0.width * $0.height) < ($1.width * $1.height) }
                var page = 0.2
                if let v = visible, let ct = content {
                    let total = vertical ? ct.height : ct.width
                    let shown = vertical ? v.height : v.width
                    if total > shown + 1 { page = Double(shown / (total - shown)) * 0.9 }
                }
                let next = max(0, min(1, cur + sign * page * pages))
                // At the end of this scroll area: a box inside the page under the point may still scroll (below).
                if next != cur, AXH.set(bar, kAXValueAttribute, NSNumber(value: next)) == .success {
                    cursor(Engine.center(area), c)
                    return StepResult(action: "scroll", route: .ax)
                }
            }
            point = point ?? Engine.center(area)
        }
        if point == nil, let e = el { point = Engine.center(e) }
        if point == nil, let w = try Engine.targetWindow(c, index: nil), let f = AXH.frame(w.el) { point = CGPoint(x: f.midX, y: f.midY) }
        guard let p = point else { throw MacCtlError(ErrorCode.usage, "scroll needs 'element' or 'x' and 'y'") }
        cursor(p, c, pressed: true)
        // With the app behind: the wheel macctl posts to its process is ignored by many (Safari), and a page may scroll
        // in a box of its own (a chat thread) with no scroll bar to set. The driver sends a real wheel at the point:
        // about 0.7 of what scrolls there per page (the scroll area under the point, else the window), never more than
        // 400 points (a box smaller than it looks must not skip lines), in notches of about 90 points.
        if !(fg && Engine.routeAllowed(.foreground, explicit: true)), let window = Engine.windowId(c, at: p) {
            let windowFrame = Windows.all().first { $0.id == window }?.bounds
            let box = el.flatMap { ancestor($0, role: "AXScrollArea") }.flatMap(AXH.frame).flatMap { f in windowFrame.map { f.intersection($0) } ?? f }
            let span = Double(vertical ? (box?.height ?? windowFrame?.height ?? 600) : (box?.width ?? windowFrame?.width ?? 800))
            let notches = Int((min(span * 0.7, 400) * pages / 90).rounded())
            let dirToken = vertical ? (sign > 0 ? "down" : "up") : (sign > 0 ? "right" : "left")
            do {
                if let d = try await tryCua({ try await Cua.scroll(at: p, direction: dirToken, notches: notches, pid: c.pid, window: window) }) {
                    return delivered("scroll", d)
                }
            } catch let e as MacCtlError where e.code == ErrorCode.cuaRefused {
                if shouldForegroundRecover(explicitFg: fg) {
                    let pxRecover = Int((vertical ? 600 : 500) * pages * sign)
                    let winEl = Engine.windowElement(c, at: p)
                    try await Engine.inForeground(c, window: winEl, point: p) {
                        try Safety.checkPoint(p, action: "scroll", targetPID: c.pid, targetWindow: winEl, targetWindowId: window)
                        Input.preservingPointer {
                            Input.move(to: p)
                            Input.scroll(dx: vertical ? 0 : pxRecover, dy: vertical ? pxRecover : 0, pixels: true)
                        }
                    }
                    return StepResult(action: "scroll", route: .foreground, note: "recovered in foreground after cua refusal")
                }
                throw e
            }
        }
        let px = Int((vertical ? 600 : 500) * pages * sign)
        let winEl = Engine.windowElement(c, at: p)
        let winId = Engine.windowId(c, at: p)
        if fg, Engine.routeAllowed(.foreground, explicit: true) {
            try await Engine.inForeground(c, window: winEl, point: p) {
                try Safety.checkPoint(p, action: "scroll", targetPID: c.pid, targetWindow: winEl, targetWindowId: winId)
                Input.preservingPointer {
                    Input.move(to: p)
                    Input.scroll(dx: vertical ? 0 : px, dy: vertical ? px : 0, pixels: true)
                }
            }
            return StepResult(action: "scroll", route: .foreground)
        }
        try Engine.requireRoute(.pid, explicit: false)
        try Perm.requireEventPosting()
        try Cua.checkCancellation()
        Input.preservingPointer {
            Input.toProcess(c.pid, window: Engine.windowId(c, at: p)) {
                Input.move(to: p)
                Input.scroll(dx: vertical ? 0 : px, dy: vertical ? px : 0, pixels: true)
            }
        }
        return StepResult(action: "scroll", route: .pid)
    }

    static func ancestor(_ el: AXUIElement, role: String, maxUp: Int = 8) -> AXUIElement? {
        var cur: AXUIElement? = el
        for _ in 0...maxUp {
            guard let e = cur else { return nil }
            if AXH.string(AXH.get(e, kAXRoleAttribute)) == role { return e }
            cur = AXH.element(AXH.get(e, kAXParentAttribute))
        }
        return nil
    }

    static func drag(_ s: Req, _ c: Engine.Ctx, _ fg: Bool) async throws -> StepResult {
        guard let a = s.point("from_x", "from_y"), let b = s.point("to_x", "to_y") else {
            throw MacCtlError(ErrorCode.usage, "drag needs from_x, from_y, to_x, to_y")
        }
        cursor(a, c)
        if fg, Engine.routeAllowed(.foreground, explicit: true) {
            try await Engine.inForeground(c) {
                try Safety.checkPoint(a, action: "drag", targetPID: c.pid)
                try Safety.checkPoint(b, action: "drag", targetPID: c.pid)
                Input.drag(from: a, to: b)
            }
            cursor(b, c)
            return StepResult(action: "drag", route: .foreground)
        }
        try Engine.requireRoute(.pid, explicit: false)
        try Perm.requireEventPosting()
        Input.toProcess(c.pid, window: Engine.windowId(c, at: a)) { Input.drag(from: a, to: b) }
        cursor(b, c)
        return StepResult(action: "drag", route: .pid, note: "dragging inside a background app works for most content; moving windows or Finder drags may need foreground: true")
    }
}

/// A failure in the middle of a batch: what was done before it.
struct StepError: Error {
    var index: Int
    var action: String
    var done: [JSON]
    var error: MacCtlError
}

// MARK: - Menu shortcuts

@MainActor
enum Shortcuts {
    /// The menu item whose key equivalent is `combo` (cached for 30 s per app).
    static func find(_ c: Engine.Ctx, _ combo: KeyCombo) -> AXUIElement? {
        guard case .character(let ch) = combo.key else { return nil }
        let wanted = String(ch).uppercased()
        // kAXMenuItemModifier*: shift 1, option 2, control 4, no-command 8.
        var mods = 0
        if combo.modifiers.contains(.shift) { mods |= 1 }
        if combo.modifiers.contains(.option) { mods |= 2 }
        if combo.modifiers.contains(.control) { mods |= 4 }
        if !combo.modifiers.contains(.command) { mods |= 8 }
        let items = list(c)
        return items.first { $0.char == wanted && $0.mods == mods }?.el
    }

    static func list(_ c: Engine.Ctx) -> [(char: String, mods: Int, el: AXUIElement)] {
        if let cached = c.reg.shortcuts, Date().timeIntervalSince(cached.at) < 30 { return cached.items }
        var out: [(String, Int, AXUIElement)] = []
        guard let bar = AXH.element(AXH.get(c.appEl, kAXMenuBarAttribute)) else { return [] }
        let deadline = Date().addingTimeInterval(1.5)
        func walk(_ el: AXUIElement, _ depth: Int) {
            guard depth < 4, Date() < deadline else { return }
            for k in AXH.children(el) {
                let (v, _) = AXH.multi(k, ["AXRole", "AXMenuItemCmdChar", "AXMenuItemCmdModifiers", "AXEnabled"])
                let role = AXH.string(v[0])
                if role == "AXMenuItem", let ch = TextUtil.nonEmpty(AXH.string(v[1])), AXH.bool(v[3]) != false {
                    out.append((ch.uppercased(), (v[2] as? NSNumber)?.intValue ?? 0, k))
                }
                if role == "AXMenu" || role == "AXMenuBarItem" || role == "AXMenuItem" { walk(k, depth + 1) }
            }
        }
        walk(bar, 0)
        c.reg.shortcuts = (Date(), out)
        return out
    }
}

// MARK: - Clipboard

enum Clipboard {
    typealias Saved = [[NSPasteboard.PasteboardType: Data]]

    /// A paste in flight: her clipboard, and the change count of the text Faro put in its place.
    private static let lock = NSLock()
    private static var lent: (saved: Saved, ours: Int)?
    private static var termSource: DispatchSourceSignal?

    /// Faro's text on her clipboard for one paste, in place of hers (kept to give back). Marked as passing (concealed
    /// too, for a secret), so clipboard-history apps do not keep it, and for this Mac only: never offered to her other
    /// devices. Returns its change count.
    static func lend(_ pb: NSPasteboard, text: String, html: Bool, concealed: Bool) -> Int {
        let saved = save(pb)
        _ = pb.prepareForNewContents(with: .currentHostOnly)
        let item = NSPasteboardItem()
        if html {
            item.setString(text, forType: .html)
            item.setString(text.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression), forType: .string)
        } else {
            item.setString(text, forType: .string)
        }
        for marker in PasteGuard.markers(concealed: concealed) { item.setData(Data(), forType: NSPasteboard.PasteboardType(marker)) }
        pb.writeObjects([item])
        let ours = pb.changeCount
        lock.lock(); lent = (saved, ours); lock.unlock()
        return ours
    }

    /// Her clipboard back, unless something else was copied since Faro's text went there (that copy is hers).
    static func giveBack(_ pb: NSPasteboard, ifStill ours: Int) {
        lock.lock(); let l = lent; lent = nil; lock.unlock()
        guard let l, PasteGuard.mayRestore(changeCount: pb.changeCount, ours: ours) else { return }
        restore(pb, l.saved)
    }

    /// The server ends the helper with SIGTERM, also in the middle of a step (her mode changed): a paste in flight
    /// still gives her clipboard back first. The process ends within two seconds whatever the clipboard does (the
    /// alarm), and a program it starts gets the usual SIGTERM (a handler, unlike an ignored signal, is not inherited).
    static func giveBackOnTerm() {
        signal(SIGTERM) { _ in alarm(2) }
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
        source.setEventHandler {
            giveBackNow()
            _exit(143)
        }
        source.resume()
        termSource = source
    }

    /// Her clipboard back if a paste in flight has it lent (and nothing was copied since). From any thread: the SIGTERM
    /// handler, and the reader when the server's pipe closes (the server died or quit in the middle of a paste).
    static func giveBackNow() {
        lock.lock(); let l = lent; lent = nil; lock.unlock()
        if let l, PasteGuard.mayRestore(changeCount: NSPasteboard.general.changeCount, ours: l.ours) { restore(NSPasteboard.general, l.saved) }
    }

    static func save(_ pb: NSPasteboard) -> Saved {
        (pb.pasteboardItems ?? []).map { item in
            var d: [NSPasteboard.PasteboardType: Data] = [:]
            for t in item.types { if let data = item.data(forType: t) { d[t] = data } }
            return d
        }
    }

    static func restore(_ pb: NSPasteboard, _ saved: Saved) {
        pb.clearContents()
        let items: [NSPasteboardItem] = saved.map { d in
            let item = NSPasteboardItem()
            for (t, data) in d { item.setData(data, forType: t) }
            return item
        }
        if !items.isEmpty { pb.writeObjects(items) }
    }
}
