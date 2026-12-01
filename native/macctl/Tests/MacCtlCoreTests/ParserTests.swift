import XCTest
@testable import MacCtlCore

final class KeyComboTests: XCTestCase {
    func testModifiersAndLetter() throws {
        let c = try KeyCombo.parse("cmd+shift+t")
        XCTAssertEqual(c.modifiers, [.command, .shift])
        XCTAssertEqual(c.key, .character("t"))
    }

    func testCaseInsensitiveAndWhitespace() throws {
        let c = try KeyCombo.parse("  Cmd + Shift + T ")
        XCTAssertEqual(c.modifiers, [.command, .shift])
        XCTAssertEqual(c.key, .character("t"))
    }

    func testModifierAliases() throws {
        XCTAssertEqual(try KeyCombo.parse("option+left").modifiers, [.option])
        XCTAssertEqual(try KeyCombo.parse("alt+left").modifiers, [.option])
        XCTAssertEqual(try KeyCombo.parse("control+a").modifiers, [.control])
        XCTAssertEqual(try KeyCombo.parse("ctrl+alt+cmd+shift+fn+a").modifiers, [.control, .option, .command, .shift, .function])
        XCTAssertEqual(try KeyCombo.parse("⌘+⇧+z").modifiers, [.command, .shift])
    }

    func testNamedKeys() throws {
        XCTAssertEqual(try KeyCombo.parse("return").key, .keyCode(36))
        XCTAssertEqual(try KeyCombo.parse("enter").key, .keyCode(36))
        XCTAssertEqual(try KeyCombo.parse("tab").key, .keyCode(48))
        XCTAssertEqual(try KeyCombo.parse("shift+tab"), KeyCombo(modifiers: .shift, key: .keyCode(48)))
        XCTAssertEqual(try KeyCombo.parse("space").key, .keyCode(49))
        XCTAssertEqual(try KeyCombo.parse("delete").key, .keyCode(51))
        XCTAssertEqual(try KeyCombo.parse("backspace").key, .keyCode(51))
        XCTAssertEqual(try KeyCombo.parse("forwarddelete").key, .keyCode(117))
        XCTAssertEqual(try KeyCombo.parse("escape").key, .keyCode(53))
        XCTAssertEqual(try KeyCombo.parse("esc").key, .keyCode(53))
        XCTAssertEqual(try KeyCombo.parse("left").key, .keyCode(123))
        XCTAssertEqual(try KeyCombo.parse("right").key, .keyCode(124))
        XCTAssertEqual(try KeyCombo.parse("down").key, .keyCode(125))
        XCTAssertEqual(try KeyCombo.parse("up").key, .keyCode(126))
        XCTAssertEqual(try KeyCombo.parse("ArrowUp").key, .keyCode(126))
        XCTAssertEqual(try KeyCombo.parse("home").key, .keyCode(115))
        XCTAssertEqual(try KeyCombo.parse("pagedown").key, .keyCode(121))
    }

    func testFunctionKeys() throws {
        let expected: [UInt16] = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111]
        for (i, code) in expected.enumerated() {
            XCTAssertEqual(try KeyCombo.parse("f\(i + 1)").key, .keyCode(code), "f\(i + 1)")
        }
        XCTAssertEqual(try KeyCombo.parse("fn+F1"), KeyCombo(modifiers: .function, key: .keyCode(122)))
    }

    func testDigitsAndPunctuation() throws {
        XCTAssertEqual(try KeyCombo.parse("cmd+1").key, .character("1"))
        XCTAssertEqual(try KeyCombo.parse("cmd+,").key, .character(","))
        XCTAssertEqual(try KeyCombo.parse("cmd+comma").key, .character(","))
        XCTAssertEqual(try KeyCombo.parse("cmd+minus").key, .character("-"))
        XCTAssertEqual(try KeyCombo.parse("cmd+-").key, .character("-"))
        XCTAssertEqual(try KeyCombo.parse("cmd+plus").key, .character("+"))
        XCTAssertEqual(try KeyCombo.parse("cmd++"), KeyCombo(modifiers: .command, key: .character("+")))
        XCTAssertEqual(try KeyCombo.parse("+"), KeyCombo(modifiers: [], key: .character("+")))
        XCTAssertEqual(try KeyCombo.parse("cmd+shift++").modifiers, [.command, .shift])
    }

    func testErrors() {
        for bad in ["", "   ", "cmd+", "cmd++shift+a", "+cmd", "cmd+foo", "hyper+a", "cmd+shift", "shift", "cmd+ +a"] {
            XCTAssertThrowsError(try KeyCombo.parse(bad), "should reject '\(bad)'") { err in
                XCTAssertEqual((err as? MacCtlError)?.code, ErrorCode.invalidArgument)
            }
        }
    }

    func testANSIResolve() {
        XCTAssertEqual(KeyCodes.ansiResolve("t")?.code, 17)
        XCTAssertEqual(KeyCodes.ansiResolve("t")?.shift, false)
        XCTAssertEqual(KeyCodes.ansiResolve("T")?.code, 17)
        XCTAssertEqual(KeyCodes.ansiResolve("T")?.shift, true)
        XCTAssertEqual(KeyCodes.ansiResolve("a")?.code, 0)
        XCTAssertEqual(KeyCodes.ansiResolve("0")?.code, 29)
        XCTAssertEqual(KeyCodes.ansiResolve("!")?.code, 18)
        XCTAssertEqual(KeyCodes.ansiResolve("!")?.shift, true)
        XCTAssertNil(KeyCodes.ansiResolve("é"))
    }

    func testParseModifiersList() throws {
        XCTAssertEqual(try KeyCombo.parseModifiers("cmd+shift"), [.command, .shift])
        XCTAssertEqual(try KeyCombo.parseModifiers("alt, ctrl"), [.option, .control])
        XCTAssertThrowsError(try KeyCombo.parseModifiers("cmd+x"))
    }
}

