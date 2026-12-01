import XCTest
import Foundation
import Darwin
@testable import MacCtlCore

/// How macctl runs the Cua Driver that ships inside Faro: only the file that goes with it, reachable by macctl
/// alone, shut to everything Faro does not use, silent on the network, and not started over and over.
final class CuaLaunchTests: XCTestCase {
    private var root = ""

    override func setUp() {
        // Resolved: /tmp is itself a link on macOS, and the driver is only taken where no link leads.
        let made = NSTemporaryDirectory() + "faro-cua-launch-\(UUID().uuidString.prefix(12))"
        XCTAssertEqual(mkdir(made, 0o700), 0)
        root = String(cString: realpath(made, nil)!)
    }

    override func tearDown() { try? FileManager.default.removeItem(atPath: root) }

    private func program(_ path: String, mode: mode_t = 0o755) {
        try! FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        XCTAssertTrue(FileManager.default.createFile(atPath: path, contents: Data("#!/bin/sh\n".utf8)))
        XCTAssertEqual(chmod(path, mode), 0)
    }

    func testTheDriverIsBesideMacctlOrInTheDevelopmentTree() {
        XCTAssertEqual(CuaLaunch.candidates(macctl: "/Applications/Faro.app/Contents/Resources/bin/macctl"),
                       ["/Applications/Faro.app/Contents/Resources/bin/cua-driver"])
        XCTAssertEqual(CuaLaunch.candidates(macctl: "/src/faro/native/macctl/bin/macctl"),
                       ["/src/faro/native/macctl/bin/cua-driver", "/src/faro/native/cua/bin/cua-driver"])
        // Only that layout: a folder that merely ends alike has no sibling to look in.
        XCTAssertEqual(CuaLaunch.candidates(macctl: "/src/other/macctl/bin/macctl"), ["/src/other/macctl/bin/cua-driver"])
    }

    func testOnlyTheFileThatGoesWithMacctlIsTaken() {
        let app = root + "/Faro.app/Contents/Resources/bin"
        program(app + "/macctl")
        XCTAssertNil(CuaLaunch.executable(macctl: app + "/macctl"), "built without the driver")
        program(app + "/cua-driver")
        XCTAssertEqual(CuaLaunch.executable(macctl: app + "/macctl"), app + "/cua-driver")
        // macctl reached through a link: the driver is the one beside the real macctl.
        XCTAssertEqual(symlink(app + "/macctl", root + "/macctl-link"), 0)
        XCTAssertEqual(CuaLaunch.executable(macctl: root + "/macctl-link"), app + "/cua-driver")
        XCTAssertNil(CuaLaunch.executable(macctl: root + "/missing"))

        // Not a program, or one others can rewrite.
        for mode in [0o644, 0o775, 0o757] as [mode_t] {
            XCTAssertEqual(chmod(app + "/cua-driver", mode), 0)
            XCTAssertNil(CuaLaunch.executable(macctl: app + "/macctl"), String(mode, radix: 8))
        }
        // A link placed where the driver goes points wherever its author likes: never followed.
        unlink(app + "/cua-driver")
        program(root + "/elsewhere/cua-driver")
        XCTAssertEqual(symlink(root + "/elsewhere/cua-driver", app + "/cua-driver"), 0)
        XCTAssertNil(CuaLaunch.executable(macctl: app + "/macctl"))
        unlink(app + "/cua-driver")
        XCTAssertEqual(mkdir(app + "/cua-driver", 0o755), 0)
        XCTAssertNil(CuaLaunch.executable(macctl: app + "/macctl"), "a folder")
    }

    func testTheDevelopmentTree() {
        let native = root + "/faro/native"
        program(native + "/macctl/bin/macctl")
        XCTAssertNil(CuaLaunch.executable(macctl: native + "/macctl/bin/macctl"), "native/cua/prepare.sh has not been run")
        program(native + "/cua/bin/cua-driver")
        XCTAssertEqual(CuaLaunch.executable(macctl: native + "/macctl/bin/macctl"), native + "/cua/bin/cua-driver")
        // native/cua/bin as a link to somewhere else is not the tree's own driver.
        try! FileManager.default.moveItem(atPath: native + "/cua/bin", toPath: root + "/moved")
        XCTAssertEqual(symlink(root + "/moved", native + "/cua/bin"), 0)
        XCTAssertNil(CuaLaunch.executable(macctl: native + "/macctl/bin/macctl"))
    }

    func testItRunsEmbeddedWithItsRuntimeInTheChildAndListensNowhere() {
        XCTAssertEqual(CuaLaunch.arguments, ["mcp", "--direct", "--embedded"])
        // No daemon and no socket another program of hers could connect to; never the modes that lift the driver's
        // own limits, its history or its preview window.
        for flag in ["serve", "--socket", "--pid-file", "unrestricted", "--dangerously-bypass-approvals", "--experimental-history", "--experimental-pip", "--grant"] {
            XCTAssertFalse(CuaLaunch.arguments.contains(flag), flag)
        }
    }

