import XCTest
@testable import MacCtlCore

final class CaptureSizeTests: XCTestCase {
    /// No provider resizes the image: long edge ≤ 1280, short edge ≤ 768, ≤ 1.15 MP.
    private func assertModelSafe(_ s: (width: Int, height: Int), file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertLessThanOrEqual(max(s.width, s.height), CaptureSize.maxLongEdge, file: file, line: line)
        XCTAssertLessThanOrEqual(min(s.width, s.height), CaptureSize.maxShortEdge, file: file, line: line)
        XCTAssertLessThanOrEqual(s.width * s.height, CaptureSize.maxPixels, file: file, line: line)
    }

    func testRetinaScreenFitsEveryModel() {
        // A 1512×982 pt MacBook screen at 2x was 1440×935 before: 1.35 MP, resized by the provider, clicks ~8 % off.
        let s = CaptureSize.fit(width: 1512, height: 982, pixelScale: 2, maxWidth: 1440)
        assertModelSafe(s)
        XCTAssertEqual(Double(s.width) / Double(s.height), 1512.0 / 982.0, accuracy: 0.01, "aspect ratio kept")
    }

    func testTallWindowIsLimitedByItsLongEdge() {
        let s = CaptureSize.fit(width: 600, height: 1400, pixelScale: 2, maxWidth: 1440)
        assertModelSafe(s)
        XCTAssertEqual(s.height, 1280)
    }

    func testSmallWindowIsNotEnlarged() {
        let s = CaptureSize.fit(width: 400, height: 300, pixelScale: 1, maxWidth: 1440)
        XCTAssertEqual(s.width, 400)
        XCTAssertEqual(s.height, 300)
    }

    func testMaxWidthStillCapsAndZeroMeansFullResolution() {
        XCTAssertLessThanOrEqual(CaptureSize.fit(width: 1000, height: 500, pixelScale: 1, maxWidth: 800).width, 800)
        let full = CaptureSize.fit(width: 1512, height: 982, pixelScale: 2, maxWidth: 0)
        XCTAssertEqual(full.width, 3024)
        XCTAssertEqual(full.height, 1964)
    }
}

final class ResponsibleAppTests: XCTestCase {
    func testBundleOfAnAppExecutable() {
        XCTAssertEqual(ResponsibleApp.bundlePath(forExecutable: "/Applications/Faro.app/Contents/MacOS/Faro"), "/Applications/Faro.app")
        XCTAssertEqual(ResponsibleApp.bundlePath(forExecutable: "/Users/a/dev/Electron.app/Contents/MacOS/Electron"), "/Users/a/dev/Electron.app")
        XCTAssertNil(ResponsibleApp.bundlePath(forExecutable: "/usr/local/bin/macctl"))
        XCTAssertNil(ResponsibleApp.bundlePath(forExecutable: "/Applications/Faro.app/Contents/Resources/bin/macctl"))
    }

    func testHintNamesTheAppWhoseRowDecides() {
        let faro = ResponsibleApp(pid: 1, path: "/Applications/Faro.app", name: "Faro", bundleId: "com.faro.desktop", teamId: "ABCDE12345", adhoc: false)
        let h = faro.hint(for: .accessibility)
        XCTAssertTrue(h.contains("Faro (com.faro.desktop)"), h)
        XCTAssertTrue(h.contains("not macctl itself"), h)
        XCTAssertTrue(h.contains("remove it with −"), h)
        XCTAssertFalse(h.contains("ad hoc"), h)
        XCTAssertTrue(faro.hint(for: .screenRecording).contains("Screen & System Audio Recording"))
        var adhoc = faro
        adhoc.adhoc = true
        XCTAssertTrue(adhoc.hint(for: .accessibility).contains("ad hoc"))
        XCTAssertEqual(faro.json["bundleId"]?.stringValue, "com.faro.desktop")
        let alone = ResponsibleApp(pid: 2, path: "/x/macctl", name: "macctl", bundleId: nil, teamId: nil, adhoc: true, isSelf: true)
        XCTAssertTrue(alone.hint(for: .accessibility).contains("macctl itself (it was started on its own"))
        XCTAssertFalse(alone.hint(for: .accessibility).contains("not macctl itself"))
    }
}

final class StepKindTests: XCTestCase {
    func testWhatPresses() {
        XCTAssertTrue(StepKind.presses(action: "click", text: nil, key: nil))
        XCTAssertTrue(StepKind.presses(action: "menu", text: nil, key: nil))
        XCTAssertTrue(StepKind.presses(action: "key", text: nil, key: "Return"))
        XCTAssertTrue(StepKind.presses(action: "key", text: nil, key: "cmd+s"))
        XCTAssertFalse(StepKind.presses(action: "key", text: nil, key: "Tab"))
        XCTAssertFalse(StepKind.presses(action: "key", text: nil, key: "Page_Down"))
        XCTAssertFalse(StepKind.presses(action: "type", text: "hola", key: nil))
        XCTAssertTrue(StepKind.presses(action: "type", text: "hola\n", key: nil))
        XCTAssertFalse(StepKind.presses(action: "scroll", text: nil, key: nil))
        XCTAssertFalse(StepKind.presses(action: "set_value", text: "x", key: nil))
    }
}
