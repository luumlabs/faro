import AppKit
import ApplicationServices
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import MacCtlCore

/// The person's live view. Frames stay in memory and input is bound to the exact captured process and window.
/// This is a separate command from agent `act`: holding the Mac never enables another agent to operate it.
@MainActor
enum Live {
    struct Frame {
        let id: String
        let conversation: String
        let pid: pid_t
        let launched: Date?
        let window: CGWindowID
        let bounds: CGRect
        let at: Date
    }
    private static var frames: [String: Frame] = [:]

    static func capture(_ a: Req) async throws -> JSON {
        // Observation uses window-server identity only: no AX, activation, handoff or input.
        // The person's authenticated view can stay visible under lock without granting an input lease.
        let startedLocked = Guard.refresh()
        try Perm.requireScreenRecording()
        let query = try a.requireString("app")
        let running = Apps.running()
        // Apps.resolve also discovers AX focus. Build the matcher records without that interactive query.
        let records = running.map { AppRecord(name: Apps.name($0), bundleId: $0.bundleIdentifier, pid: $0.processIdentifier, regular: $0.activationPolicy == .regular) }
        let candidates = a.int("pid").map { expected in records.filter { Int($0.pid) == expected } } ?? records
        guard let match = AppMatcher.match(query, in: candidates, allowPrefix: false), let app = running.first(where: { $0.processIdentifier == match.pid }) else {
            throw MacCtlError(ErrorCode.noWindow, "The app changed or closed; read its window again")
        }
        // A protected Settings pane cannot be classified without AX; leave it unavailable under lock.
        guard LiveCapturePolicy.canCheckWindow(bundleId: app.bundleIdentifier, locked: startedLocked, accessibility: Perm.accessibility) else { throw MacCtlError(ErrorCode.denied, "Settings cannot be observed without a verified interactive Accessibility session") }
        try Safety.check(app, action: "live")
        let pid = app.processIdentifier
        let launched = app.launchDate
        let name = Apps.name(app)
        if let expected = a.int("pid"), expected != Int(pid) { throw MacCtlError(ErrorCode.noWindow, "The app restarted; read its window again") }
        let hint = a.raw["frame"] as? [String: Any]
        let wanted: CGRect? = {
            if let hint, let x = hint["x"] as? Double, let y = hint["y"] as? Double,
               let w = (hint["w"] ?? hint["width"]) as? Double, let h = (hint["h"] ?? hint["height"]) as? Double {
                return CGRect(x: x, y: y, width: w, height: h)
            }
            return nil
        }()
        let choices = Windows.onScreen().filter { $0.pid == pid && $0.layer == 0 && $0.alpha > 0.01 && $0.bounds.width > 1 && $0.bounds.height > 1 }
        let matching = choices.filter { w in
            if let id = a.int("windowId") { return Int(w.id) == id }
            guard let wanted else { return choices.count == 1 }
            return abs(w.bounds.minX - wanted.minX) < 2 && abs(w.bounds.minY - wanted.minY) < 2 && abs(w.bounds.width - wanted.width) < 2 && abs(w.bounds.height - wanted.height) < 2
        }
        guard matching.count == 1, let window = matching.first else { throw MacCtlError(ErrorCode.noWindow, "The exact window is no longer visible; read it again") }
        let image: CGImage
        let captureSource: String
        if startedLocked {
            image = try await lockedImage(window)
            captureSource = "cua"
        } else {
            do { image = try await screenImage(window); captureSource = "sck" }
            catch {
                guard Guard.refresh() else { throw error }
                image = try await lockedImage(window); captureSource = "cua"
            }
        }
        let locked = Guard.refresh() || startedLocked
        guard !app.isTerminated, app.launchDate == launched, Windows.onScreen().contains(where: { $0.id == window.id && $0.pid == pid && $0.bounds == window.bounds }) else {
            throw MacCtlError(ErrorCode.noWindow, "The window changed during capture")
        }
        // A JPEG, not a lossless PNG: the same window is sent every moment to every device that watches it.
        guard let encoded = LiveFrameImage.encode(image), encoded.data.count < 6_000_000 else { throw MacCtlError(ErrorCode.captureFailed, "Live frame is too large") }
        let conversation = try a.requireString("conversationId")
        let frame = Frame(id: UUID().uuidString, conversation: conversation, pid: pid, launched: launched, window: window.id, bounds: window.bounds, at: Date())
        frames = frames.filter { Date().timeIntervalSince($0.value.at) < 8 }
        if frames.count >= 32 { frames.removeValue(forKey: frames.min(by: { $0.value.at < $1.value.at })!.key) }
        if locked { frames.removeAll() } else { frames[frame.id] = frame }
        return ["frameId": .string(frame.id), "data": .string(encoded.data.base64EncodedString()), "mime": .string(encoded.mime), "width": .int(image.width), "height": .int(image.height), "app": .string(name), "title": .string(window.title ?? name), "pid": .int(Int(pid)), "windowId": .int(Int(window.id)), "holder": .string(Session.personHasControl ? "person" : "agent"), "locked": .bool(locked), "captureSource": .string(captureSource), "cursor": locked ? .null : Overlay.liveCursor(pid: pid, window: window.id, bounds: window.bounds, conversation: conversation)]
    }

