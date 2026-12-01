import XCTest
@testable import MacCtlCore

/// What the server hears when protected access refuses a step (ProtectedAccess.before): `screen_locked` only when the
/// session really is locked. On her unlocked Mac every refusal used to be `screen_locked`, and Faro told her and the
/// model «la sesión de la Mac está bloqueada» for a whole day.
final class ProtectedRefusalTests: XCTestCase {
    func testAnUnlockedMacHearsThatProtectedAccessRefusedAndWhy() {
        let error = MacCtlError.protectedRefusal(sessionLocked: false, reason: "service", detail: "signingUnavailable(100013)")
        XCTAssertEqual(error.code, ErrorCode.protectedUnavailable)
        XCTAssertNotEqual(error.code, ErrorCode.screenLocked)
        XCTAssertEqual(error.info?["reason"]?.stringValue, "service")
        XCTAssertTrue(error.message.contains("signingUnavailable(100013)"))
        XCTAssertFalse(error.message.lowercased().contains("locked"), error.message)
    }

    func testALockedMacIsStillALockAndKeepsTheReason() {
        let error = MacCtlError.protectedRefusal(sessionLocked: true, reason: "busy", detail: "A different protected task still owns this Mac.")
        XCTAssertEqual(error.code, ErrorCode.screenLocked)
        XCTAssertEqual(error.info?["reason"]?.stringValue, "busy")
    }

    /// The check after the step (Serve.handle) refuses a step that already ran: what it did is not known, and the
    /// server has to be able to say so. It used to arrive as `internal_error` with the native text.
    func testARefusalAfterTheStepRanSaysTheStepRan() {
        let after = MacCtlError.protectedRefusal(sessionLocked: false, reason: "busy", detail: "stateUnavailable(\"Locked Use stopped before this GUI action.\")", afterStep: true)
        XCTAssertEqual(after.code, ErrorCode.protectedUnavailable)
        XCTAssertEqual(after.info?["reason"]?.stringValue, "busy")
        XCTAssertEqual(after.info?["afterStep"]?.boolValue, true)
        let locked = MacCtlError.protectedRefusal(sessionLocked: true, reason: "grant", detail: "expired", afterStep: true)
        XCTAssertEqual(locked.code, ErrorCode.screenLocked)
        XCTAssertEqual(locked.info?["afterStep"]?.boolValue, true)
        XCTAssertNil(MacCtlError.protectedRefusal(sessionLocked: false, reason: "busy", detail: "x").info?["afterStep"])
    }
}
