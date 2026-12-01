import Foundation
import XCTest
@testable import FaroLockedUseKit

/// A step protected access refused is told by what failed. Until now every refusal was «the Mac is locked»: with the
/// Mac unlocked and the broker unverifiable, she was asked to unlock a Mac that was not locked, all day.
final class FaroProtectedRefusalTests: XCTestCase {
    func testAnUnlockedMacWhoseServiceCannotBeVerifiedIsNotCalledLocked() {
        // What macctl hit on her Mac: the broker's file unreadable, so its signature could not be checked (EACCES).
        let refusal = FaroProtectedRefusal(LockedUsePeerIdentity.Failure.signingUnavailable(100013), session: .unlocked)
        XCTAssertFalse(refusal.sessionLocked)
        XCTAssertEqual(refusal.reason, .service)
        XCTAssertTrue(refusal.detail.contains("signingUnavailable(100013)"), refusal.detail)
    }

    func testEachRefusalSaysWhatFailed() {
        let cases: [(Error, FaroProtectedRefusal.Reason)] = [
            (LockedUsePeerIdentity.Failure.invalidSignature(-67050), .service),
            (LockedUsePeerIdentity.Failure.peerUnavailable(ENOTCONN), .service),
            (LockedUseClientApprovals.Failure.unapproved, .service),
            (LockedUseIPCFrame.Failure.truncated, .service),
            (POSIXError(.ECONNREFUSED), .service),
            (POSIXError(.ENOENT), .service),
            (FaroTaskGrant.Failure.missing, .grant),
            (FaroTaskGrant.Failure.expired, .grant),
            (FaroTaskGrant.Failure.wrongRun, .grant),
            (ComputerUseError.stateUnavailable("A different protected task still owns this Mac."), .busy),
            (ComputerUseError.stateUnavailable("Locked Use belongs to another connection; GUI access is unavailable."), .busy),
        ]
        for (error, reason) in cases {
            XCTAssertEqual(FaroProtectedRefusal(error, session: .unlocked).reason, reason, "\(error)")
        }
    }

    func testOnlyASessionThatIsNotUnlockedIsALock() {
        let error = LockedUsePeerIdentity.Failure.signingUnavailable(100013)
        XCTAssertFalse(FaroProtectedRefusal(error, session: .unlocked).sessionLocked)
        XCTAssertTrue(FaroProtectedRefusal(error, session: .locked).sessionLocked)
        XCTAssertTrue(FaroProtectedRefusal(error, session: .unavailable).sessionLocked)
    }

    /// A protected lease unlocks her session behind the Guardian's shields, and CGSession then reads as unlocked. While
    /// the broker says a lease holds the Mac, or is still relocking it, the Mac is locked from her side: a refusal then
    /// (her own task's lease ending, its grant lapsing, another task's lease) is a lock. It was «La Mac no está
    /// bloqueada, pero otra tarea protegida la está usando», about her own task, on a Mac she had left locked.
    func testARefusalWhileALeaseHoldsTheMacIsALock() {
        let refusals: [Error] = [
            ComputerUseError.stateUnavailable("Locked Use stopped before this GUI action."),
            ComputerUseError.stateUnavailable("Locked Use lease is no longer active."),
            ComputerUseError.stateUnavailable("Locked Use stopped. Unlock the Mac normally before starting another session."),
            ComputerUseError.stateUnavailable("A different protected task still owns this Mac."),
            FaroTaskGrant.Failure.expired,
            FaroTaskGrant.Failure.wrongRun,
        ]
        for phase: LockedUseStateMachine.Phase in [.preparing, .authorizing, .unlocking, .active, .relocking] {
            for error in refusals {
                XCTAssertTrue(FaroProtectedRefusal(error, session: .unlocked, protection: phase).sessionLocked, "\(phase) \(error)")
            }
            XCTAssertTrue(FaroProtectedRefusal(reason: .grant, detail: "x", session: .unlocked, protection: phase).sessionLocked)
        }
        // What failed is still said.
        XCTAssertEqual(FaroProtectedRefusal(FaroTaskGrant.Failure.expired, session: .unlocked, protection: .active).reason, .grant)
        XCTAssertEqual(FaroProtectedRefusal(ComputerUseError.stateUnavailable("Locked Use lease is no longer active."), session: .unlocked, protection: .relocking).reason, .busy)
    }

    /// With no lease on the Mac (or none known), an unlocked session is her own unlock: the protection still releasing
    /// it is not a lock.
    func testWithNoLeaseOnTheMacAnUnlockedSessionIsHers() {
        let error = ComputerUseError.stateUnavailable("Locked Use belongs to another connection; GUI access is unavailable.")
        for phase: LockedUseStateMachine.Phase? in [.idle, .awaitingManualUnlock, nil] {
            XCTAssertFalse(FaroProtectedRefusal(error, session: .unlocked, protection: phase).sessionLocked, "\(String(describing: phase))")
        }
        XCTAssertTrue(FaroProtectedRefusal(error, session: .locked, protection: .idle).sessionLocked)
    }
}