final class RefPathTests: XCTestCase {
    func testWindowPath() throws {
        let r = try RefPath.parse("w0/3/1")
        XCTAssertEqual(r.root, .window(0))
        XCTAssertEqual(r.path, [3, 1])
        XCTAssertEqual(r.description, "w0/3/1")
    }

    func testRoots() throws {
        XCTAssertEqual(try RefPath.parse("w12"), RefPath(root: .window(12)))
        XCTAssertEqual(try RefPath.parse("m"), RefPath(root: .menuBar))
        XCTAssertEqual(try RefPath.parse("m/2"), RefPath(root: .menuBar, path: [2]))
        XCTAssertEqual(try RefPath.parse("m/2/0/5").description, "m/2/0/5")
        XCTAssertEqual(try RefPath.parse("f"), RefPath(root: .focused))
        XCTAssertEqual(try RefPath.parse("a/4/0"), RefPath(root: .application, path: [4, 0]))
        XCTAssertEqual(try RefPath.parse(" W1/0 ").description, "w1/0")
    }

    func testRoundTripAndChild() throws {
        for s in ["w0", "w0/0", "w3/10/2/7", "m/0", "f/1", "a"] {
            XCTAssertEqual(try RefPath.parse(s).description, s)
        }
        XCTAssertEqual(try RefPath.parse("w0/3").child(1).description, "w0/3/1")
    }

    func testErrors() {
        for bad in ["", "w", "w-1", "x/1", "w0//1", "w0/a", "m2", "w0/", "/w0", "w0/-1", "wx", "w0/1.5", "w0/９"] {
            XCTAssertThrowsError(try RefPath.parse(bad), "should reject '\(bad)'") { err in
                XCTAssertEqual((err as? MacCtlError)?.code, ErrorCode.invalidArgument)
            }
        }
    }
}

final class MenuPathTests: XCTestCase {
    func testParse() throws {
        XCTAssertEqual(try MenuPath.parse("File>Save As…"), ["File", "Save As…"])
        XCTAssertEqual(try MenuPath.parse(" File > Export > PDF... "), ["File", "Export", "PDF..."])
        XCTAssertEqual(try MenuPath.parse("View>Zoom \\> 100%"), ["View", "Zoom > 100%"])
        XCTAssertThrowsError(try MenuPath.parse("File>>Save"))
        XCTAssertThrowsError(try MenuPath.parse(""))
        XCTAssertThrowsError(try MenuPath.parse("File>"))
    }

    func testNormalize() {
        XCTAssertEqual(MenuPath.normalize("Save As…"), "save as")
        XCTAssertEqual(MenuPath.normalize("save as..."), "save as")
        XCTAssertEqual(MenuPath.normalize("  Save\u{00A0}As  … "), "save as")
        XCTAssertEqual(MenuPath.normalize("Guardar como…"), MenuPath.normalize("guardar como"))
    }

    func testMatch() {
        let titles: [String?] = ["Apple", "Archivo", "Edición", nil, "Save As…", "Export as PDF..."]
        XCTAssertEqual(MenuPath.match("archivo", in: titles), 1)
        XCTAssertEqual(MenuPath.match("Edición", in: titles), 2)
        XCTAssertEqual(MenuPath.match("Edicion", in: titles), 2)
        XCTAssertEqual(MenuPath.match("save as...", in: titles), 4)
        XCTAssertEqual(MenuPath.match("Export as PDF…", in: titles), 5)
        XCTAssertNil(MenuPath.match("Save", in: titles))
    }
}

final class TypeChunkerTests: XCTestCase {
    func testPlain() {
        XCTAssertEqual(TypeChunker.segments("hello"), ["h", "e", "l", "l", "o"].map { .text($0) })
        XCTAssertEqual(TypeChunker.segments("hello", graphemesPerEvent: 20), [.text("hello")])
        XCTAssertEqual(TypeChunker.segments(""), [])
    }

