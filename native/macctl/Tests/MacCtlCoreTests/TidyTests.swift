import XCTest
import Foundation
@testable import MacCtlCore

/// `quit --tidy`: Faro puts away the process it started and no other, and never one she is using or has used.
final class TidyTests: XCTestCase {
    private let opened = Tidy.Process(pid: 500, launched: 1_762_900_000.4)

    func testOnlyTheVeryProcessFaroStartedIsPutAway() {
        XCTAssertNil(Tidy.kept(running: opened, opened: opened, frontmost: false, hers: false))
        // The launch date comes back through JSON: the same second is the same process.
        XCTAssertNil(Tidy.kept(running: Tidy.Process(pid: 500, launched: 1_762_900_000.9), opened: opened, frontmost: false, hers: false))
        // She quit it and opened it again: another pid, or the same pid used again later.
        XCTAssertEqual(Tidy.kept(running: Tidy.Process(pid: 731, launched: 1_762_900_300), opened: opened, frontmost: false, hers: false), "another process")
        XCTAssertEqual(Tidy.kept(running: Tidy.Process(pid: 500, launched: 1_762_900_300), opened: opened, frontmost: false, hers: false), "another process")
        // A process whose launch cannot be told is not known to be Faro's.
        XCTAssertEqual(Tidy.kept(running: Tidy.Process(pid: 500, launched: nil), opened: opened, frontmost: false, hers: false), "another process")
    }

    func testNeverTheAppInFrontNorOneSheBroughtForwardHerself() {
        XCTAssertEqual(Tidy.kept(running: opened, opened: opened, frontmost: true, hers: false), "in front")
        XCTAssertEqual(Tidy.kept(running: opened, opened: opened, frontmost: false, hers: true), "she used it")
        // Without what Faro noted (the command by hand), the app in front is still never quit.
        XCTAssertEqual(Tidy.kept(running: opened, opened: nil, frontmost: true, hers: false), "in front")
        XCTAssertNil(Tidy.kept(running: opened, opened: nil, frontmost: false, hers: false))
    }

    func testAnActivationIsHersUnlessTheHelperAskedForItOrItCameWithTheLaunch() {
        let launch = Date(timeIntervalSince1970: 1_762_900_000.4)
        var seen = Activations()
        // The app comes forward as it starts: that is its launch, not her.
        XCTAssertFalse(seen.activated(opened, at: launch.addingTimeInterval(1)))
        XCTAssertFalse(seen.byHer(opened))
        // The helper brings it in front for a step (and gives the front back): its own doing.
        seen.helperAsks(500, at: launch.addingTimeInterval(60))
        XCTAssertFalse(seen.activated(opened, at: launch.addingTimeInterval(60.3)))
        XCTAssertFalse(seen.byHer(opened))
        // Later she clicks on it: hers from then on, whatever is in front afterwards, and it is told (true).
        XCTAssertTrue(seen.activated(opened, at: launch.addingTimeInterval(120)))
        XCTAssertTrue(seen.byHer(opened))
        // Only that process: the same pid launched again another day is another app.
        XCTAssertFalse(seen.byHer(Tidy.Process(pid: 500, launched: 1_762_990_000)))
        XCTAssertFalse(seen.byHer(Tidy.Process(pid: 501, launched: 1_762_900_000.4)))
    }
}
