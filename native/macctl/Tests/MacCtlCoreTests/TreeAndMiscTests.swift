import XCTest
@testable import MacCtlCore

final class TreeTests: XCTestCase {
    func button(_ ref: String, _ title: String) -> TreeNode {
        TreeNode(ref: ref, role: "AXButton", title: title, enabled: true, actions: ["AXPress"])
    }

    func testCollapsesSingleChildStructuralNodes() {
        let tree = TreeNode(ref: "w0", role: "AXWindow", title: "Doc", children: [
            TreeNode(ref: "w0/0", role: "AXGroup", children: [
                TreeNode(ref: "w0/0/0", role: "AXGroup", actions: ["AXShowMenu", "AXScrollToVisible"], children: [
                    button("w0/0/0/0", "Guardar"),
                ]),
            ]),
        ])
        let pruned = TreePruner.prune(tree)
        XCTAssertEqual(pruned.children.count, 1)
        XCTAssertEqual(pruned.children[0].ref, "w0/0/0/0")  // full raw path kept
        XCTAssertEqual(pruned.children[0].title, "Guardar")
    }

    func testKeepsGroupsWithTextOrMultipleChildren() {
        let tree = TreeNode(ref: "w0", role: "AXWindow", children: [
            TreeNode(ref: "w0/0", role: "AXGroup", label: "Toolbar", children: [button("w0/0/0", "A")]),
            TreeNode(ref: "w0/1", role: "AXGroup", children: [button("w0/1/0", "B"), button("w0/1/1", "C")]),
        ])
        let pruned = TreePruner.prune(tree)
        XCTAssertEqual(pruned.children.map(\.ref), ["w0/0", "w0/1"])
        XCTAssertEqual(pruned.children[1].children.count, 2)
    }

    func testDropsEmptyLeavesButKeepsInteractiveAndUnexpanded() {
        let tree = TreeNode(ref: "w0", role: "AXWindow", children: [
            TreeNode(ref: "w0/0", role: "AXGroup"),
            TreeNode(ref: "w0/1", role: "AXImage"),
            TreeNode(ref: "w0/2", role: "AXStaticText", value: ""),
            TreeNode(ref: "w0/3", role: "AXTextField"),  // empty field is still a target
            TreeNode(ref: "w0/4", role: "AXGroup", more: 7),  // depth-limited: keep
            TreeNode(ref: "w0/5", role: "AXStaticText", value: "Hola"),
        ])
        let pruned = TreePruner.prune(tree)
        XCTAssertEqual(pruned.children.map(\.ref), ["w0/3", "w0/4", "w0/5"])
    }

    func testMenuSeparatorsDroppedAndMenuNoiseHidden() {
        let menu = TreeNode(ref: "m/3/0", role: "AXMenu", actions: ["AXCancel"], children: [
            TreeNode(ref: "m/3/0/0", role: "AXMenuItem", enabled: false, actions: ["AXCancel", "AXPress", "AXPick"]),
            TreeNode(ref: "m/3/0/1", role: "AXMenuItem", title: "Basic", value: "✓", enabled: true, actions: ["AXCancel", "AXPress", "AXPick"]),
            TreeNode(ref: "m/3/0/2", role: "AXMenuItem", title: "Full Screen", enabled: false, actions: ["AXPress"]),
        ])
        let pruned = TreePruner.prune(menu)
        XCTAssertEqual(pruned.children.map(\.ref), ["m/3/0/1", "m/3/0/2"])
        XCTAssertEqual(TreeText.line(pruned.children[0], frames: false), "[m/3/0/1] AXMenuItem \"Basic\" value=\"✓\" (AXPress)")
        XCTAssertEqual(TreeText.line(pruned.children[1], frames: false), "[m/3/0/2] AXMenuItem \"Full Screen\" (AXPress) disabled")
    }

    func testRootNeverPruned() {
        let root = TreeNode(ref: "w0", role: "AXGroup")
        XCTAssertEqual(TreePruner.prune(root).ref, "w0")
    }

