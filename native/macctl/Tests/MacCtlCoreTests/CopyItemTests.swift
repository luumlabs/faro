import XCTest
@testable import MacCtlCore

final class CopyItemTests: XCTestCase {
    let bar = ["Copiar", "Cortar"]

    func testKnownByItsShortcut() {
        XCTAssertTrue(CopyItem.takesText(char: "C", modifiers: 0, title: "Copy", copyTitles: []))
        XCTAssertTrue(CopyItem.takesText(char: "x", modifiers: nil, title: nil, copyTitles: []))
        // Another modifier is another command (Copy Style is option+cmd+C), and no-command (8) is no shortcut.
        XCTAssertFalse(CopyItem.takesText(char: "C", modifiers: 2, title: "Copiar estilo", copyTitles: bar))
        XCTAssertFalse(CopyItem.takesText(char: "C", modifiers: 8, title: "C", copyTitles: bar))
        XCTAssertFalse(CopyItem.takesText(char: "V", modifiers: 0, title: "Pegar", copyTitles: bar))
    }

    func testAContextMenuItemIsKnownByTheMenuBarsTitle() {
        // Context menus show no shortcut: the item is the one titled as the menu bar's cmd+C or cmd+X.
        XCTAssertTrue(CopyItem.takesText(char: nil, modifiers: nil, title: "Copiar", copyTitles: bar))
        XCTAssertTrue(CopyItem.takesText(char: "", modifiers: nil, title: "  cortar… ", copyTitles: bar))
        XCTAssertFalse(CopyItem.takesText(char: nil, modifiers: nil, title: "Copiar enlace", copyTitles: bar))
        XCTAssertFalse(CopyItem.takesText(char: nil, modifiers: nil, title: "Copiar", copyTitles: []))
        XCTAssertFalse(CopyItem.takesText(char: nil, modifiers: nil, title: "", copyTitles: [""]))
    }

    func testAMenuPathMatchesAsTheMenuWalkerDoes() {
        XCTAssertTrue(CopyItem.isCopyTitle("COPIAR", bar))
        XCTAssertTrue(CopyItem.isCopyTitle("Cópiar...", bar))
        XCTAssertFalse(CopyItem.isCopyTitle("Pegar", bar))
    }

    func testAContextMenuOpensOverTheWindowItWasShownIn() {
        let window = CGRect(x: 100, y: 100, width: 400, height: 300)
        XCTAssertTrue(CopyItem.opensOver(window, menu: CGRect(x: 200, y: 200, width: 180, height: 400)))
        // Flipped up and left to fit the screen: its bottom-right corner is the point.
        XCTAssertTrue(CopyItem.opensOver(window, menu: CGRect(x: -60, y: -130, width: 180, height: 250)))
        XCTAssertFalse(CopyItem.opensOver(window, menu: CGRect(x: 600, y: 120, width: 180, height: 250)))
    }
}
