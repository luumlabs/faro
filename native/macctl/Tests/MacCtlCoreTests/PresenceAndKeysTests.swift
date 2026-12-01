import XCTest
@testable import MacCtlCore

/// Typing with an app in front while she may be at the Mac (Engine.inForeground, Act.typeOnPage, Guard.userIdleSeconds).
final class PresenceAndKeysTests: XCTestCase {
    func testKeysSentInFrontStopForGoodOnceAnotherAppCameToTheFront() {
        var gate = KeyGate()
        var front = true
        var sent = 0
        for i in 0..<800 {
            if i == 300 { front = false } // she clicks back into her note
            if i == 302 { front = true } // the app comes back in front: the rest still does not go
            if gate.next(toProcess: false, inFront: { front }) { sent += 1 }
        }
        XCTAssertEqual(sent, 300)
        XCTAssertTrue(gate.lost)
        XCTAssertEqual(gate.sent, 300, "the error says how many went")
    }

    func testKeysToOneProcessAlwaysGo() {
        var gate = KeyGate()
        for _ in 0..<10 { XCTAssertTrue(gate.next(toProcess: true, inFront: { false })) }
        XCTAssertFalse(gate.lost)
        XCTAssertEqual(gate.sent, 10)
    }

    func testFarosOwnKeysDoNotReadAsHerComingBack() {
        var clock = PresenceClock()
        // She has been away 60 s when a routine starts typing in front.
        XCTAssertEqual(clock.idle(combined: 60, now: 1000), 60, accuracy: 0.001)
        // Faro types a first piece of 60 characters; macOS's reading for the session is now its last key.
        clock.posted(at: 1001.8)
        XCTAssertEqual(clock.idle(combined: 0.03, now: 1001.83), 61.83, accuracy: 0.001)
    }

    func testHerInputIsSeenWhetherTheTapOrTheSessionReadingTellsIt() {
        var clock = PresenceClock()
        _ = clock.idle(combined: 60, now: 1000)
        clock.posted(at: 1001.8)
        clock.saw(hersAt: 1001.5) // the Esc watcher's tap: a key of hers, not marked as Faro's
        XCTAssertEqual(clock.idle(combined: 0.03, now: 1001.83), 0.33, accuracy: 0.001)
        // Without the tap: an event newer than Faro's last is hers.
        var plain = PresenceClock()
        _ = plain.idle(combined: 60, now: 1000)
        plain.posted(at: 1001.8)
        XCTAssertEqual(plain.idle(combined: 0.1, now: 1003), 0.1, accuracy: 0.001)
    }

    func testWithoutAnyReadingOfHersTheSessionReadingStands() {
        var clock = PresenceClock()
        clock.posted(at: 10)
        XCTAssertEqual(clock.idle(combined: 0.02, now: 10.02), 0.02, accuracy: 0.001)
    }
}