    func testLimitIsBreadthFirst() {
        let tree = TreeNode(ref: "w0", role: "AXWindow", children: [
            TreeNode(ref: "w0/0", role: "AXGroup", label: "L", children: [button("w0/0/0", "deep1"), button("w0/0/1", "deep2")]),
            button("w0/1", "top1"),
            button("w0/2", "top2"),
        ])
        XCTAssertEqual(tree.count, 6)
        let (limited, dropped) = TreePruner.limit([tree], max: 4)
        XCTAssertEqual(dropped, 2)
        XCTAssertEqual(limited[0].children.map(\.ref), ["w0/0", "w0/1", "w0/2"])
        XCTAssertEqual(limited[0].children[0].children.count, 0)
        XCTAssertEqual(limited[0].children[0].more, 2)
        let (same, none) = TreePruner.limit([tree], max: 100)
        XCTAssertEqual(none, 0)
        XCTAssertEqual(same, [tree])
    }

    func testTextLine() {
        XCTAssertEqual(TreeText.line(button("w0/3/1", "Guardar"), frames: false), "[w0/3/1] AXButton \"Guardar\" (AXPress)")
        let field = TreeNode(ref: "w0/2", role: "AXTextField", label: "Nombre", value: "Ana \"A\"\nB",
                             placeholder: "Escribe", enabled: false, focused: true,
                             frame: Frame(x: 10, y: 20.25, w: 100, h: 22), actions: ["AXConfirm", "AXScrollToVisible"])
        XCTAssertEqual(TreeText.line(field, frames: true),
                       "[w0/2] AXTextField \"Nombre\" value=\"Ana \\\"A\\\"\\nB\" placeholder=\"Escribe\" (AXConfirm) disabled focused @10,20.3 100x22")
        let close = TreeNode(ref: "w0/5", role: "AXButton", subrole: "AXCloseButton", actions: ["AXPress"], more: 0)
        XCTAssertEqual(TreeText.line(close, frames: false), "[w0/5] AXButton:AXCloseButton (AXPress)")
        let text = TreeNode(ref: "w0/6", role: "AXStaticText", value: "Total: 5")
        XCTAssertEqual(TreeText.line(text, frames: false), "[w0/6] AXStaticText \"Total: 5\"")
        let grp = TreeNode(ref: "w0/7", role: "AXGroup", title: "T", label: "D", more: 3)
        XCTAssertEqual(TreeText.line(grp, frames: false), "[w0/7] AXGroup \"T\" desc=\"D\" (+3 more)")
    }

    func testRenderIndents() {
        let tree = TreeNode(ref: "w0", role: "AXWindow", title: "Calc", children: [button("w0/0", "7")])
        var lines: [String] = []
        TreeText.render(tree, frames: false, into: &lines)
        XCTAssertEqual(lines, ["[w0] AXWindow \"Calc\"", "  [w0/0] AXButton \"7\" (AXPress)"])
    }

