import XCTest
import CoreGraphics
@testable import MacCtlCore

final class CuaEffectTests: XCTestCase {
    func testAcknowledgementIsNotEffectAndBatchRefusalStops() {
        XCTAssertEqual(CuaEffect.classify(["ok":true]), .unverified)
        for effect in ["partial","unverifiable","suspected_noop",""] { XCTAssertEqual(CuaEffect.classify(["effect":effect]), .unverified) }
        XCTAssertEqual(CuaEffect.classify(["structuredContent":["effect":"confirmed"]]), .confirmed)
        XCTAssertEqual(CuaEffect.classify(["structuredContent":["steps":[["ok":true],["ok":false]],"failed_step":1]]), .refused)
        XCTAssertEqual(CuaEffect.classify(["isError":true]), .refused)
    }

    func testMatchingNeverSubstitutesAncestorOrAmbiguousField() {
        let rect = CGRect(x:10,y:20,width:100,height:30)
        let field: [String:Any] = ["element_token":"s:1","role":"AXTextField","frame":["x":10.0,"y":20.0,"w":100.0,"h":30.0]]
        let parent: [String:Any] = ["element_token":"s:2","role":"AXButton","frame":["x":0.0,"y":0.0,"w":300.0,"h":200.0]]
        XCTAssertEqual(CuaTarget.token(elements:[field,parent], role:"AXTextField", frame:rect), "s:1")
        XCTAssertNil(CuaTarget.token(elements:[parent], role:"AXTextField", frame:rect))
        XCTAssertNil(CuaTarget.token(elements:[field,field], role:"AXTextField", frame:rect))
        XCTAssertNil(CuaTarget.token(elements:[field], role:"AXTextField", frame:rect.offsetBy(dx:10,dy:0)))
    }
}
