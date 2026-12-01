import XCTest
@testable import MacCtlCore

/// The decisions that keep a password Faro wrote from the agent (copy, cut, select, reading), on trees made up for them.
final class PrivateScopeTests: XCTestCase {
    /// A made-up Accessibility tree: names and their parents.
    struct Tree {
        var parents: [String: String]
        func parent(_ node: String) -> String? { parents[node] }
        func covered(_ node: String, marked: Set<String>, itself: Bool = false) -> Bool {
            PrivateScope.covered(node, marked: { marked.contains($0) }, parent: parent, itself: itself)
        }
    }
    let page = Tree(parents: ["field": "form", "text": "field", "form": "group", "group": "web", "web": "window", "other": "window", "window": "app"])

    func testTheMarkedFieldAndWhatIsInsideItAreCovered() {
        XCTAssertTrue(page.covered("field", marked: ["field"]))
        // The text a field draws is an element of its own: reached without passing through the field in a hit test.
        XCTAssertTrue(page.covered("text", marked: ["field"]))
        XCTAssertFalse(page.covered("other", marked: ["field"]))
        XCTAssertFalse(page.covered("form", marked: ["field"]), "a field's parent is not private")
    }

    func testAnAncestorNamedCoversWhatIsBelow() {
        XCTAssertTrue(page.covered("text", marked: ["form"]))
        XCTAssertTrue(page.covered("field", marked: ["window"]))
    }

    func testOnlyTheNodeItselfWhenItsAncestorsWereAlreadyRead() {
        XCTAssertFalse(page.covered("text", marked: ["field"], itself: true))
        XCTAssertTrue(page.covered("field", marked: ["field"], itself: true))
    }

    func testAMarkTooFarUpDoesNotCoverAndALoopEnds() {
        var chain: [String: String] = [:]
        for i in 0..<30 { chain["n\(i)"] = "n\(i + 1)" }
        let deep = Tree(parents: chain)
        XCTAssertTrue(deep.covered("n0", marked: ["n\(PrivateScope.ancestors)"]), "the eleventh ancestor still counts")
        XCTAssertFalse(deep.covered("n0", marked: ["n\(PrivateScope.ancestors + 1)"]), "the twelfth does not")
        let loop = Tree(parents: ["a": "b", "b": "a"])
        XCTAssertFalse(loop.covered("a", marked: ["z"]))
    }

    // ── Copy and Cut ──

    struct Field { var name: String; var focused: Bool; var window: String? }
    func focused(_ secrets: [Field], focus: (inSecret: Bool, isMenu: Bool)?, acts: Set<String>?) -> Bool {
        PrivateScope.secretFocused(secrets: secrets, focus: focus, hasFocus: { $0.focused }, window: { $0.window }, target: { acts.map { windows in { windows.contains($0) } } })
    }

    func testNoSecretNoRefusal() {
        XCTAssertFalse(focused([], focus: (true, false), acts: nil))
    }

    func testTheAppsFocusInTheFieldIsEnough() {
        let field = Field(name: "clave", focused: false, window: "a")
        XCTAssertTrue(focused([field], focus: (true, false), acts: ["b"]), "even when Copy acts on another window")
    }

    func testAFocusElsewhereThatIsNotAMenuMeansCopyTakesNothingOfTheField() {
        let field = Field(name: "clave", focused: true, window: "a")
        XCTAssertFalse(focused([field], focus: (false, false), acts: ["a"]))
    }

    func testAContextMenuOverTheFieldIsRefusedBecauseTheFieldHoldsTheFocus() {
        let field = Field(name: "clave", focused: true, window: "page")
        XCTAssertTrue(focused([field], focus: (false, true), acts: ["page"]), "Copiar in a context menu opened over the field")
        XCTAssertTrue(focused([field], focus: nil, acts: ["page"]), "an app that names no focus")
    }

    func testAMenuOverAnotherWindowIsNotRefused() {
        // The field keeps its focus in a window that lost it: Copy then takes another window's text.
        let field = Field(name: "clave", focused: true, window: "page")
        XCTAssertFalse(focused([field], focus: (false, true), acts: ["editor"]))
    }

    func testAFieldWithoutTheFocusIsNotInTheWay() {
        let field = Field(name: "clave", focused: false, window: "page")
        XCTAssertFalse(focused([field], focus: nil, acts: ["page"]))
        XCTAssertFalse(focused([field], focus: (false, true), acts: nil))
    }

    func testWhenNoTargetWindowIsNamedOrTheFieldNamesNoWindowTheyAreNotToldApart() {
        let field = Field(name: "clave", focused: true, window: "page")
        XCTAssertTrue(focused([field], focus: nil, acts: nil))
        XCTAssertTrue(focused([Field(name: "clave", focused: true, window: nil)], focus: nil, acts: ["elsewhere"]))
    }

    func testTheTargetIsAskedOnlyWhenAFocusedFieldNeedsIt() {
        var asked = 0
        let idle = Field(name: "clave", focused: false, window: "page")
        _ = PrivateScope.secretFocused(secrets: [idle], focus: nil, hasFocus: { $0.focused }, window: { $0.window }, target: { asked += 1; return nil })
        XCTAssertEqual(asked, 0)
        let held = Field(name: "clave", focused: true, window: "page")
        _ = PrivateScope.secretFocused(secrets: [held], focus: nil, hasFocus: { $0.focused }, window: { $0.window }, target: { asked += 1; return nil })
        XCTAssertEqual(asked, 1)
    }
}
