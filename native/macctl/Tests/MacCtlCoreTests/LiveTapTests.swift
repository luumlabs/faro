import XCTest
@testable import MacCtlCore

/// Her tap in the live view presses what she touched, not whatever around it can be activated.
final class LiveTapTests: XCTestCase {
    private let primary = ["AXPress", "AXConfirm", "AXPick", "AXOpen"]
    private let text: Set<String> = ["AXTextField", "AXTextArea", "AXSecureTextField"]

    private func step(_ chain: [(role: String, actions: [String])]) -> LiveTap.Step? {
        LiveTap.step(chain: chain, primary: primary, text: text)
    }

    func testWhatSheTouchedDoesWhatItOffers() {
        XCTAssertEqual(step([("AXButton", ["AXPress"])]), .init(level: 0, action: "AXPress"))
        XCTAssertEqual(step([("AXButton", ["AXShowMenu", "AXPress"]), ("AXGroup", ["AXOpen"])]), .init(level: 0, action: "AXPress"))
        // Its own pick, confirm or open stand for the click when it has no press.
        XCTAssertEqual(step([("AXMenuItem", ["AXPick"])]), .init(level: 0, action: "AXPick"))
        XCTAssertEqual(step([("AXImage", ["AXOpen"]), ("AXGroup", ["AXPress"])]), .init(level: 0, action: "AXOpen"))
        XCTAssertEqual(step([("AXTextField", ["AXConfirm"])]), .init(level: 0, action: nil), "a field is focused, not confirmed")
    }

    func testTheLabelOfAButtonPressesTheButton() {
        XCTAssertEqual(step([("AXStaticText", []), ("AXButton", ["AXPress"])]), .init(level: 1, action: "AXPress"))
        XCTAssertEqual(step([("AXImage", ["AXShowMenu"]), ("AXCell", []), ("AXButton", ["AXPress"])]), .init(level: 2, action: "AXPress"))
        XCTAssertEqual(step([("AXStaticText", []), ("AXTextField", ["AXConfirm"])]), .init(level: 1, action: nil))
    }

    func testATapNeverOpensOrConfirmsWhatContainsTheThingUnderHerFinger() {
        // A file's icon inside something that opens it: the file is not opened by a tap on its icon.
        XCTAssertNil(step([("AXImage", []), ("AXGroup", ["AXOpen"])]))
        XCTAssertNil(step([("AXStaticText", []), ("AXCell", ["AXConfirm"]), ("AXRow", ["AXPick"])]))
        // The container that can be opened is skipped, the pressable one within reach is pressed.
        XCTAssertEqual(step([("AXStaticText", []), ("AXGroup", ["AXOpen"]), ("AXButton", ["AXPress"])]), .init(level: 2, action: "AXPress"))
    }

    func testACardThreeLevelsUpIsNotPressed() {
        let deep: [(role: String, actions: [String])] = [("AXStaticText", []), ("AXGroup", []), ("AXGroup", []), ("AXGroup", ["AXPress"])]
        XCTAssertNil(step(deep))
        XCTAssertEqual(step(Array(deep.dropFirst())), .init(level: 2, action: "AXPress"), "two levels up is the reach")
    }

    func testSomethingThatActsItselfIsNeverPassedOverForItsContainer() {
        // She touched a control whose own action is its press: the card around it is not hers to press with this tap.
        XCTAssertEqual(step([("AXCheckBox", ["AXPress"]), ("AXGroup", ["AXPress"])]), .init(level: 0, action: "AXPress"))
        XCTAssertNil(step([]))
        XCTAssertNil(step([("AXGroup", []), ("AXGroup", ["AXShowMenu"]), ("AXScrollArea", [])]))
    }
}
