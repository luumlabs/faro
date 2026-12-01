import XCTest
@testable import MacCtlCore

final class PolicyTests: XCTestCase {
    func testBuiltInDenyAlwaysApplies() {
        let d = DenyList.standard(env: nil)
        for b in ["com.apple.keychainaccess", "com.1password.1password", "com.faro.desktop", "com.apple.Terminal",
                  "com.googlecode.iterm2", "dev.warp.Warp-Stable", "me.proton.pass.electron", "com.apple.ScriptEditor2"] {
            XCTAssertTrue(d.isDenied(b), b)
        }
        for b in ["com.apple.Notes", "com.apple.TextEdit", "com.apple.systempreferences", "com.google.Chrome"] {
            XCTAssertFalse(d.isDenied(b), b)
        }
        XCTAssertTrue(DenyList.standard(env: "com.example.secret").isDenied("com.example.secret"))
        XCTAssertTrue(DenyList.standard(env: "com.example.secret").isDenied("com.apple.Passwords"))
    }

    /// «Automático»: terminals and script runners open; secrets, password apps and Faro stay closed whatever is passed.
    func testAllowRunnersOpensOnlyTheRunners() {
        let d = DenyList.standard(env: "com.faro.*,com.github.Electron", allowRunners: true)
        for b in ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.apple.ScriptEditor2", "com.apple.Automator"] {
            XCTAssertFalse(d.isDenied(b), b)
        }
        for b in ["com.apple.keychainaccess", "com.apple.Passwords", "com.1password.1password", "me.proton.pass.electron",
                  "com.apple.SecurityAgent", "com.faro.desktop", "com.github.Electron"] {
            XCTAssertTrue(d.isDenied(b), b)
        }
        XCTAssertTrue(DenyList.standard(env: nil, allowRunners: false).isDenied("com.apple.Terminal"))
    }

    /// Proton Mail Bridge shows the mailbox password in its window: never read, captured or driven, in either mode.
    /// Proton's mail app and her browsers are not Bridge.
    func testBridgeIsClosedInBothModes() {
        for d in [DenyList.standard(env: nil), DenyList.standard(env: "com.faro.*,com.github.Electron", allowRunners: true)] {
            for b in ["com.protonmail.bridge", "COM.PROTONMAIL.BRIDGE", "com.protonmail.bridge-gui", "ch.protonmail.protonmail-bridge"] {
                XCTAssertTrue(d.isDenied(b), b)
            }
            for b in ["ch.protonmail.desktop", "me.proton.mail", "ch.protonvpn.mac", "com.apple.mail"] {
                XCTAssertFalse(d.isDenied(b), b)
            }
        }
    }

    func testSecureTypingNeedsBothTheModeAndTheMark() {
        XCTAssertTrue(SecureTyping.allowed(env: "1", stepMarked: true))
        XCTAssertFalse(SecureTyping.allowed(env: "1", stepMarked: false))
        XCTAssertFalse(SecureTyping.allowed(env: nil, stepMarked: true))
        XCTAssertFalse(SecureTyping.allowed(env: "0", stepMarked: true))
    }

    func testOnlySecuritySettingsPanesAreProtected() {
        for t in ["Privacy & Security", "Privacidad y seguridad", "Usuarios y grupos", "Contraseñas", "Touch ID y contraseña", "FileVault"] {
            XCTAssertTrue(ProtectedPanes.isProtected(windowTitle: t), t)
        }
        for t in ["Wi‑Fi", "Apariencia", "Pantallas", "Bluetooth", nil] {
            XCTAssertFalse(ProtectedPanes.isProtected(windowTitle: t), t ?? "nil")
        }
        XCTAssertTrue(ProtectedPanes.isSettings("com.apple.systempreferences"))
    }

    func testLockedScreenOnlyAllowsBackgroundRoutes() {
        XCTAssertTrue(InputRoute.foreground.allowed(locked: false, policy: .background))
        XCTAssertTrue(InputRoute.ax.allowed(locked: true, policy: .background))
        XCTAssertTrue(InputRoute.pid.allowed(locked: true, policy: .background))
        XCTAssertFalse(InputRoute.foreground.allowed(locked: true, policy: .background))
        XCTAssertFalse(InputRoute.ax.allowed(locked: true, policy: .stop))
        XCTAssertEqual(LockPolicy.parse(nil), .background)
        XCTAssertEqual(LockPolicy.parse("STOP"), .stop)
        XCTAssertTrue(InputRoute.ax < InputRoute.pid && InputRoute.pid < InputRoute.foreground)
    }

    func testSecureRoles() {
        XCTAssertTrue(SecretText.isSecureRole("AXSecureTextField", subrole: nil))
        XCTAssertTrue(SecretText.isSecureRole("AXTextField", subrole: "AXSecureTextField"))
        XCTAssertFalse(SecretText.isSecureRole("AXTextField", subrole: "AXSearchField"))
    }
}

