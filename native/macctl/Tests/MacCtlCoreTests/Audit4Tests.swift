import Foundation
import XCTest
@testable import MacCtlCore

final class Audit4Tests: XCTestCase {
    func testWorkDoesNotBecomeIdleDuringLaunchOrBetweenSteps() {
        var work = ActiveWork()
        XCTAssertTrue(work.isIdle)
        work.begin()
        XCTAssertFalse(work.isIdle)
        work.begin()
        work.finish()
        XCTAssertFalse(work.isIdle)
        work.finish()
        XCTAssertTrue(work.isIdle)
    }

    func testKeyboardMapChangesWithTheSourceWithoutRestarting() {
        var cache = InputLayoutCache<[String: Int]>()
        var builds = 0
        XCTAssertEqual(cache.value(for: "us") { builds += 1; return ["q": 12] }["q"], 12)
        XCTAssertEqual(cache.value(for: "us") { XCTFail("same layout"); return [:] }["q"], 12)
        XCTAssertEqual(cache.value(for: "fr") { builds += 1; return ["q": 0] }["q"], 0)
        XCTAssertEqual(builds, 2)
    }

    func testPageTypingReportsDroppedAndUnobservableInputWithoutRetrying() {
        XCTAssertTrue(AgentText.typingNote(before: "draft", after: "draft", background: true).contains("did not change"))
        XCTAssertTrue(AgentText.typingNote(before: "draft", after: "draft", background: true).contains("verify where"))
        XCTAssertTrue(AgentText.typingNote(before: nil, after: nil, background: true).contains("could not be verified"))
        XCTAssertEqual(AgentText.typingNote(before: "draft", after: "draft!", background: true), "typed key by key")
    }

    func testFloatingWindowsCannotReceiveAnotherAppsPointerStep() {
        XCTAssertTrue(PointOwner.matches(owner: 10, target: 10))
        XCTAssertFalse(PointOwner.matches(owner: 11, target: 10))
        XCTAssertFalse(PointOwner.matches(owner: nil, target: 10))
    }

    func testBrowserFamiliesExposeTheirPageWithoutGainingSecretTrust() {
        for id in ["app.zen-browser.zen", "app.zen-browser.zen-twilight", "com.kagi.kagimacOS", "com.kagi.kagimacOS.RC", "ai.perplexity.comet", "com.operasoftware.OperaGX", "org.torproject.torbrowser", "io.gitlab.librewolf-community"] {
            XCTAssertTrue(WebPage.isBrowser(id), id)
            XCTAssertNil(WebPage.requirement(for: id), id)
        }
    }

    func testGroupedNumbersAndDecimalCommasUseTheControlsRange() {
        XCTAssertEqual(NumericValue.parse("1,000", min: 0, max: 10000), 1000)
        XCTAssertEqual(NumericValue.parse("1,500", min: 0, max: 2), 1.5)
        XCTAssertEqual(NumericValue.parse("1,234,567", min: nil, max: nil), 1234567)
        XCTAssertEqual(NumericValue.parse("1.234,5", min: nil, max: nil), 1234.5)
        XCTAssertEqual(NumericValue.parse("0,125", min: nil, max: nil), 0.125)
        XCTAssertEqual(NumericValue.parse("1,000%", min: 0, max: 100), 1)
        XCTAssertNil(NumericValue.parse("1,23,456", min: nil, max: nil))
    }

    func testMarkPruningSharesLivenessAndKeepsSilentElements() {
        struct Mark { let pid: Int; let reach: String }
        let marks = (0..<100).map { Mark(pid: 1, reach: $0 == 0 ? "gone" : "silent") } + [Mark(pid: 2, reach: "there")]
        var reads = [Int: Int]()
        let kept = PrivateScope.live(marks, process: { $0.pid }, alive: { pid in reads[pid, default: 0] += 1; return pid == 1 }, gone: { $0.reach == "gone" })
        XCTAssertEqual(kept.count, 99)
        XCTAssertEqual(reads, [1: 1, 2: 1])
    }

    func testTextAffixesPreserveUTF16AndUnicodeEquivalence() {
        XCTAssertEqual(TextFind.range(of: "X", in: "e\u{301}X👋", prefix: "é", suffix: "👋")?.location, 2)
        XCTAssertNil(TextFind.range(of: "X", in: "aXb", prefix: "aa"))
        XCTAssertNil(TextFind.range(of: "X", in: "aXb", suffix: "bb"))
        XCTAssertEqual(TextFind.range(of: "aa", in: "aaa!", suffix: "!")?.location, 1)
    }

    func testManyMismatchedAffixesDoNotCopyTheWholeDocumentPerMatch() {
        let text = String(repeating: "x", count: 750000) + "!x?"
        let start = Date()
        XCTAssertEqual(TextFind.range(of: "x", in: text, prefix: "!", suffix: "?")?.location, 750001)
        XCTAssertLessThan(Date().timeIntervalSince(start), 5, "linear anchored comparisons; quadratic prefix/suffix copies take many seconds")
    }
}
