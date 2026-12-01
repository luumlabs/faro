import XCTest
@testable import MacCtlCore

/// Stopping one run of the Mac (the server's cancel) and Esc (no session named).
final class FlagsTests: XCTestCase {
    func testNamedCancelStopsOnlyThatRunAndLeavesTheOneThatActedLast() {
        let f = Flags()
        f.begin("B") // another run acted last; its overlay is up
        let c = f.cancel(session: "A") // A's act is still waiting in the queue
        XCTAssertEqual(c, Flags.Cancelled(session: "A", wasCurrent: false))
        XCTAssertTrue(f.isCancelled("A"), "A's queued act is refused when it comes up")
        XCTAssertFalse(f.isCancelled("B"))
        XCTAssertFalse(f.abortRequested, "B's typing goes on")
        XCTAssertTrue(f.active)
    }

    func testNamedCancelOfTheActingRunStopsItNow() {
        let f = Flags()
        f.begin("A")
        XCTAssertEqual(f.cancel(session: "A"), Flags.Cancelled(session: "A", wasCurrent: true))
        XCTAssertTrue(f.abortRequested)
        XCTAssertFalse(f.active)
        XCTAssertTrue(f.isCancelled("A"))
    }

    func testEscStopsWhateverActedLast() {
        let f = Flags()
        f.begin("B")
        XCTAssertEqual(f.cancel(), Flags.Cancelled(session: "B", wasCurrent: true))
        XCTAssertTrue(f.abortRequested)
        XCTAssertTrue(f.isCancelled("B"))
        let none = Flags()
        XCTAssertEqual(none.cancel(), Flags.Cancelled(session: nil, wasCurrent: true))
        XCTAssertTrue(none.abortRequested)
    }

    func testTheRefusedListIsBoundedAndKeepsTheLatest() {
        let f = Flags()
        for i in 0..<600 { f.cancel(session: "s\(i)") }
        XCTAssertTrue(f.isCancelled("s599"))
    }
}
