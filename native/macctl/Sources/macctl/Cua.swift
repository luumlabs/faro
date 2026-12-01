import AppKit
import CoreGraphics
import Foundation
import MacCtlCore

/*
 * Input through the Cua Driver that ships inside Faro (MIT; native/cua). macctl starts it as its own child and is the
 * only program that talks to it (CuaDriver); when Faro was built without it, everything here answers «not delivered»
 * and macctl's own engine does the work.
 *
 * macctl keeps what it is good at — the accessibility tree, refs, capture, menus, the policies and Faro's cursor —
 * and delegates compatible clicks, typing, value changes and keys to the driver before native fallback.
 * Protected human input and Vault secrets remain in Faro's private path.
 *
 * Nothing here authorizes anything: the gate has already decided. Only a failure before submitting input permits
 * native fallback. A missing acknowledgement requires observation before any further action.
 */
enum Cua {
    struct Delivery {
        let effect: CuaEffect
        let milliseconds: Int
        var observationError: String? = nil
        /// How the driver says it reached the app: an accessibility action, or events posted to its process.
        var route: InputRoute = .ax
    }
    private static let transport = CuaTransport { CuaDriver.shared.connection() }
    private static let session = "faro-\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString)"
    private static let previewSession = "faro-live-\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString)"
    private static var previewLastUse = Date.distantPast

    /// Human observation only. A session of its own avoids changing the agent's tokens and snapshots.
    /// No AX tree, activation, input or file export; private pixels stay on the authenticated live path.
    static func livePreview(pid: pid_t, window: CGWindowID, bounds: CGRect) async throws -> CuaPreview {
        // A protected session uses in-process capture. The driver is not a
        // participant in Faro's revocation/drain protocol.
        guard await !ProtectedAccess.leased else {
            throw MacCtlError(ErrorCode.cuaUnavailable, "Protected access uses Faro's scoped window capture")
        }
        // Driver sessions expire while the phone is away. Renew only our observation lifecycle, never authority.
        if Date().timeIntervalSince(previewLastUse) > 60 {
            let args = try JSONSerialization.data(withJSONObject: ["session": previewSession])
            switch await transport.call("start_session", arguments: args, session: previewSession) {
            case .unavailable: throw MacCtlError(ErrorCode.cuaUnavailable, "Cua live observation is not connected")
            case .uncertain: throw MacCtlError(ErrorCode.captureFailed, "Cua did not confirm the observation session")
            case .reply(let data):
                guard let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      reply["ok"] as? Bool == true, let result = reply["result"] as? [String: Any], result["isError"] as? Bool != true else {
                    throw MacCtlError(ErrorCode.captureFailed, "Cua refused the observation session")
                }
            }
        }
        previewLastUse = Date()
        let arguments = try JSONSerialization.data(withJSONObject: [
            "pid": Int(pid), "window_id": Int(window), "display_only": true,
            "include_accessibility_tree": false, "include_screenshot": true, "max_dimension": 1280,
        ])
        let response = await transport.call("get_window_state", arguments: arguments, session: previewSession)
        switch response {
        case .unavailable:
            throw MacCtlError(ErrorCode.cuaUnavailable, "Cua live observation is not connected")
        case .uncertain:
            throw MacCtlError(ErrorCode.captureFailed, "Cua did not confirm the requested window image")
        case .reply(let data):
            guard let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let preview = CuaPreview.parse(reply, pid: Int(pid), window: Int(window), bounds: bounds) else {
                throw MacCtlError(ErrorCode.captureFailed, "Cua refused or could not verify this exact window image")
            }
            return preview
        }
    }

    static func checkCancellation() throws {
        if Flags.shared.abortRequested {
            throw MacCtlError(ErrorCode.cancelled, "the person stopped the agent; no further input was sent")
        }
    }

