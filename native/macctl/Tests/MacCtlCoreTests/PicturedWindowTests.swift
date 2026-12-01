import CoreGraphics
import XCTest
@testable import MacCtlCore

/// x/y read off a window's capture are pressed only while that window is where it was pictured.
final class PicturedWindowTests: XCTestCase {
    func testAWindowWhereItWasPicturedIsPressed() {
        XCTAssertNil(PicturedWindow.stale(at: CGPoint(x: 600, y: 300), now: CGRect(x: 600, y: 300, width: 800, height: 600)))
        // Rounding of the origin in the capture (one decimal) is not a move.
        XCTAssertNil(PicturedWindow.stale(at: CGPoint(x: 600.1, y: 299.9), now: CGRect(x: 600, y: 300, width: 900, height: 600)))
    }

    func testAWindowSheMovedOrClosedIsNot() {
        XCTAssertNotNil(PicturedWindow.stale(at: CGPoint(x: 600, y: 300), now: CGRect(x: 640, y: 300, width: 800, height: 600)))
        XCTAssertNotNil(PicturedWindow.stale(at: CGPoint(x: 600, y: 300), now: nil))
    }
}