final class AppStateTests: XCTestCase {
    func node(_ id: String, _ role: String, _ title: String? = nil, value: String? = nil, actions: [String] = [], kids: [TreeNode] = []) -> TreeNode {
        TreeNode(ref: id, role: role, title: title, value: value, enabled: true, actions: actions, children: kids)
    }

    func testLinesUseIdsCompactRolesAndIndent() {
        let tree = node("1", "AXWindow", "Nota", kids: [
            node("2", "AXButton", "Guardar", actions: ["AXPress", "AXScrollToVisible"]),
            node("3", "AXTextField", "Para", value: "ana@example.com"),
        ])
        let lines = StateText.lines(tree)
        XCTAssertEqual(lines.map(\.id), ["1", "2", "3"])
        XCTAssertEqual(lines[1].rendered, "  [2] Button \"Guardar\" (Press)")
        XCTAssertEqual(lines[2].text, "[3] TextField \"Para\" value=\"ana@example.com\"")
    }

    func testSecureFieldsSayOnlyThePersonTypes() {
        let n = TreeNode(ref: "9", role: "AXTextField", subrole: "AXSecureTextField", title: "Contraseña")
        XCTAssertTrue(StateText.line(n).contains("solo la persona"))
    }

    func testDiffByStableIds() {
        let old = [StateLine(id: "1", depth: 0, text: "[1] Window"), StateLine(id: "2", depth: 1, text: "[2] StaticText \"Cargando…\""),
                   StateLine(id: "3", depth: 1, text: "[3] TextField value=\"a\"")]
        let new = [StateLine(id: "1", depth: 0, text: "[1] Window"), StateLine(id: "3", depth: 1, text: "[3] TextField value=\"ab\""),
                   StateLine(id: "4", depth: 1, text: "[4] Button \"Enviar\" (Press)")]
        let d = StateDiff.compute(old: old, new: new)
        XCTAssertEqual(d.added.map(\.id), ["4"])
        XCTAssertEqual(d.changed.map(\.id), ["3"])
        XCTAssertEqual(d.removed.map(\.id), ["2"])
        XCTAssertEqual(d.render(), "+ [4] Button \"Enviar\" (Press)\n~ [3] TextField value=\"ab\"\n- [2] StaticText \"Cargando…\"")
        XCTAssertTrue(StateDiff.compute(old: new, new: new).isEmpty)
        XCTAssertTrue(d.worthIt(fullCount: 20))
        XCTAssertFalse(d.worthIt(fullCount: 4))
    }

    func testTextFindUsesUTF16AndDisambiguates() {
        let s = "hola 👋 hola mundo hola"
        XCTAssertEqual(TextFind.range(of: "hola", in: s)?.location, 0)
        XCTAssertEqual(TextFind.range(of: "hola", in: s, prefix: "👋 ")?.location, 8)
        XCTAssertEqual(TextFind.range(of: "hola", in: s, prefix: "mundo ")?.location, 19)
        XCTAssertEqual(TextFind.range(of: "hola", in: s, suffix: " mundo")?.location, 8)
        XCTAssertNil(TextFind.range(of: "adiós", in: s))
        XCTAssertNil(TextFind.range(of: "hola", in: s, prefix: "x"))
    }

    func testXdotoolKeyNames() throws {
        XCTAssertEqual(try KeyCombo.parse("Return"), KeyCombo(modifiers: [], key: .keyCode(36)))
        XCTAssertEqual(try KeyCombo.parse("super+c"), KeyCombo(modifiers: .command, key: .character("c")))
        XCTAssertEqual(try KeyCombo.parse("KP_0"), KeyCombo(modifiers: [], key: .keyCode(82)))
        XCTAssertEqual(try KeyCombo.parse("Page_Down"), KeyCombo(modifiers: [], key: .keyCode(121)))
        XCTAssertEqual(try KeyCombo.parse("Control_L+Tab"), KeyCombo(modifiers: .control, key: .keyCode(48)))
        XCTAssertEqual(try KeyCombo.parse("BackSpace"), KeyCombo(modifiers: [], key: .keyCode(51)))
        XCTAssertThrowsError(try KeyCombo.parse("Super_L"))
    }
}