    private static func lockedImage(_ window: CGWindowInfo) async throws -> CGImage {
        let preview = try await Cua.livePreview(pid: window.pid, window: window.id, bounds: window.bounds)
        guard let source = CGImageSourceCreateWithData(preview.data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
              image.width == preview.width, image.height == preview.height else {
            throw MacCtlError(ErrorCode.captureFailed, "Invalid live window image")
        }
        return image
    }

    private static func screenImage(_ window: CGWindowInfo) async throws -> CGImage {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let scWindow = content.windows.first(where: { $0.windowID == window.id && $0.owningApplication?.processID == window.pid }) else {
            throw MacCtlError(ErrorCode.noWindow, "The captured window closed")
        }
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let size = CaptureSize.fit(width: Double(window.bounds.width), height: Double(window.bounds.height), pixelScale: 1, maxWidth: 1280)
        let config = SCStreamConfiguration()
        config.width = size.width; config.height = size.height
        config.showsCursor = false; config.ignoreShadowsSingleWindow = true
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    }

    static func take(_ a: Req) throws -> JSON {
        try Guard.requireInteractiveSession()
        Overlay.clearActivity()
        try Session.handoff(id: a.requireString("handoffId"), reason: "Control desde tu chat de Faro", replacing: a.string("previousHandoffId"), conversation: a.string("conversationId"))
        frames.removeAll() // A frame taken before the agent stopped cannot authorize human input.
        return ["holder": "person"]
    }

    static func handBack(_ a: Req) throws -> JSON {
        Overlay.clearActivity()
        let owner = try a.requireString("handoffId")
        if Session.personHasControl { try Session.checkHandoff(owner) }
        Session.endHandoff(id: owner)
        frames.removeAll()
        Writer.event("handback", [("handoffId", .string(owner))])
        return ["holder": "agent"]
    }

    private static func validate(_ frame: Frame, _ owner: String) throws -> NSRunningApplication {
        try Session.checkHandoff(owner)
        try Guard.requireInteractiveSession()
        guard Date().timeIntervalSince(frame.at) < 8,
              let app = NSRunningApplication(processIdentifier: frame.pid), !app.isTerminated, app.launchDate == frame.launched,
              Windows.frontWindow(pid: frame.pid)?.id == frame.window,
              Windows.onScreen().contains(where: { $0.id == frame.window && $0.pid == frame.pid && $0.bounds == frame.bounds }) else {
            throw MacCtlError(ErrorCode.noWindow, "The frame expired or its window moved; wait for a fresh frame")
        }
        try Safety.check(app, action: "operate")
        return app
    }

    /// Her tap on something the app exposes is done through accessibility, the way the agent's own clicks are. The
    /// window she drives from her chat is usually not in front, and a mouse event posted to an app that is not in
    /// front is ignored by many of them: the tap was «sent» and nothing happened. Pressing the control itself needs
    /// no event, no focus and no pointer. What accessibility cannot press falls back to the event, as before.
    ///
    /// Only inside the window she is looking at: an element of another window of the app is never pressed.
    private static func press(at point: CGPoint, app: AXUIElement, frame: Frame, right: Bool) -> Bool {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let start = hit else { return false }
        func role(_ el: AXUIElement) -> String { AXH.string(AXH.get(el, kAXRoleAttribute)) ?? "" }
        let window = role(start) == "AXWindow" ? start : AXH.element(AXH.get(start, kAXWindowAttribute))
        guard let window, AXH.frame(window) == frame.bounds else { return false }
        // The window she taps becomes the one her keys go to (inside its app; the app is not brought to the front).
        if AXH.bool(AXH.get(window, kAXMainAttribute)) != true { _ = AXH.set(window, kAXMainAttribute, kCFBooleanTrue) }
        // An app that answers the action by opening a dialog or a menu often answers late (.cannotComplete) though it
        // has acted, as in Act.click: that is delivered. Sending the tap again by another route would land on whatever
        // is under her finger by then («Delete» in the dialog her tap just opened).
        func perform(_ action: String, on el: AXUIElement) -> Bool {
            let err = AXUIElementPerformAction(el, action as CFString)
            return err == .success || err == .cannotComplete
        }
        func parent(_ el: AXUIElement) -> AXUIElement? {
            guard let up = AXH.element(AXH.get(el, kAXParentAttribute)), !["AXWindow", "AXApplication"].contains(role(up)) else { return nil }
            return up
        }
        if right {
            var el: AXUIElement? = start
            for _ in 0..<6 {
                guard let at = el else { break }
                if AXH.actions(at).contains("AXShowMenu") { return perform("AXShowMenu", on: at) }
                el = parent(at)
            }
            return false
        }
        // What she touched, or what it is drawn inside when it does nothing itself (LiveTap).
        var chain = [start]
        while chain.count < 3, let up = parent(chain[chain.count - 1]) { chain.append(up) }
        if let step = LiveTap.step(chain: chain.map { (role($0), AXH.actions($0)) }, primary: Act.primaryActions, text: Act.textRoles) {
            let at = chain[step.level]
            // A field takes the focus, and its caret goes where she tapped. Where the field cannot say which
            // character is at that point, the event follows (in front it places the caret; behind, the focus stays).
            guard let action = step.action else {
                _ = AXH.set(at, kAXFocusedAttribute, kCFBooleanTrue)
                return caret(in: at, at: point)
            }
            return perform(action, on: at)
        }
        // A row of a list or a sidebar: tapping it selects it.
        var el: AXUIElement? = start
        for _ in 0..<6 {
            guard let at = el else { break }
            if role(at) == "AXRow", AXH.isSettable(at, kAXSelectedAttribute) { return AXH.set(at, kAXSelectedAttribute, kCFBooleanTrue) == .success }
            el = parent(at)
        }
        return false
    }

    /// Puts the caret of a text field at a point of the screen, through accessibility.
    private static func caret(in field: AXUIElement, at point: CGPoint) -> Bool {
        var at = point
        var found: CFTypeRef?
        guard let where_ = AXValueCreate(.cgPoint, &at),
              AXUIElementCopyParameterizedAttributeValue(field, kAXRangeForPositionParameterizedAttribute as CFString, where_, &found) == .success,
              let found, CFGetTypeID(found) == AXValueGetTypeID() else { return false }
        var range = CFRange()
        guard AXValueGetValue(found as! AXValue, .cfRange, &range) else { return false }
        // The character under her finger, and the side of it she tapped: past its middle, the caret goes after it.
        var location = range.location
        var glyph: CFTypeRef?
        var one = CFRange(location: range.location, length: max(1, range.length))
        if let asked = AXValueCreate(.cfRange, &one),
           AXUIElementCopyParameterizedAttributeValue(field, kAXBoundsForRangeParameterizedAttribute as CFString, asked, &glyph) == .success,
           let glyph, CFGetTypeID(glyph) == AXValueGetTypeID() {
            var box = CGRect.zero
            if AXValueGetValue(glyph as! AXValue, .cgRect, &box), box.width > 0, point.x > box.midX { location += max(1, range.length) }
        }
        var caret = CFRange(location: location, length: 0)
        guard let value = AXValueCreate(.cfRange, &caret) else { return false }
        return AXH.set(field, kAXSelectedTextRangeAttribute, value) == .success
    }

    /// Her scroll, through the scroll bar of what is under her finger when the app exposes one: like `press`, it needs
    /// no event, so it works in a window that is not in front. Points of content, positive = down / right.
    private static func scroll(at point: CGPoint, app: AXUIElement, frame: Frame, dx: Int, dy: Int) -> Bool {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let start = hit else { return false }
        let isWindow = AXH.string(AXH.get(start, kAXRoleAttribute)) == "AXWindow"
        guard let window = isWindow ? start : AXH.element(AXH.get(start, kAXWindowAttribute)), AXH.frame(window) == frame.bounds,
              let area = Act.ancestor(start, role: "AXScrollArea"), let shown = AXH.frame(area) else { return false }
        let content = AXH.children(area).compactMap(AXH.frame).max { ($0.width * $0.height) < ($1.width * $1.height) }
        var moved = false
        for (delta, bar, visible, total) in [(dy, kAXVerticalScrollBarAttribute, shown.height, content?.height ?? 0), (dx, kAXHorizontalScrollBarAttribute, shown.width, content?.width ?? 0)] where delta != 0 {
            guard let el = AXH.element(AXH.get(area, bar)), AXH.isSettable(el, kAXValueAttribute),
                  let current = (AXH.get(el, kAXValueAttribute) as? NSNumber)?.doubleValue, total > visible + 1 else { continue }
            let next = max(0, min(1, current + Double(delta) / Double(total - visible)))
            if next == current || AXH.set(el, kAXValueAttribute, NSNumber(value: next)) == .success { moved = true }
        }
        return moved
    }

    /// Her tap. The control itself through accessibility (`press`); what accessibility cannot press (web content,
    /// drawn surfaces) through the driver, whose click reaches a window that is not in front; and the event to the
    /// process, as before, when Faro has no driver or it cannot take the click (a window with her private input is
    /// never shown to it).
    private static func tap(_ event: Req, app: AXUIElement, frame: Frame) async throws {
        guard let x = event.double("x"), let y = event.double("y"), x >= 0, x <= 1, y >= 0, y <= 1 else { throw MacCtlError(ErrorCode.invalidArgument, "Invalid click point") }
        let point = CGPoint(x: frame.bounds.minX + x * frame.bounds.width, y: frame.bounds.minY + y * frame.bounds.height)
        let right = event.string("button") == "right"
        if press(at: point, app: app, frame: frame, right: right) { return }
        if try await Cua.pixelClick(at: point, button: right ? "right" : "left", count: 1, modifiers: [], pid: frame.pid, window: frame.window) != nil { return }
        Input.toProcess(frame.pid, window: frame.window) { Input.click(at: point, button: right ? .right : .left, count: 1, modifiers: []) }
    }

    static func input(_ a: Req) async throws -> JSON {
        let owner = try a.requireString("handoffId")
        let frameId = try a.requireString("frameId")
        guard let frame = frames[frameId], frame.conversation == a.string("conversationId") else { throw MacCtlError(ErrorCode.noWindow, "Unknown live frame") }
        guard let events = a.raw["events"] as? [[String: Any]], !events.isEmpty, events.count <= 24 else { throw MacCtlError(ErrorCode.invalidArgument, "Invalid input events") }
        _ = try validate(frame, owner)
        Flags.shared.clearAbort()
        for raw in events {
            _ = try validate(frame, owner)
            let event = Req(raw)
            // Keys/text go only to the captured window, never whichever window the app most recently focused.
            let appEl = AXH.appElement(frame.pid)
            let focused = AXH.element(AXH.get(appEl, kAXFocusedWindowAttribute))
            // What she types goes to the window she sees: if the app's keys were going to another of its windows (or to
            // none: an app opened behind has no key window yet), the captured one is made the app's main window first,
            // without bringing the app to the front. A scroll is addressed by its point and needs none of this.
            if ["key", "text"].contains(event.string("t") ?? ""), focused.flatMap({ AXH.frame($0) }) != frame.bounds {
                let captured = AXH.elements(AXH.get(appEl, kAXWindowsAttribute)).first { AXH.frame($0) == frame.bounds }
                if let captured { _ = AXH.set(captured, kAXMainAttribute, kCFBooleanTrue) }
                guard AXH.element(AXH.get(appEl, kAXFocusedWindowAttribute)).flatMap({ AXH.frame($0) }) == frame.bounds else {
                    throw MacCtlError(ErrorCode.noWindow, "Click the captured window before typing")
                }
            }
            if event.string("t") == "click" {
                try await tap(event, app: appEl, frame: frame)
            } else {
                try Input.toProcess(frame.pid, window: frame.window) {
                    switch event.string("t") {
                    case "scroll":
                        // Where her finger (or her pointer) was: the list under it scrolls, not whatever is at the middle.
                        var point = CGPoint(x: frame.bounds.midX, y: frame.bounds.midY)
                        if let x = event.double("x"), let y = event.double("y"), x >= 0, x <= 1, y >= 0, y <= 1 {
                            point = CGPoint(x: frame.bounds.minX + x * frame.bounds.width, y: frame.bounds.minY + y * frame.bounds.height)
                        }
                        let dx = max(-2000, min(2000, event.int("dx") ?? 0)), dy = max(-2000, min(2000, event.int("dy") ?? 0))
                        if !scroll(at: point, app: appEl, frame: frame, dx: dx, dy: dy) {
                            Input.move(to: point)
                            Input.scroll(dx: dx, dy: dy, pixels: true)
                        }
                    case "key":
                        try PrivateInput.shared.markFocused(pid: frame.pid, required: (event.string("key") ?? "").lowercased().hasSuffix("+v"))
                        try Input.press(KeyCombo.parse(event.requireString("key")))
                    case "text":
                        let text = try event.requireString("text")
                        guard text.utf8.count <= 16000 else { throw MacCtlError(ErrorCode.invalidArgument, "Text is too long") }
                        try PrivateInput.shared.markFocused(pid: frame.pid, required: true)
                        Input.type(text, chunk: 32, delayMs: 0)
                    default: throw MacCtlError(ErrorCode.invalidArgument, "Unknown input event")
                    }
                }
            }
            if Flags.shared.abortRequested { throw MacCtlError(ErrorCode.cancelled, "Input stopped") }
        }
        return ["ok": true]
    }
}
