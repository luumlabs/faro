import XCTest
@testable import MacCtlCore

final class CuaFailureTests: XCTestCase {
    /// The driver's own refusals, as it answers them (cua-driver 0.47.10, 12 Nov 2026): nothing was sent, so macctl's
    /// engine may do the step. In Chrome they used to stop Faro again and again ("resolve the refusal").
    func testARefusalBeforeAnythingWasSentLetsMacctlsEngineDoTheStep() {
        let stale: [String: Any] = ["ok": true, "result": ["isError": true, "structuredContent": [
            "refusal": ["code": "stale_element_token", "message": "element_token is stale; call get_window_state again to refresh"],
            "status": "refused",
        ], "content": [["type": "text", "text": "element_token is stale; call get_window_state again to refresh"]]]]
        let hidden: [String: Any] = ["ok": true, "result": ["isError": true, "structuredContent": [
            "code": "minimized_or_hidden_window", "effect": "refused",
            "escalation": ["reason": "window 1888 is minimized or its application is hidden", "recommended": "accessibility"],
        ]]]
        let gone: [String: Any] = ["ok": true, "result": ["isError": true, "structuredContent": ["code": "window_not_found", "effect": "refused"]]]
        XCTAssertTrue(CuaFailure.refusedBeforeDispatch(stale))
        // The window itself closed, hidden or minimized: macctl's keys would reach whichever window is in front now.
        for reply in [hidden, gone] {
            XCTAssertFalse(CuaFailure.refusedBeforeDispatch(reply))
            XCTAssertTrue(CuaFailure.refused(reply), "still a refusal before sending: said as such, with the driver's words")
        }
        XCTAssertTrue(CuaFailure.said(stale).hasPrefix("stale_element_token: element_token is stale"))
        XCTAssertTrue(CuaFailure.said(hidden).hasPrefix("minimized_or_hidden_window"))
    }

    func testAnythingElseStaysAnErrorThatIsNeverRepeatedThroughAnotherEngine() {
        for reply: [String: Any] in [
            // A batch that failed at a step: the steps before it may have run.
            ["ok": true, "result": ["isError": true, "structuredContent": ["status": "refused", "failed_step": 1]]],
            ["ok": true, "result": ["isError": true, "structuredContent": ["effect": "refused", "steps": [["ok": true], ["ok": false]]]]],
            // Refusals that keep input out of another window: macctl's engine would send keys to whatever has the
            // app's focus, so they stay errors.
            ["ok": true, "result": ["isError": true, "structuredContent": ["code": "same_pid_keyboard_ambiguity", "effect": "refused"]]],
            ["ok": true, "result": ["isError": true, "structuredContent": ["code": "off_space_or_ax_unresolved", "effect": "refused"]]],
            ["ok": true, "result": ["isError": true, "structuredContent": ["code": "target_focus_unconfirmed", "effect": "refused"]]],
            ["ok": true, "result": ["isError": true, "structuredContent": ["code": "lane_busy", "effect": "refused"]]],
            ["ok": true, "result": ["isError": true, "structuredContent": ["code": "px_frame_mismatch", "effect": "refused"]]],
            ["ok": true, "result": ["isError": true, "structuredContent": ["effect": "refused"]]],
            // An error that does not say nothing was sent.
            ["ok": true, "result": ["isError": true, "structuredContent": ["code": "internal"]]],
            ["ok": true, "result": ["isError": true]],
            // The driver did not answer the call as a tool (its own transport error), or answered it fine.
            ["ok": false, "error": ["code": -32603, "message": "internal error"]],
            ["ok": true, "result": ["structuredContent": ["effect": "confirmed"]]],
        ] { XCTAssertFalse(CuaFailure.refusedBeforeDispatch(reply)) }
    }

    func testLockAfterConfirmedInputPreservesTheEffectAndRequiresObservation() throws {
        let reply: [String: Any] = ["ok": true, "result": ["structuredContent": [
            "effect": "confirmed", "degraded_reason": "screen_locked: post-input observation unavailable",
        ]]]
        let receipt = try XCTUnwrap(CuaFailure.inputReceiptWhenLocked(reply))
        XCTAssertEqual(CuaEffect.classify(receipt), .confirmed)
        let value = try XCTUnwrap(receipt["structuredContent"] as? [String: Any])
        let error = try XCTUnwrap(value["observationError"] as? [String: Any])
        XCTAssertEqual(error["code"] as? String, "screen_locked")
    }

    func testLockAfterUncertainOrRefusedInputNeverBecomesASafeReplay() throws {
        for reply: [String: Any] in [
            ["ok": true, "result": ["structuredContent": ["effect": "unverifiable", "code": "screen_locked"]]],
            ["ok": false, "error": ["code": "screen_locked"]],
            ["ok": false, "result": ["structuredContent": ["effect": "confirmed", "code": "screen_locked"]]],
            ["result": ["isError": true, "structuredContent": ["effect": "confirmed", "code": "screen_locked"]]],
        ] {
            let receipt = try XCTUnwrap(CuaFailure.inputReceiptWhenLocked(reply))
            XCTAssertEqual(CuaEffect.classify(receipt), .unverified)
        }
        XCTAssertNil(CuaFailure.inputReceiptWhenLocked(["effect": "confirmed"]))
    }

    func testRealLockedObservationKeepsItsCauseThroughBothTransports() {
        let observed: [String: Any] = [
            "degraded": true,
            "degraded_reason": "screen_locked: window_id 25518 has no accessibility tree",
            "background_input": ["exact_window": ["status": "screen_locked", "pid": 19489]],
            "elements": [],
        ]
        XCTAssertTrue(CuaFailure.isScreenLocked(observed))
        XCTAssertTrue(CuaFailure.isScreenLocked(["ok": true, "result": ["structuredContent": observed]]))
        XCTAssertTrue(CuaFailure.isScreenLocked(["ok": false, "error": ["code": "screen_locked"]]))
        XCTAssertTrue(CuaFailure.isScreenLocked(["structuredContent": ["refusal": ["code": "screen_locked"]]]))
    }

    func testOnlyDriverStatusFieldsCanClassifyALock() {
        for value: [String: Any] in [
            ["content": [["type": "text", "text": "screen_locked"]]],
            ["elements": [["label": "screen_locked", "value": "screen_locked"]]],
            ["error": "screen_locked"],
            ["degraded_reason": "ax_window_unresolved: page says screen_locked"],
            ["degraded_reason": "screen_locked_fake"],
            ["effect": "unverifiable"],
            ["ok": false, "code": "action_failed"],
        ] {
            XCTAssertFalse(CuaFailure.isScreenLocked(value))
        }
    }
}