    /// nil is safe to fall back only before input was submitted. An unknown outcome must be observed, not replayed.
    private static func call(_ tool: String, _ args: [String: Any], input: Bool = false, point: CGPoint? = nil) async throws -> [String: Any]? {
        try checkCancellation()
        if await ProtectedAccess.leased { return nil }
        guard let arguments = try? JSONSerialization.data(withJSONObject: args) else { return nil }
        let response = await transport.call(tool, arguments: arguments, session: session)
        if !input { try checkCancellation() }
        switch response {
        case .unavailable:
            try checkCancellation()
            return nil
        case .uncertain:
            if input { throw MacCtlError(ErrorCode.actionFailed, "cua-driver did not confirm the action; read the window before deciding what to do next") }
            return nil
        case .reply(let data):
            guard let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw MacCtlError(ErrorCode.actionFailed, "cua-driver returned an invalid acknowledgement; observe before continuing")
            }
            if CuaFailure.isScreenLocked(reply) {
                if input { return CuaFailure.inputReceiptWhenLocked(reply) }
                throw MacCtlError(ErrorCode.screenLocked, "cua-driver reports a locked session; native interaction requires a verified interactive session")
            }
            guard reply["ok"] as? Bool == true,
                  let result = reply["result"] as? [String: Any], result["isError"] as? Bool != true else {
                // Turned away before anything was sent (a token that went stale as the page changed, a hidden
                // window…): macctl's own engine does the step, as it did before the driver.
                if CuaFailure.refusedBeforeDispatch(reply) { return nil }
                if CuaFailure.refused(reply) {
                    let info = await refusalDiagnostics(reply: reply, args: args, point: point)
                    throw MacCtlError(ErrorCode.cuaRefused, "cua-driver refused the step before sending it (\(CuaFailure.said(reply)))", info: info)
                }
                throw MacCtlError(ErrorCode.actionFailed, "cua-driver refused or could not confirm access; resolve the refusal before trying another route (\(CuaFailure.said(reply)))")
            }
            return result
        }
    }

    @MainActor
    private static func refusalDiagnostics(reply: [String: Any], args: [String: Any], point: CGPoint?) -> JSON {
        var o = JSONObject()
        if let code = CuaFailure.refusalCode(reply) { o.set("refusalCode", .string(code)) }
        if let esc = CuaFailure.escalation(reply) {
            var e = JSONObject()
            e.setIfPresent("reason", esc.reason)
            e.setIfPresent("recommended", esc.recommended)
            o.set("escalation", e.json)
        }
        let idle = Guard.userIdleSeconds
        o.set("userActive", .bool(idle <= 45))
        o.set("userIdleSeconds", .int(Int(idle)))
        if let rawPid = args["pid"] as? Int {
            let pid = pid_t(rawPid)
            let wid = (args["window_id"] as? Int).map { CGWindowID($0) }
            let diag = Windows.diagnose(targetPid: pid, targetWindow: wid, point: point)
            o.merge(diag.json)
        }
        return o.json
    }

    /// Ground the next token in exactly this window and the same session. No screenshot is needed for AX input.
    private static func read(pid: pid_t, window: CGWindowID) async throws -> [[String: Any]] {
        // Cua's tree does not know Faro's private-field marks. Never send such a window to another reader.
        do { try PrivateInput.shared.requirePublicCapture(pid: pid) } catch { return [] }
        guard let result = try await call("get_window_state", [
            "pid": Int(pid), "window_id": Int(window), "tree_format": "elements",
            "include_screenshot": false, "max_elements": 400, "timeout_ms": 1000,
        ]), let structured = result["structuredContent"] as? [String: Any] else { return [] }
        // The driver cannot reach this window in the background (hidden, on another Space…; a locked Mac is said
        // above): nothing was sent, so macctl's own engine does the step.
        if structured["degraded"] as? Bool == true || structured["escalation"] as? [String: Any] != nil { return [] }
        guard let elements = structured["elements"] as? [[String: Any]] else { return [] }
        return elements
    }

    /// Only unmodified, single AX clicks use this route. Modified/double clicks keep their original semantics in
    /// macctl; a click by point is `pixelClick`.
    static func click(at point: CGPoint, button: String, count: Int, modifiers: KeyModifiers, pid: pid_t, window: CGWindowID, element: AXUIElement? = nil) async throws -> Delivery? {
        try checkCancellation()
        guard count == 1, button == "left", modifiers.isEmpty, let element,
              AXH.actions(element).contains("AXPress"), let bounds = AXH.frame(element),
              let role = AXH.string(AXH.get(element, kAXRoleAttribute)) else { return nil }
        let start = Date()
        let elements = try await read(pid: pid, window: window)
        try checkCancellation()
        let pressable = elements.filter { element in
            (element["actions"] as? [String] ?? []).contains { ["press", "axpress"].contains($0.lowercased()) }
        }
        guard let token = CuaTarget.token(elements: pressable, role: role, frame: bounds) else { return nil }
        return try await deliver("click", ["element_token": token, "pid": Int(pid), "window_id": Int(window),
                                       "delivery_mode": "background", "post_action_wait": "none"], start: start, point: point)
    }

    /// A click by point, for what accessibility cannot press (web content, drawn surfaces). The driver's events reach
    /// a window that is not in front, where many apps ignore the ones macctl posts to their process, and the person's
    /// pointer stays where it is. Modified clicks are not delivered in the background by the driver: macctl's route.
    static func pixelClick(at point: CGPoint, button: String, count: Int, modifiers: KeyModifiers, pid: pid_t, window: CGWindowID) async throws -> Delivery? {
        try checkCancellation()
        guard modifiers.isEmpty else { return nil }
        let start = Date()
        guard let capture = try await capture(pid: pid, window: window), let pixel = capture.pixel(for: point) else { return nil }
        return try await deliver("click", [
            "x": Double(pixel.x), "y": Double(pixel.y), "capture_id": capture.id, "pid": Int(pid), "window_id": Int(window),
            "button": button, "count": count, "delivery_mode": "background", "post_action_wait": "none",
        ], start: start, point: point)
    }

    /// A scroll at a point of a window that is not in front (12 Nov 2026: Safari ignores the wheel macctl posts to its
    /// process, and a chat's thread scrolls in a box of its own). The driver sends a real wheel at that point, so the
    /// box under it scrolls; where an app drops background wheels (Chromium), it reveals what is past that box's edge
    /// through accessibility. `notches`: wheel notches.
    static func scroll(at point: CGPoint, direction: String, notches: Int, pid: pid_t, window: CGWindowID) async throws -> Delivery? {
        try checkCancellation()
        let start = Date()
        guard ["up", "down", "left", "right"].contains(direction),
              let capture = try await capture(pid: pid, window: window), let pixel = capture.pixel(for: point) else { return nil }
        return try await deliver("scroll", [
            "x": Double(pixel.x), "y": Double(pixel.y), "pid": Int(pid), "window_id": Int(window),
            "direction": direction, "amount": max(1, min(30, notches)), "delivery_mode": "background", "post_action_wait": "none",
        ], start: start, point: point)
    }

    /// The driver's own capture of the window, which a click by point is bound to (CuaCapture). The image comes back
    /// with it and is dropped here; it is asked no larger than the live view's.
    private static func capture(pid: pid_t, window: CGWindowID) async throws -> CuaCapture? {
        // Cua's capture does not know Faro's private-field marks. Never send such a window to another reader.
        do { try PrivateInput.shared.requirePublicCapture(pid: pid) } catch { return nil }
        guard let bounds = Windows.onScreen().first(where: { $0.id == window && $0.pid == pid })?.bounds else { return nil }
        do {
            guard let result = try await call("get_window_state", [
                "pid": Int(pid), "window_id": Int(window), "include_accessibility_tree": false,
                "include_screenshot": true, "max_image_dimension": 1280,
            ]) else { return nil }
            return CuaCapture.parse(result, pid: Int(pid), window: Int(window), bounds: bounds)
        } catch let error as MacCtlError where error.code != ErrorCode.cancelled && error.code != ErrorCode.screenLocked {
            // Nothing has been sent to the app yet: whatever kept the driver from capturing (macOS has not let the
            // app capture windows, a window it cannot see) leaves the click to macctl's own route. Her stop, and a
            // locked Mac, stand.
            return nil
        }
    }

    private static func deliver(_ tool: String, _ args: [String: Any], start: Date, point: CGPoint? = nil) async throws -> Delivery? {
        // Direct token delivery fails stale handles instead of run_steps re-finding a different control by name.
        // Act.run supplies the bounded post-action observation before any uncertain input can continue.
        guard let reply = try await call(tool, args, input: true, point: point) else { return nil }
        let effect = CuaEffect.classify(reply)
        if effect == .refused {
            let info = await refusalDiagnostics(reply: reply, args: args, point: point)
            throw MacCtlError(ErrorCode.actionFailed, "cua-driver refused the action; read the window and resolve the refusal, without repeating through another engine", info: info)
        }
        let structured = reply["structuredContent"] as? [String: Any]
        let observation = structured?["observationError"] as? [String: Any]
        return Delivery(effect: effect, milliseconds: Int(Date().timeIntervalSince(start) * 1000),
                        observationError: observation?["code"] as? String == ErrorCode.screenLocked ? ErrorCode.screenLocked : nil,
                        route: structured?["route"] as? String == "synthetic_events" ? .pid : .ax)
    }

    /// Two things the driver does through an app's scripting interface (Apple Events), which would have macOS ask
    /// her whether Faro may control that app, are never asked of it and stay with macctl's own engine: saving with
    /// cmd+S a background document whose Save item is disabled (`key`), and renaming a file by setting the value of
    /// its name in a Finder window (`text` with `replace`). As it runs inside Faro the driver has no switch for this
    /// (CuaLaunch.arguments).
    private static func scripted(key combo: KeyCombo) -> Bool {
        if case .character(let c) = combo.key { return combo.modifiers == .command && c.lowercased() == "s" }
        return false
    }

    /// `pace`: milliseconds between characters, one key each (a page's field: Act.typeOnPage); 0, the driver's fastest.
    /// `foreground`: the window is brought in front for the typing and the front is given back (Chromium drops keys
    /// sent to a window that is behind).
    static func text(_ text: String, at point: CGPoint, replace: Bool, pid: pid_t, window: CGWindowID, element: AXUIElement, pace: Int = 0, foreground: Bool = false) async throws -> Delivery? {
        if replace, NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder" { return nil }
        guard let bounds = AXH.frame(element), let role = AXH.string(AXH.get(element, kAXRoleAttribute)) else { return nil }
        let start = Date()
        let elements = try await read(pid: pid, window: window)
        let fields = elements.filter { element in
            let role = (element["role"] as? String ?? "").lowercased()
            return ["textfield", "textarea", "combobox", "searchfield", "axtextfield", "axtextarea", "axcombobox", "axsearchfield"].contains(role)
        }
        guard let token = CuaTarget.token(elements: fields, role: role, frame: bounds) else { return nil }
        var args: [String: Any] = ["element_token": token, "pid": Int(pid), "window_id": Int(window), "post_action_wait": "none"]
        args[replace ? "value" : "text"] = text
        if !replace { args["delivery_mode"] = foreground ? "foreground" : "background"; args["delay_ms"] = max(0, min(200, pace)) }
        return try await deliver(replace ? "set_value" : "type_text", args, start: start, point: point)
    }

    static func key(_ combo: KeyCombo, pid: pid_t, window: CGWindowID) async throws -> Delivery? {
        do { try PrivateInput.shared.requirePublicCapture(pid: pid) } catch { return nil }
        if scripted(key: combo) { return nil }
        let names: [UInt16: String] = [36:"return",48:"tab",49:"space",51:"delete",53:"escape",115:"home",119:"end",116:"pageup",121:"pagedown",123:"left",124:"right",125:"down",126:"up"]
        let key: String
        switch combo.key { case .character(let c): key = String(c); case .keyCode(let code): guard let name = names[code] else { return nil }; key = name }
        let modifiers = [(KeyModifiers.command,"cmd"),(.shift,"shift"),(.option,"option"),(.control,"ctrl"),(.function,"fn")].filter { combo.modifiers.contains($0.0) }.map { $0.1 }
        return try await deliver("press_key", ["key": key, "modifiers": modifiers, "pid": Int(pid), "window_id": Int(window), "delivery_mode": "background", "post_action_wait": "none"], start: Date())
    }
}
