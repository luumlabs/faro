import XCTest
@testable import MacCtlCore

final class AgentTextTests: XCTestCase {
    func testEveryLineBreakEndsALine() {
        XCTAssertEqual(AgentText.lines("a\nb\r\nc\rd\u{2028}e\u{2029}f\u{85}g"), ["a", "b", "c", "d", "e", "f", "g"])
        XCTAssertEqual(AgentText.lines("una sola"), ["una sola"])
        XCTAssertEqual(AgentText.lines(""), [""])
        XCTAssertEqual(AgentText.lines("fin\n"), ["fin", ""])
        // A line never carries a Return key: the caller types the break.
        for line in AgentText.lines("x\u{2028}y\u{2029}z\u{85}w\r\nv") {
            XCTAssertFalse(TypeChunker.segments(line).contains(.key(TypeChunker.returnKey)), line.debugDescription)
        }
    }

    func testATabStaysTheTabKey() {
        // «Ana\t30\tMadrid» fills three cells or fields, as typed anywhere else.
        XCTAssertEqual(AgentText.lines("Ana\t30\tMadrid"), ["Ana\t30\tMadrid"])
        XCTAssertEqual(TypeChunker.segments(AgentText.lines("Ana\t30")[0]).filter { $0 == .key(TypeChunker.tabKey) }.count, 1)
    }
}
