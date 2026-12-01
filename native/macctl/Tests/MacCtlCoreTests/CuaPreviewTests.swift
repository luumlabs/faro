import XCTest
import CoreGraphics
@testable import MacCtlCore

final class CuaPreviewTests: XCTestCase {
    let bounds = CGRect(x: 10, y: 20, width: 640, height: 320)
    func response(_ mutate: (inout [String: Any], inout [String: Any]) -> Void = { _, _ in }) -> [String: Any] {
        var state: [String: Any] = ["pid": 123, "window_id": 456, "display_only": true, "screenshot_frame_valid": true,
            "screenshot_width": 640, "screenshot_height": 320,
            "window_bounds": ["x": 10.0, "y": 20.0, "width": 640.0, "height": 320.0]]
        var image: [String: Any] = ["type": "image", "mimeType": "image/png", "data": Data([137, 80, 78, 71, 13, 10, 26, 10]).base64EncodedString()]
        mutate(&state, &image)
        return ["ok": true, "result": ["structuredContent": state, "content": [image]]]
    }
    func parse(_ reply: [String: Any]) -> CuaPreview? { CuaPreview.parse(reply, pid: 123, window: 456, bounds: bounds) }

    func testAcceptsOnlyTheExactDisplayOnlyWindow() {
        let image = parse(response())
        XCTAssertEqual(image?.width, 640)
        XCTAssertEqual(image?.height, 320)
        XCTAssertNil(parse(response { state, _ in state["display_only"] = false }))
    }

    func testDoesNotSubstituteAnOwnerWindowOrDesktop() {
        for key in ["pid", "window_id"] {
            XCTAssertNil(parse(response { state, _ in state[key] = 999 }))
            XCTAssertNil(parse(response { state, _ in state.removeValue(forKey: key) }))
        }
        XCTAssertNil(parse(response { state, _ in state["window_bounds"] = ["x": 10.0, "y": 20.0, "width": 1920.0, "height": 1080.0] }))
    }

    func testRefusedOrDegradedObservationsCannotReturnPixels() {
        XCTAssertNil(parse(["ok": false, "error": "PrivateFixture"]))
        var reply = response()
        var result = reply["result"] as! [String: Any]
        result["isError"] = true; reply["result"] = result
        XCTAssertNil(parse(reply))
        XCTAssertNil(parse(response { state, _ in state["degraded"] = true }))
        XCTAssertNil(parse(response { state, _ in state["escalation"] = ["reason": "permission"] }))
        XCTAssertNil(parse(response { state, _ in state["screenshot_frame_valid"] = false }))
    }

    func testImageMustBeBoundedPngWithOneContentBlock() {
        for dimension in [0, -1, 1281] {
            XCTAssertNil(parse(response { state, _ in state["screenshot_width"] = dimension }))
        }
        XCTAssertNil(parse(response { _, image in image["mimeType"] = "image/jpeg" }))
        XCTAssertNil(parse(response { _, image in image["data"] = "not base64" }))
        XCTAssertNil(parse(response { _, image in image["data"] = Data("not a PNG".utf8).base64EncodedString() }))
        var reply = response(), result = reply["result"] as! [String: Any]
        result["content"] = (result["content"] as! [[String: Any]]) + (result["content"] as! [[String: Any]])
        reply["result"] = result
        XCTAssertNil(parse(reply))
    }

    func testMovedAndNonFiniteBoundsAreRejected() {
        XCTAssertNil(parse(response { state, _ in state["window_bounds"] = ["x": 30.0, "y": 20.0, "width": 640.0, "height": 320.0] }))
        XCTAssertNil(parse(response { state, _ in state["window_bounds"] = ["x": Double.nan, "y": 20.0, "width": 640.0, "height": 320.0] }))
    }

    func testSettingsCannotSkipProtectedPaneClassificationWhenAXIsRevoked() {
        for bundle in ["com.apple.systempreferences", "com.apple.Settings"] {
            XCTAssertFalse(LiveCapturePolicy.canCheckWindow(bundleId: bundle, locked: false, accessibility: false))
            XCTAssertFalse(LiveCapturePolicy.canCheckWindow(bundleId: bundle, locked: true, accessibility: true))
            XCTAssertFalse(LiveCapturePolicy.canCheckWindow(bundleId: bundle, locked: true, accessibility: false))
            XCTAssertTrue(LiveCapturePolicy.canCheckWindow(bundleId: bundle, locked: false, accessibility: true))
        }
        XCTAssertTrue(LiveCapturePolicy.canCheckWindow(bundleId: "org.example.Fixture", locked: true, accessibility: false))
    }
}
