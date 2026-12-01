import Foundation

/// Preserve a driver's structured lock refusal across the adapter. Window text, labels and arbitrary
/// error prose are not status codes, and must never turn an unknown delivery into a safe retry.
public enum CuaFailure {
    /// Once an input request was sent, a lock report can describe its observation, not its delivery.
    /// Preserve confirmed effects; otherwise retain an uncertain attempt, never a safe-to-replay refusal.
    public static func inputReceiptWhenLocked(_ reply: [String: Any]) -> [String: Any]? {
        guard isScreenLocked(reply) else { return nil }
        let result = reply["result"] as? [String: Any] ?? reply
        let confirmed = reply["ok"] as? Bool != false && reply["isError"] as? Bool != true && CuaEffect.classify(result) == .confirmed
        let effect = confirmed ? CuaEffect.confirmed : .unverified
        return ["structuredContent": ["effect": effect.rawValue, "observationError": ["code": ErrorCode.screenLocked]]]
    }

    /// Refusals after which macctl's own engine may do the step: the driver sent nothing, and refused only because the
    /// token or the capture it was given went stale (the page changed since the read). macctl then acts on its own
    /// element, in the same window. Not the ones about the window itself (closed, hidden, minimized: macctl's keys would
    /// reach whichever window of the app is in front now) nor those that keep input out of another window (keys it
    /// cannot aim at one window, a target that did not take the focus, another input still running): those stay
    /// errors.
    public static let fallBackCodes: Set<String> = [
        "stale_element_token", "invalid_element_token", "unknown_snapshot", "stale_bare_row", "px_capture_unavailable",
    ]

    /// The driver turned a single call away before sending anything to the app, for one of `fallBackCodes`, and says so
    /// in its answer (`status: refused` with its `refusal`, or `effect: refused`). Not a batch with a failed step.
    public static func refusedBeforeDispatch(_ reply: [String: Any]) -> Bool {
        guard reply["ok"] as? Bool == true, let result = reply["result"] as? [String: Any], result["isError"] as? Bool == true,
              let value = result["structuredContent"] as? [String: Any] else { return false }
        if value["failed_step"] != nil || value["steps"] != nil { return false }
        guard value["status"] as? String == "refused" || value["effect"] as? String == "refused", let code = code(value) else { return false }
        return fallBackCodes.contains(code)
    }

    /// The driver says it turned a single call away before sending anything (whatever the reason).
    public static func refused(_ reply: [String: Any]) -> Bool {
        guard reply["ok"] as? Bool == true, let result = reply["result"] as? [String: Any], result["isError"] as? Bool == true,
              let value = result["structuredContent"] as? [String: Any], value["failed_step"] == nil, value["steps"] == nil else { return false }
        return value["status"] as? String == "refused" || value["effect"] as? String == "refused"
    }

    /// The driver's code for a refusal: its own, or its refusal's.
    static func code(_ value: [String: Any]) -> String? {
        (value["code"] as? String) ?? ((value["refusal"] as? [String: Any])?["code"] as? String)
    }

    /// Extracts the structured refusal code from a raw driver reply.
    public static func refusalCode(_ reply: [String: Any]) -> String? {
        let result = reply["result"] as? [String: Any] ?? [:]
        let error = reply["error"] as? [String: Any] ?? [:]
        let value = result["structuredContent"] as? [String: Any] ?? [:]
        return code(value) ?? (error["code"] as? String) ?? (error["code"] as? NSNumber)?.stringValue
    }

    /// Extracts the driver's escalation hint (`reason` / `recommended`) when present.
    public static func escalation(_ reply: [String: Any]) -> (reason: String?, recommended: String?)? {
        guard let result = reply["result"] as? [String: Any],
              let value = result["structuredContent"] as? [String: Any],
              let esc = value["escalation"] as? [String: Any] else { return nil }
        return (esc["reason"] as? String, esc["recommended"] as? String)
    }

    /// Transient pre-dispatch refusals that are safe to retry once after re-observing.
    public static func isRetryableCuaRefusal(_ code: String?) -> Bool {
        guard let code else { return false }
        return code == "lane_busy" || code == "px_frame_mismatch"
    }

    /// Pre-dispatch refusals where an element-bound AX action (`AXPress` on a verified `AXUIElement`) stays safe.
    public static func canFallbackToAXElement(_ code: String?) -> Bool {
        guard let code else { return false }
        return [
            "off_space_or_ax_unresolved",
            "target_focus_unconfirmed",
            "lane_busy",
            "px_frame_mismatch",
            "minimized_or_hidden_window",
        ].contains(code)
    }

    /// Automatic foreground recovery after CUA refusal stops immediately if the user returns mid-typing.
    public static func shouldStopRecoveredTyping(explicitFg: Bool, foreground: Bool, sent: Int, userActive: Bool) -> Bool {
        foreground && !explicitFg && sent > 0 && userActive
    }

    /// What the driver said when it turned a call away: its code and the first words of its own text, for whoever
    /// reads the failure (never a status the adapter decides on).
    public static func said(_ reply: [String: Any]) -> String {
        let result = reply["result"] as? [String: Any] ?? [:]
        let error = reply["error"] as? [String: Any] ?? [:]
        let value = result["structuredContent"] as? [String: Any] ?? [:]
        let code = code(value) ?? (error["code"] as? String) ?? (error["code"] as? NSNumber)?.stringValue ?? "no code"
        let text = ((result["content"] as? [[String: Any]])?.compactMap { $0["text"] as? String }.joined(separator: " ")) ?? (error["message"] as? String) ?? ""
        let words = text.replacingOccurrences(of: "\n", with: " ")
        return "\(code): \(words.count > 240 ? String(words.prefix(240)) + "…" : words)"
    }

    public static func isScreenLocked(_ reply: [String: Any]) -> Bool {
        let result = reply["result"] as? [String: Any] ?? reply
        let value = result["structuredContent"] as? [String: Any] ?? result
        for object in [reply, result, value] {
            if object["code"] as? String == ErrorCode.screenLocked { return true }
            if let error = object["error"] as? [String: Any], error["code"] as? String == ErrorCode.screenLocked { return true }
        }
        if let reason = value["degraded_reason"] as? String,
           reason == ErrorCode.screenLocked || reason.hasPrefix(ErrorCode.screenLocked + ":") { return true }
        if let background = value["background_input"] as? [String: Any],
           let target = background["exact_window"] as? [String: Any],
           target["status"] as? String == ErrorCode.screenLocked { return true }
        if let refusal = value["refusal"] as? [String: Any], refusal["code"] as? String == ErrorCode.screenLocked { return true }
        return false
    }
}
