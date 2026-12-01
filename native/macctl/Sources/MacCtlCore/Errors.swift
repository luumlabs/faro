/// Error surfaced to the caller as `{"error": message, "code": code}` with exit status 1.
public struct MacCtlError: Error, Sendable, CustomStringConvertible {
    public let code: String
    public let message: String
    /// Facts the caller acts on that are not words (how much of a secret had been typed when it stopped).
    public let info: JSON?

    public init(_ code: String, _ message: String, info: JSON? = nil) {
        self.code = code
        self.message = message
        self.info = info
    }

    public var description: String { "\(code): \(message)" }
    public var json: JSON { ["error": .string(message), "code": .string(code)] }

    /// Protected access refused the step (macctl ProtectedAccess): `screen_locked` only when the Mac is locked from her
    /// side (her session is not unlocked, or a protected lease holds it), `protected_unavailable` otherwise, and why in
    /// `info.reason` either way. `afterStep` (`info.afterStep`): refused by the check after the step ran, so it was done
    /// or partly done and only its result is not given. The message is for logs; the server says it in her words.
    public static func protectedRefusal(sessionLocked: Bool, reason: String, detail: String, afterStep: Bool = false) -> MacCtlError {
        var info: [(String, JSON)] = [("reason", .string(reason))]
        if afterStep { info.append(("afterStep", .bool(true))) }
        return MacCtlError(sessionLocked ? ErrorCode.screenLocked : ErrorCode.protectedUnavailable,
                           "Protected access could not authorize this task: \(detail)", info: .object(info))
    }
}

/// Stable error codes (part of the CLI contract).
public enum ErrorCode {
    public static let usage = "usage"
    public static let invalidArgument = "invalid_argument"
    public static let noAccessibility = "no_accessibility"
    public static let noScreenRecording = "no_screen_recording"
    public static let appNotFound = "app_not_found"
    public static let appNotResponding = "app_not_responding"
    public static let refNotFound = "ref_not_found"
    public static let refMismatch = "ref_mismatch"
    public static let actionFailed = "action_failed"
    public static let actionUnsupported = "action_unsupported"
    public static let denied = "denied"
    public static let noWindow = "no_window"
    public static let menuNotFound = "menu_not_found"
    public static let menuItemDisabled = "menu_item_disabled"
    public static let launchFailed = "launch_failed"
    public static let activationFailed = "activation_failed"
    public static let captureFailed = "capture_failed"
    public static let cuaUnavailable = "cua_unavailable"
    public static let timeout = "timeout"
    /// The person pressed Esc (or the server stopped the run): the session refuses further actions.
    public static let cancelled = "cancelled"
    /// The person holds the Mac («Tomar el control»).
    public static let personControl = "person_control"
    /// Her session is locked (or has no completed login, or a protected lease holds it): native control waits for her
    /// to unlock it.
    public static let screenLocked = "screen_locked"
    /// The installed protected access refused the step on an unlocked Mac: `info.reason` says why (`service`: its
    /// service could not be reached or verified, or did not admit this helper; `busy`: the protection has not finished
    /// releasing the Mac after a protected task; `grant`: Faro's app did not authorize this task). Never a lock.
    public static let protectedUnavailable = "protected_unavailable"
    /// A password field: only the person types there.
    public static let secureField = "secure_field"
    /// A secret chosen for one site was about to go to a field that is no longer that site's password field.
    public static let pageChanged = "page_changed"
    /// A secret was being typed and its field stopped being where the keys land: typing ended there (`info` says how far it got).
    public static let secretInterrupted = "secret_interrupted"
    /// A window of the app holds private input (hers, or a secret Faro wrote): no picture of that app for the agent.
    public static let privateCapture = "private_capture"
    /// A window with private input outlived the helper that knew which field it was: the app is not read until it closes.
    public static let privateWindow = "private_window"
    /// That field holds a password Faro wrote for her: its text is not copied, cut or searched (she can, from the live view).
    public static let privateField = "private_field"
    /// The step needs a route the policy does not allow now (e.g. bringing the app forward while the person works).
    public static let needsForeground = "needs_foreground"
    /// The Cua driver turned the step away before sending anything, for a reason macctl's own engine cannot safely work
    /// around (its message carries the driver's code and words).
    public static let cuaRefused = "cua_refused"
    public static let internalError = "internal"
}