    func testNewlinesAndTabs() {
        XCTAssertEqual(TypeChunker.segments("a\nb"), [.text("a"), .key(36), .text("b")])
        XCTAssertEqual(TypeChunker.segments("ab\ncd", graphemesPerEvent: 5), [.text("ab"), .key(36), .text("cd")])
        XCTAssertEqual(TypeChunker.segments("a\r\nb"), [.text("a"), .key(36), .text("b")])
        XCTAssertEqual(TypeChunker.segments("x\ty"), [.text("x"), .key(48), .text("y")])
        XCTAssertEqual(TypeChunker.segments("\n\n"), [.key(36), .key(36)])
    }

    func testChunkingRespectsLimit() {
        let s = String(repeating: "a", count: 45)
        let segs = TypeChunker.segments(s, graphemesPerEvent: 100, maxUTF16: 20)
        XCTAssertEqual(segs, [.text(String(repeating: "a", count: 20)), .text(String(repeating: "a", count: 20)), .text(String(repeating: "a", count: 5))])
    }

    func testDoesNotSplitGraphemes() {
        // Each "👍🏽" is 4 UTF-16 units; 6 of them = 24 units -> must split between graphemes.
        let s = String(repeating: "👍🏽", count: 6)
        XCTAssertEqual(TypeChunker.segments(s), Array(repeating: .text("👍🏽"), count: 6))  // whole cluster per event
        let segs = TypeChunker.segments(s, graphemesPerEvent: 20, maxUTF16: 20)
        XCTAssertEqual(segs.count, 2)
        for case .text(let t) in segs {
            XCTAssertLessThanOrEqual(t.utf16.count, 20)
            XCTAssertTrue(t.allSatisfy { $0 == "👍🏽" })
        }
        XCTAssertEqual(segs.compactMap { if case .text(let t) = $0 { return t } else { return nil } }.joined(), s)
    }

    func testAccentsAndCombining() {
        let s = "Ñandú café e\u{301}"  // includes a combining acute
        let joined = TypeChunker.segments(s, graphemesPerEvent: 20, maxUTF16: 3).compactMap { seg -> String? in
            if case .text(let t) = seg { return t }
            return nil
        }.joined()
        XCTAssertEqual(joined, s)
    }

    func testChunkSizeOne() {
        XCTAssertEqual(TypeChunker.segments("abc", graphemesPerEvent: 20, maxUTF16: 1), [.text("a"), .text("b"), .text("c")])
        XCTAssertEqual(TypeChunker.segments("é", graphemesPerEvent: 1), [.text("é")])
    }

    func testTruncate() {
        XCTAssertEqual(TextUtil.truncate("abcdef", 3), "abc…")
        XCTAssertEqual(TextUtil.truncate("abc", 3), "abc")
    }
}

final class ArgParserTests: XCTestCase {
    let specs: [String: CommandSpec] = [
        "scroll": CommandSpec(options: ["dx", "dy", "x", "y"]),
        "permissions": CommandSpec(flags: ["prompt", "screen"]),
        "type": CommandSpec(options: ["text"]),
        "help": CommandSpec(),
    ]

    func testOptionsAndNegativeValues() throws {
        let a = try ArgParser.parse(["scroll", "--dy", "-5", "--x=-10.5", "--y", "20"], specs: specs)
        XCTAssertEqual(a.command, "scroll")
        XCTAssertEqual(try a.int("dy"), -5)
        XCTAssertEqual(try a.double("x"), -10.5)
        XCTAssertEqual(try a.double("y"), 20)
        XCTAssertNil(try a.int("dx"))
    }

    func testValueThatLooksLikeFlag() throws {
        let a = try ArgParser.parse(["type", "--text", "--not-a-flag"], specs: specs)
        XCTAssertEqual(a.string("text"), "--not-a-flag")
        let b = try ArgParser.parse(["type", "--text", ""], specs: specs)
        XCTAssertEqual(b.string("text"), "")
    }

    func testFlags() throws {
        XCTAssertTrue(try ArgParser.parse(["permissions", "--prompt"], specs: specs).flag("prompt"))
        XCTAssertFalse(try ArgParser.parse(["permissions"], specs: specs).flag("prompt"))
        XCTAssertTrue(try ArgParser.parse(["permissions", "--prompt", "--screen"], specs: specs).flag("screen"))
        XCTAssertFalse(try ArgParser.parse(["permissions", "--prompt=false"], specs: specs).flag("prompt"))
    }

    func testErrors() {
        XCTAssertThrowsError(try ArgParser.parse([], specs: specs))
        XCTAssertThrowsError(try ArgParser.parse(["nope"], specs: specs))
        XCTAssertThrowsError(try ArgParser.parse(["scroll", "--bogus", "1"], specs: specs))
        XCTAssertThrowsError(try ArgParser.parse(["scroll", "--dy"], specs: specs))
        XCTAssertThrowsError(try ArgParser.parse(["scroll", "positional"], specs: specs))
        XCTAssertThrowsError(try ArgParser.parse(["scroll", "--dy", "abc"], specs: specs).int("dy"))
    }

    func testHelpAlias() throws {
        XCTAssertEqual(try ArgParser.parse(["--help"], specs: specs).command, "help")
    }
}