    func testItsEnvironmentIsOnlyWhatFaroDecides() {
        let env = CuaLaunch.environment(home: "/Users/ana", folder: "/t/faro-cua.7.abcdef")
        XCTAssertEqual(env, [
            "HOME": "/Users/ana", "PATH": "/usr/bin:/bin", "TMPDIR": "/t/faro-cua.7.abcdef",
            "CUA_DRIVER_EMBEDDED": "1",
            "CUA_DRIVER_PERMISSION_MODE": "standard",
            "CUA_DRIVER_POLICY_FILE": "/t/faro-cua.7.abcdef/policy.yaml",
            "CUA_DRIVER_RS_TELEMETRY_ENABLED": "0",
            "CUA_DRIVER_RS_UPDATE_CHECK": "0",
            "CUA_DRIVER_KEEP_DISPLAY_AWAKE": "0",
        ])
    }

    func testThePolicyAllowsOnlyTheToolsFaroUses() {
        XCTAssertEqual(CuaLaunch.policy, """
        allow:
          - get_window_state
          - click
          - type_text
          - set_value
          - press_key
          - scroll
          - start_session

        """)
        // What the driver also offers and Faro never asks of it.
        for tool in ["clipboard_read", "clipboard_write", "kill_app", "launch_app", "run_script", "run_steps", "set_config", "start_recording",
                     "install_extension", "browser_navigate", "hotkey", "drag", "get_desktop_state", "bring_to_front", "page"] {
            XCTAssertFalse(CuaLaunch.tools.contains(tool), tool)
        }
    }

    /// What driver 0.47.10 answers under Faro's policy: its tool list, and the call of a tool outside it.
    private let offered = ["get_window_state", "click", "type_text", "press_key", "set_value", "scroll", "start_session"]
    private func denial(_ text: String = "Permission denied: user policy: tool 'list_windows' is not allowed by the YAML policy",
                        code: String = "permission_denied", isError: Bool = true) -> [String: Any] {
        ["content": [["type": "text", "text": text]], "isError": isError, "structuredContent": ["code": code]]
    }

    func testADriverUnderFarosPolicyIsRecognised() {
        XCTAssertTrue(CuaLaunch.policyHolds(offered: offered, denial: denial()))
        XCTAssertTrue(CuaLaunch.policyHolds(offered: offered.reversed(), denial: denial()), "the order of the list is the driver's")
        XCTAssertFalse(CuaLaunch.tools.contains(CuaLaunch.probe), "the probe must be a tool the policy shuts")
    }

    func testADriverThatReadAnotherPolicyIsNotUsed() {
        // The file was rewritten before the driver read it: it offers more, or runs the probe.
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered + ["get_clipboard"], denial: denial()))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered + ["list_windows"], denial: denial()))
        let ran: [String: Any] = ["content": [["type": "text", "text": "3 windows"]], "structuredContent": ["windows": [[String: Any]]()]]
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered, denial: ran))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered, denial: denial(isError: false)))
        // No policy at all, or one that shuts some of Faro's tools: not the driver Faro started either.
        XCTAssertFalse(CuaLaunch.policyHolds(offered: [], denial: denial()))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: Array(offered.dropLast()), denial: denial()))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: Array(offered.dropLast()) + ["run_script"], denial: denial()))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered + ["click"], denial: denial()))
        // Turned away, but not by the policy file (another tool named, another reason, another layer).
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered, denial: denial("Permission denied: user policy: tool 'list_apps' is not allowed by the YAML policy")))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered, denial: denial("tool 'list_windows' is not allowed by the Rego policy")))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered, denial: denial(code: "invalid_arguments")))
        XCTAssertFalse(CuaLaunch.policyHolds(offered: offered, denial: [:]))
    }

    func testThePrivateFolderIsInHerTemporaryFolderAndNamesItsOwner() {
        let usual = "/var/folders/ab/0123456789abcdefghijklmnopqrst/T/"
        XCTAssertEqual(CuaLaunch.folderTemplate(tmp: usual, owner: 4321), "/var/folders/ab/0123456789abcdefghijklmnopqrst/T/faro-cua.4321.XXXXXX")
        XCTAssertEqual(CuaLaunch.folderTemplate(tmp: "/private/tmp", owner: 4321), "/private/tmp/faro-cua.4321.XXXXXX")

        XCTAssertEqual(CuaLaunch.folderOwner("faro-cua.4321.a1B2c3"), 4321)
        for other in ["faro-cua.4321", "faro-cua..a1B2c3", "faro-cua.0.a1B2c3", "faro-cua.x.a1B2c3", "faro-cua.4321.a1B2c3.d", "faro-cua.4321.abc", "other.4321.a1B2c3", ""] {
            XCTAssertNil(CuaLaunch.folderOwner(other), other)
        }
    }

    func testADriverThatKeepsDyingIsLeftAlone() {
        var starts = CuaLaunch.Starts()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertTrue(starts.allow(now: t0))
        XCTAssertTrue(starts.allow(now: t0.addingTimeInterval(1)))
        XCTAssertTrue(starts.allow(now: t0.addingTimeInterval(2)))
        XCTAssertFalse(starts.allow(now: t0.addingTimeInterval(3)))
        XCTAssertFalse(starts.allow(now: t0.addingTimeInterval(299)), "a refused start does not count against the next ones")
        // The oldest start leaves the window: one more.
        XCTAssertTrue(starts.allow(now: t0.addingTimeInterval(300)))
        XCTAssertFalse(starts.allow(now: t0.addingTimeInterval(300.5)))
        XCTAssertTrue(starts.allow(now: t0.addingTimeInterval(301)))
    }
}
