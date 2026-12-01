import Foundation
import FaroLockedUseKit
import MacCtlCore
import os

@MainActor
enum ProtectedAccess {
    private static var channel: FaroDesktopChannel?
    private static var preparationError: String?
    private static var scopedAction = false
    private static var validationProbe: LockedUseKeychainProbe?
    private static var validationOwner: String?
    private static var endValidationAfterAction = false
    private static let root = "/Library/Application Support/Faro/LockedUse"
    static var installed: Bool { FileManager.default.fileExists(atPath: root + "/FaroLockService") }
    static var leased: Bool { channel?.isLeased == true }
    private static let log = Logger(subsystem: "com.faro.macctl", category: "ProtectedAccess")

    /// A step the protection did not authorize: said as a lock only when the Mac is locked from her side (her session,
    /// or a lease holding it), and written to the Mac's log with what failed (the day the broker could not be read,
    /// nothing anywhere said EACCES).
    private static func refused(_ error: Error, afterStep: Bool = false) -> MacCtlError {
        var refusal = FaroProtectedRefusal(error)
        // A lease unlocks her session behind the Guardian's shields, so an unlocked session may still be a Mac locked
        // from her side: the broker's phase says which. Not asked when the broker is what failed.
        if !refusal.sessionLocked, refusal.reason != .service, let phase = brokerPhase() {
            refusal = FaroProtectedRefusal(error, protection: phase)
        }
        log.error("refused\(afterStep ? " after the step" : "", privacy: .public): \(refusal.description, privacy: .public)")
        return .protectedRefusal(sessionLocked: refusal.sessionLocked, reason: refusal.reason.rawValue, detail: refusal.detail, afterStep: afterStep)
    }

    /// The broker's phase as its observer says it, or nil when it does not answer.
    private static func brokerPhase() -> LockedUseStateMachine.Phase? {
        guard installed, let observer = try? LockedUseIPCClient(endpoint: .observer, brokerRequirement: LockedUseSigningIdentity.brokerRequirement()) else { return nil }
        defer { observer.close() }
        guard let reply = try? observer.request(.init(operation: .status, session: .current())), reply.result != .denied else { return nil }
        return reply.phase
    }

    static func start() {
        guard installed else { return }
        do {
            channel = try FaroDesktopChannel {
                Flags.shared.interrupt()
                Writer.event("protected_revoked")
            }
        } catch { preparationError = String(describing: error) }
    }

    static var report: JSON {
        var value: [String: Any] = ["installed": installed, "leased": channel?.isLeased == true]
        if let channel, let data = try? JSONEncoder().encode(channel.endpoint),
           let endpoint = try? JSONSerialization.jsonObject(with: data) { value["endpoint"] = endpoint }
        if let preparationError { value["error"] = preparationError }
        return json(value)
    }