    func testNodeJSONOmitsAbsentFields() {
        let n = TreeNode(ref: "w0/1", role: "AXButton", title: "OK", enabled: true, focused: false,
                         frame: Frame(x: 1, y: 2, w: 3.04, h: 4), actions: ["AXPress"])
        XCTAssertEqual(n.json.serialized(),
                       #"{"ref":"w0/1","role":"AXButton","title":"OK","enabled":true,"focused":false,"frame":{"x":1,"y":2,"w":3,"h":4},"actions":["AXPress"]}"#)
    }
}

final class JSONTests: XCTestCase {
    func testEscapingAndOrder() {
        let j: JSON = ["b": 1, "a": "x\"y\\z\n\u{01}é😀", "n": nil, "t": true, "arr": [1.5, 2.0]]
        XCTAssertEqual(j.serialized(), #"{"b":1,"a":"x\"y\\z\n\u0001é😀","n":null,"t":true,"arr":[1.5,2]}"#)
    }

    func testRoundTripsThroughFoundation() throws {
        let j: JSON = ["s": "tab\there \u{2028} ok", "d": 0.1, "neg": -3]
        let data = j.serialized().data(using: .utf8)!
        let obj = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        XCTAssertEqual(obj["s"] as? String, "tab\there \u{2028} ok")
        XCTAssertEqual(obj["d"] as? Double, 0.1)
        XCTAssertEqual(obj["neg"] as? Int, -3)
    }

    func testNonFiniteBecomesNull() {
        XCTAssertEqual(JSON.double(.infinity).serialized(), "null")
        XCTAssertEqual(JSON.double(.nan).serialized(), "null")
    }

    func testErrorShape() {
        XCTAssertEqual(MacCtlError("denied", "no").json.serialized(), #"{"error":"no","code":"denied"}"#)
    }
}

final class SafetyAndMatchingTests: XCTestCase {
    func testDenyList() {
        let d = DenyList(env: " com.apple.Terminal, com.faro.* ,,com.apple.keychainaccess ")
        XCTAssertTrue(d.isDenied("com.apple.Terminal"))
        XCTAssertTrue(d.isDenied("COM.APPLE.TERMINAL"))
        XCTAssertTrue(d.isDenied("com.faro.desktop"))
        XCTAssertTrue(d.isDenied("com.apple.keychainaccess"))
        XCTAssertFalse(d.isDenied("com.apple.calculator"))
        XCTAssertFalse(d.isDenied(nil))
        XCTAssertFalse(DenyList(env: nil).isDenied("com.apple.Terminal"))
    }

    let apps = [
        AppRecord(name: "Calculator", bundleId: "com.apple.calculator", pid: 100),
        AppRecord(name: "Visual Studio Code", bundleId: "com.microsoft.VSCode", pid: 200),
        AppRecord(name: "Calculadora Helper", bundleId: "x.helper", pid: 300, regular: false),
        AppRecord(name: "Música", bundleId: "com.apple.Music", pid: 400),
        AppRecord(name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 500),
    ]

    func testAppMatcher() {
        XCTAssertEqual(AppMatcher.match("calculator", in: apps)?.pid, 100)
        XCTAssertEqual(AppMatcher.match("com.apple.Calculator", in: apps)?.pid, 100)
        XCTAssertEqual(AppMatcher.match("Calculator.app", in: apps)?.pid, 100)
        XCTAssertEqual(AppMatcher.match("/System/Applications/Calculator.app", in: apps)?.pid, 100)
        XCTAssertEqual(AppMatcher.match("200", in: apps)?.pid, 200)
        XCTAssertEqual(AppMatcher.match("Musica", in: apps)?.pid, 400)
        XCTAssertEqual(AppMatcher.match("visual studio", in: apps)?.pid, 200)  // unique prefix
        XCTAssertNil(AppMatcher.match("visual studio", in: apps, allowPrefix: false))
        XCTAssertNil(AppMatcher.match("te", in: apps))  // too short for prefix
        XCTAssertNil(AppMatcher.match("Safari", in: apps))
        XCTAssertNil(AppMatcher.match("  ", in: apps))
    }
}

final class ActionNameTests: XCTestCase {
    let raw = ["AXPress", "AXShowMenu", "Name:Copy\nTarget:0x0\nSelector:(null)", "Name:Move previous\nTarget:0x0\nSelector:(null)"]

    func testDisplay() {
        XCTAssertEqual(raw.map(AXActionName.display), ["AXPress", "AXShowMenu", "Copy", "Move previous"])
        XCTAssertEqual(AXActionName.display("Name:"), "Name:")
    }

    func testResolve() {
        XCTAssertEqual(AXActionName.resolve("AXPress", available: raw), "AXPress")
        XCTAssertEqual(AXActionName.resolve("axshowmenu", available: raw), "AXShowMenu")
        XCTAssertEqual(AXActionName.resolve("copy", available: raw), raw[2])
        XCTAssertEqual(AXActionName.resolve("Move previous", available: raw), raw[3])
        XCTAssertNil(AXActionName.resolve("AXConfirm", available: raw))
    }
}
