import XCTest
import CoreGraphics
@testable import MacCtlCore

/// A click by point goes to the driver as a pixel of its own capture of exactly that window.
final class CuaCaptureTests: XCTestCase {
    private let bounds = CGRect(x: 830, y: 674, width: 230, height: 408)

    private func reply(_ change: (inout [String: Any]) -> Void = { _ in }) -> [String: Any] {
        var state: [String: Any] = [
            "capture_id": "capture_ab12", "pid": 4242, "window_id": 991, "screenshot_frame_valid": true,
            "screenshot_width": 460, "screenshot_height": 816, "screenshot_scale": 2.0,
            "window_bounds": ["x": 830.0, "y": 674.0, "width": 230.0, "height": 408.0],
        ]
        change(&state)
        return ["content": [["type": "image", "mimeType": "image/png", "data": "iVBOR"]], "structuredContent": state]
    }

    func testAPointOfTheScreenBecomesAPixelOfTheCapture() throws {
        let capture = try XCTUnwrap(CuaCapture.parse(reply(), pid: 4242, window: 991, bounds: bounds))
        XCTAssertEqual(capture.id, "capture_ab12")
        // A capture at two pixels per point.
        XCTAssertEqual(capture.pixel(for: CGPoint(x: 830, y: 674)), CGPoint(x: 0, y: 0))
        XCTAssertEqual(capture.pixel(for: CGPoint(x: 945, y: 878)), CGPoint(x: 230, y: 408))
        // Outside the window there is no pixel to give: the click is not the driver's to deliver.
        for outside in [CGPoint(x: 829, y: 700), CGPoint(x: 1061, y: 700), CGPoint(x: 900, y: 673), CGPoint(x: 900, y: 1083)] {
            XCTAssertNil(capture.pixel(for: outside))
        }
        // A capture scaled down (a large window, capped): the same mapping, by the image's own size.
        let small = try XCTUnwrap(CuaCapture.parse(reply { $0["screenshot_width"] = 115; $0["screenshot_height"] = 204 }, pid: 4242, window: 991, bounds: bounds))
        XCTAssertEqual(small.pixel(for: CGPoint(x: 945, y: 878)), CGPoint(x: 57.5, y: 102))
    }

    func testOnlyAWholeCurrentCaptureOfThatExactWindow() {
        XCTAssertNotNil(CuaCapture.parse(reply(), pid: 4242, window: 991, bounds: bounds))
        // Another process or window; a window that is not where macctl sees it.
        XCTAssertNil(CuaCapture.parse(reply(), pid: 4243, window: 991, bounds: bounds))
        XCTAssertNil(CuaCapture.parse(reply(), pid: 4242, window: 992, bounds: bounds))
        XCTAssertNil(CuaCapture.parse(reply(), pid: 4242, window: 991, bounds: bounds.offsetBy(dx: 40, dy: 0)))
        XCTAssertNil(CuaCapture.parse(reply(), pid: 4242, window: 991, bounds: .zero))
        // No capture to bind the click to, an image the driver could not verify, a degraded or refused read.
        let broken: [(inout [String: Any]) -> Void] = [
            { $0["capture_id"] = nil }, { $0["capture_id"] = "" }, { $0["screenshot_frame_valid"] = false },
            { $0["degraded"] = true }, { $0["escalation"] = ["target": "desktop"] },
            { $0["screenshot_width"] = 0 }, { $0["screenshot_height"] = nil }, { $0["window_bounds"] = nil },
            { $0["window_bounds"] = ["x": Double.nan, "y": 674.0, "width": 230.0, "height": 408.0] },
        ]
        for change in broken { XCTAssertNil(CuaCapture.parse(reply(change), pid: 4242, window: 991, bounds: bounds)) }
        var refused = reply()
        refused["isError"] = true
        XCTAssertNil(CuaCapture.parse(refused, pid: 4242, window: 991, bounds: bounds))
        XCTAssertNil(CuaCapture.parse(["content": []], pid: 4242, window: 991, bounds: bounds))
    }
}
