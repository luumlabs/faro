import XCTest
@testable import MacCtlCore

/// A run's «Detener» stops that run on the Mac, never another one that acted last; her Esc stops whatever acts now.
final class CancelBookTests: XCTestCase {
    func testTheServerStopsOnlyTheRunItNames() {
        var book = CancelBook()
        // Run B acted last; run A's first act still waits in the queue when she stops A.
        book.begin("run_B")
        XCTAssertFalse(book.cancel(session: "run_A"), "B's action in progress is not the one stopped")
        XCTAssertTrue(book.isCancelled("run_A"), "A's queued act is refused when its turn comes")
        XCTAssertFalse(book.isCancelled("run_B"), "B is never told she pressed Esc")
    }

    func testStoppingTheRunThatActsNowStopsItsActionToo() {
        var book = CancelBook()
        book.begin("run_A")
        XCTAssertTrue(book.cancel(session: "run_A"))
        XCTAssertTrue(book.isCancelled("run_A"))
    }

    func testHerEscStopsWhateverActsNow() {
        var book = CancelBook()
        XCTAssertNil(book.cancelCurrent(), "nothing has acted yet")
        book.begin("run_B")
        XCTAssertEqual(book.cancelCurrent(), "run_B")
        XCTAssertTrue(book.isCancelled("run_B"))
        XCTAssertFalse(book.isCancelled(nil))
    }

    func testABoundedMemoryNeverForgetsTheStopJustMade() {
        var book = CancelBook()
        for i in 0..<500 { book.cancel(session: "old_\(i)") }
        book.cancel(session: "run_new")
        XCTAssertTrue(book.isCancelled("run_new"))
    }
}
