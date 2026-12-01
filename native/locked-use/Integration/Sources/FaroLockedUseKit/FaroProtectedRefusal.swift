import Foundation

/// Why protected access refused a step, by what failed. The refusal itself never changes: an unverifiable broker,
/// another task's unlock or a missing grant all stop the step. What changes is what she and the model are told.
/// Until 16 Nov every refusal was «the Mac is locked», also on an unlocked Mac whose broker could not be verified.
public struct FaroProtectedRefusal: Error, CustomStringConvertible, Sendable {
    public enum Reason: String, Sendable {
        /// The installed service could not be reached or verified, or did not admit this client: its files, its daemon
        /// or its approvals (an app updated since it was set up). It is set up again from Faro's Mac settings.
        case service
        /// The broker did not free the Mac for this task: a protected lease holds it (then the Mac is locked from her
        /// side, and is told so), or the protection has not finished releasing it after one.
        case busy
        /// This task's grant from the Faro app was missing, had expired or was another run's.
        case grant
    }

    public let reason: Reason
    /// The Mac was locked from her side when the step was refused: her session was not unlocked (locked, or no
    /// completed login), or a protected lease held it. A lease unlocks the session behind the Guardian's shields, and
    /// CGSession then reads as unlocked: only the broker's phase (`protection`) tells it from her own unlock. Only
    /// then is the Mac called locked.
    public let sessionLocked: Bool
    /// The underlying error, for logs and diagnostics: never the model's or her words.
    public let detail: String

    /// `protection`: the broker's phase when the step was refused, as its observer said it; nil when not known.
    public init(_ error: Error, session: LockedUseSession.State = LockedUseSession.current().state,
                protection: LockedUseStateMachine.Phase? = nil) {
        if let refusal = error as? FaroProtectedRefusal {
            self.init(reason: refusal.reason, detail: refusal.detail, session: session, protection: protection)
        } else {
            self.init(reason: Self.reason(of: error), detail: String(describing: error), session: session, protection: protection)
        }
    }

    public init(reason: Reason, detail: String, session: LockedUseSession.State = LockedUseSession.current().state,
                protection: LockedUseStateMachine.Phase? = nil) {
        self.reason = reason
        sessionLocked = session != .unlocked || protection.map(Self.leaseHolds) == true
        self.detail = detail
    }

    /// A lease is being prepared, holds the Mac or is relocking it. Idle, or relocked and waiting for her own unlock,
    /// is ordinary use.
    static func leaseHolds(_ phase: LockedUseStateMachine.Phase) -> Bool {
        phase != .idle && phase != .awaitingManualUnlock
    }

    public var description: String { "\(reason.rawValue): \(detail)" }

    static func reason(of error: Error) -> Reason {
        switch error {
        case is FaroTaskGrant.Failure: return .grant
        // The broker answered, and what it said is that the Mac is not free for this task: another protected task
        // owns its unlock, or the protection has not finished releasing the last one.
        case is ComputerUseError: return .busy
        // Everything else failed before the broker could answer: connecting, verifying its signature (EACCES when its
        // file cannot be read), being admitted, or the exchange itself.
        default: return .service
        }
    }
}
