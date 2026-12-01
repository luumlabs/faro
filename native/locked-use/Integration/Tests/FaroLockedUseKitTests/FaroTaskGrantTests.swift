import XCTest
@testable import FaroLockedUseKit

final class FaroTaskGrantTests: XCTestCase {
    func testGrantIsBoundToBothRuntimeIdentities() throws {
        let grant = try FaroTaskGrant(runID: "run_1", conversationID: "chat-1", now: 10)
        XCTAssertNoThrow(try grant.check(runID: "run_1", conversationID: "chat-1", now: 12))
        XCTAssertThrowsError(try grant.check(runID: "run_2", conversationID: "chat-1", now: 12))
        XCTAssertThrowsError(try grant.check(runID: "run_1", conversationID: "chat-2", now: 12))
    }

    func testExpiryCannotBeResurrectedByAnOldHeartbeat() throws {
        var grant = try FaroTaskGrant(runID: "run_1", conversationID: "chat_1", now: 10)
        XCTAssertThrowsError(try grant.renew(runID: "run_1", conversationID: "chat_1", now: 55))
        XCTAssertEqual(grant.expiresAt, 55)
    }

    func testRenewalRequiresSameRunAndMonotonicTime() throws {
        var grant = try FaroTaskGrant(runID: "r", conversationID: "c", now: 10)
        XCTAssertThrowsError(try grant.renew(runID: "other", conversationID: "c", now: 20))
        XCTAssertThrowsError(try grant.renew(runID: "r", conversationID: "c", now: 9))
        try grant.renew(runID: "r", conversationID: "c", now: 20)
        XCTAssertEqual(grant.expiresAt, 65)
        XCTAssertThrowsError(try grant.check(runID: "r", conversationID: "c", now: 19))
    }

    func testPageTextAndMalformedClockNeverFormAGrant() {
        for value in ["", "../run", "run\n", "https://site.test", String(repeating: "a", count: 161)] {
            XCTAssertThrowsError(try FaroTaskGrant(runID: value, conversationID: "c", now: 1))
        }
        for now in [Double.nan, Double.infinity, -1] {
            XCTAssertThrowsError(try FaroTaskGrant(runID: "r", conversationID: "c", now: now))
        }
    }
}