    static func status() -> JSON {
        let diagnostic = LockedUseDiagnostics.current()
        guard let data = try? JSONEncoder().encode(diagnostic),
              var value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return report }
        var reachable = false
        if installed, let observer = try? LockedUseIPCClient(endpoint: .observer, brokerRequirement: LockedUseSigningIdentity.brokerRequirement()) {
            defer { observer.close() }
            if let reply = try? observer.request(.init(operation: .status, session: .current())) {
                reachable = reply.result != .denied
                value["phase"] = reply.phase.rawValue
                value["guardsReleased"] = reply.guardsReleased
            }
        }
        value["available"] = diagnostic.available && reachable
        value["brokerReachable"] = reachable
        return json(value)
    }

    static func before(_ cmd: String, args: [String: Any]) throws {
        scopedAction = false
        guard installed else { return }
        let step = ProtectedStep(command: cmd, args: args)
        if step == .administrative { return }
        let validation = ["protected_validation_prepare", "protected_validation", "protected_validation_manual"].contains(cmd)
        let locked = Guard.refresh()
        if validation && cmd != "protected_validation" && locked {
            throw MacCtlError(ErrorCode.screenLocked, "Unlock this Mac normally before starting or completing its protection test")
        }
        if locked && !validation && !LockedUseDiagnostics.current().available {
            throw MacCtlError(ErrorCode.screenLocked, "Protected access has not passed native validation for this Mac and component build")
        }
        if Guard.refresh(), Engine.lockPolicy == .stop {
            throw MacCtlError(ErrorCode.screenLocked, "Native control is paused while locked by the person's setting")
        }
        if step == .tidy {
            // What Faro opened is put away after its task's scope closed: only on a Mac she unlocked herself, which the
            // broker confirms idle with both guards released, as for any unscoped GUI request. Never in a session it
            // unlocked for a task.
            do { try LockedUseActionScope.validate(requireBroker: true) } catch { throw refused(error) }
            return
        }
        guard let channel else {
            throw refused(FaroProtectedRefusal(reason: .grant, detail: "its signed desktop connection is unavailable: \(preparationError ?? "not started")"))
        }
        do {
            if ["live_capture", "live_take", "live_input"].contains(cmd) {
                // A viewer cannot turn a conversation ID into a new unlock.
                if !channel.isLeased { try LockedUseActionScope.validate(requireBroker: true); return }
                guard let conversation = args["conversationId"] as? String else { throw FaroTaskGrant.Failure.wrongRun }
                try channel.beginView(conversationID: conversation)
            } else {
                let scope = args["_protected"] as? [String: Any]
                guard let run = scope?["runId"] as? String, let conversation = scope?["conversationId"] as? String else {
                    // Standalone CLI diagnostics remain available; unscoped GUI
                    // operations may never consume another task's unlocked session.
                    throw FaroTaskGrant.Failure.missing
                }
                if validation && cmd != "protected_validation_prepare" {
                    guard validationProbe != nil, validationOwner == conversation + "/" + run else {
                        throw FaroTaskGrant.Failure.wrongRun
                    }
                }
                try channel.begin(runID: run, conversationID: conversation, validation: cmd == "protected_validation")
                if cmd == "protected_validation_prepare" { validationOwner = conversation + "/" + run }
            }
            scopedAction = true
            try channel.validate()
        } catch {
            if scopedAction { channel.finish(); scopedAction = false }
            throw refused(error)
        }
    }

    /// The scope still holds: between the native validation's own steps, and after each step ran (`afterStep`, from
    /// Serve.handle), where a refusal comes after the step was done or partly done and is told so.
    static func validate(afterStep: Bool = false) throws {
        do {
            if scopedAction { try channel?.validate() }
        } catch { throw refused(error, afterStep: afterStep) }
    }

    /// Before GUI input or reading: nothing has been sent yet, so a refusal here is told like one in `before`.
    static func validateGUI() throws {
        do {
            if scopedAction { try channel?.validate() }
            else if installed { try LockedUseActionScope.validate(requireBroker: true) }
        } catch { throw refused(error) }
    }

    static func after() {
        if scopedAction { channel?.finish(); scopedAction = false }
        if endValidationAfterAction {
            endValidationAfterAction = false
            channel?.endValidationLease()
        }
    }

    static func prepareValidation() async throws -> JSON {
        guard scopedAction, channel?.isLeased != true, LockedUseSession.current().state == .unlocked else {
            throw MacCtlError(ErrorCode.screenLocked, "Start protected-access setup while this Mac is unlocked")
        }
        // Faro's Safe Storage uses the file-based login Keychain. Probe only
        // our disposable item there. The separate Data Protection Keychain
        // requires a provisioned access group that macctl does not claim.
        validationProbe = try LockedUseKeychainProbe(includeDataProtection: false)
        try await ProtectedValidation.run(probe: validationProbe!)
        return ["prepared": true]
    }

    static func validateNative(manual: Bool) async throws -> JSON {
        guard scopedAction, let validationProbe,
              manual ? LockedUseSession.current().state == .unlocked && channel?.isLeased != true : channel?.isLeased == true else {
            throw MacCtlError(ErrorCode.actionFailed, "Protected-access validation has no matching prepared session")
        }
        do {
            try await ProtectedValidation.run(probe: validationProbe)
            try channel?.recordNativeValidation(manual: manual)
            if manual {
                guard validationProbe.cleanup() else { throw LockedUseKeychainProbe.Failure.verification }
                self.validationProbe = nil
                validationOwner = nil
            } else { endValidationAfterAction = true }
            return ["passed": true, "afterManualUnlock": .bool(manual)]
        } catch {
            endValidationAfterAction = channel?.isLeased == true
            throw error
        }
    }

    static func end(_ runID: String) { channel?.end(runID: runID) }

    private static func json(_ value: Any) -> JSON {
        if let object = value as? [String: Any] { return .object(object.keys.sorted().map { ($0, json(object[$0]!)) }) }
        if let array = value as? [Any] { return .array(array.map(json)) }
        if let string = value as? String { return .string(string) }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return .bool(number.boolValue) }
            return .double(number.doubleValue)
        }
        return .null
    }
}
