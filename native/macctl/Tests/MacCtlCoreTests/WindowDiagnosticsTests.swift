import XCTest
@testable import MacCtlCore

final class WindowDiagnosticsTests: XCTestCase {
    func testOwnClickThroughCursorIsExcludedFromPointOwnerAndOcclusion() {
        let windows = [
            WindowSnapshot(id: 900, pid: 55, appName: "macctl", bundleId: "com.faro.macctl", title: "cursor", x: 180, y: 180, width: 64, height: 64, layer: 1000, alpha: 1, isRegular: false),
            WindowSnapshot(id: 10, pid: 100, appName: "Google Chrome", bundleId: "com.google.Chrome", title: "Inbox", x: 0, y: 0, width: 1200, height: 800, layer: 0, alpha: 1, isRegular: true),
        ]
        let owner = WindowDiagnostics.ownerPID(at: (200, 200), windows: windows, ignoredWindowIds: [900])
        XCTAssertEqual(owner, 100)

        let diag = WindowDiagnostics.diagnose(
            windows: windows,
            targetPid: 100,
            targetAppName: "Google Chrome",
            targetBundleId: "com.google.Chrome",
            targetWindowId: 10,
            targetWindowBounds: PointRect(x: 0, y: 0, width: 1200, height: 800),
            targetWindowTitle: "Inbox",
            targetMinimized: false,
            targetHidden: false,
            frontmostPid: 100,
            point: (200, 200),
            ignoredWindowIds: [900],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertNil(diag.coveredBy)
        XCTAssertTrue(diag.onScreen)
    }

    func testCoveringAppReportsExactAppAndNeverItsWindowTitle() {
        let windows = [
            WindowSnapshot(id: 21, pid: 200, appName: "1Password", bundleId: "com.1password.1password", title: "Banco secreto - 1234", x: 100, y: 100, width: 400, height: 400, layer: 3, alpha: 1, isRegular: true),
            WindowSnapshot(id: 10, pid: 100, appName: "Google Chrome", bundleId: "com.google.Chrome", title: "Facturas", x: 0, y: 0, width: 1200, height: 800, layer: 0, alpha: 1, isRegular: true),
        ]
        let diag = WindowDiagnostics.diagnose(
            windows: windows,
            targetPid: 100,
            targetAppName: "Google Chrome",
            targetBundleId: "com.google.Chrome",
            targetWindowId: 10,
            targetWindowBounds: PointRect(x: 0, y: 0, width: 1200, height: 800),
            targetWindowTitle: "Facturas",
            targetMinimized: false,
            targetHidden: false,
            frontmostPid: 200,
            point: (250, 250),
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertEqual(diag.coveredBy?.appName, "1Password")
        XCTAssertEqual(diag.coveredBy?.bundleId, "com.1password.1password")
        XCTAssertFalse(diag.summaryText.contains("Banco secreto"))
        XCTAssertFalse(diag.json.serialized().contains("Banco secreto"), "vault window title must never leave the helper")
        XCTAssertTrue(diag.summaryText.contains("1Password"))

        // A messaging app's title never leaves either.
        let msgWindows = [
            WindowSnapshot(id: 31, pid: 300, appName: "Mensajes", bundleId: "com.apple.MobileSMS", title: "Tu código es 998877", x: 50, y: 50, width: 500, height: 500, layer: 0, alpha: 1, isRegular: true),
            WindowSnapshot(id: 10, pid: 100, appName: "TextEdit", bundleId: "com.apple.TextEdit", title: "Notas.txt", x: 0, y: 0, width: 1200, height: 800, layer: 0, alpha: 1, isRegular: true),
        ]
        let msgDiag = WindowDiagnostics.diagnose(
            windows: msgWindows,
            targetPid: 100,
            targetAppName: "TextEdit",
            targetBundleId: "com.apple.TextEdit",
            targetWindowId: 10,
            targetWindowBounds: PointRect(x: 0, y: 0, width: 1200, height: 800),
            targetWindowTitle: "Notas.txt",
            targetMinimized: false,
            targetHidden: false,
            frontmostPid: 300,
            point: (200, 200),
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertEqual(msgDiag.coveredBy?.appName, "Mensajes")
        XCTAssertFalse(msgDiag.summaryText.contains("998877"))
        XCTAssertFalse(msgDiag.json.serialized().contains("998877"))

        // Nor an ordinary app's: another app's window title is never the agent's to read (a private page, a document's name).
        let finderWindows = [
            WindowSnapshot(id: 41, pid: 400, appName: "Finder", bundleId: "com.apple.finder", title: "Documentos", x: 50, y: 50, width: 500, height: 500, layer: 0, alpha: 1, isRegular: true),
            WindowSnapshot(id: 10, pid: 100, appName: "TextEdit", bundleId: "com.apple.TextEdit", title: "Notas.txt", x: 0, y: 0, width: 1200, height: 800, layer: 0, alpha: 1, isRegular: true),
        ]
        let finderDiag = WindowDiagnostics.diagnose(
            windows: finderWindows,
            targetPid: 100,
            targetAppName: "TextEdit",
            targetBundleId: "com.apple.TextEdit",
            targetWindowId: 10,
            targetWindowBounds: PointRect(x: 0, y: 0, width: 1200, height: 800),
            targetWindowTitle: "Notas.txt",
            targetMinimized: false,
            targetHidden: false,
            frontmostPid: 400,
            point: (200, 200),
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertEqual(finderDiag.coveredBy?.appName, "Finder")
        XCTAssertEqual(finderDiag.summaryText, "covered by Finder; target TextEdit is not frontmost")
        XCTAssertFalse(finderDiag.json.serialized().contains("Documentos"))
    }

    func testDiagnoseDetectsMinimizedOrOffScreenWindowAndOverlappingAppWithoutPoint() {
        let windows = [
            WindowSnapshot(id: 50, pid: 500, appName: "Slack", bundleId: "com.tinyspeck.slackmacgap", title: "General", x: 100, y: 100, width: 700, height: 600, layer: 0, alpha: 1, isRegular: true),
            WindowSnapshot(id: 10, pid: 100, appName: "Google Chrome", bundleId: "com.google.Chrome", title: "Portal", x: 120, y: 120, width: 600, height: 500, layer: 0, alpha: 1, isRegular: true),
        ]
        let occluded = WindowDiagnostics.diagnose(
            windows: windows,
            targetPid: 100,
            targetAppName: "Google Chrome",
            targetBundleId: "com.google.Chrome",
            targetWindowId: 10,
            targetWindowBounds: PointRect(x: 120, y: 120, width: 600, height: 500),
            targetWindowTitle: "Portal",
            targetMinimized: false,
            targetHidden: false,
            frontmostPid: 500,
            point: nil,
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertEqual(occluded.coveredBy?.appName, "Slack")
        XCTAssertFalse(occluded.summaryText.contains("General"))
        XCTAssertFalse(occluded.json.serialized().contains("\"General\""))

        let minimized = WindowDiagnostics.diagnose(
            windows: [],
            targetPid: 100,
            targetAppName: "Google Chrome",
            targetBundleId: "com.google.Chrome",
            targetWindowId: 10,
            targetWindowBounds: nil,
            targetWindowTitle: "Portal",
            targetMinimized: true,
            targetHidden: false,
            frontmostPid: 500,
            point: nil,
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertFalse(minimized.onScreen)
        XCTAssertTrue(minimized.minimized)
        XCTAssertTrue(minimized.summaryText.contains("minimized"))
    }

    func testCuaFailureExtractsStructuredRefusalCodeAndFallbackEligibility() {
        let reply: [String: Any] = [
            "ok": true,
            "result": [
                "isError": true,
                "structuredContent": [
                    "code": "off_space_or_ax_unresolved",
                    "effect": "refused",
                    "escalation": ["reason": "window is on another Space", "recommended": "foreground"],
                ],
            ],
        ]
        XCTAssertEqual(CuaFailure.refusalCode(reply), "off_space_or_ax_unresolved")
        XCTAssertEqual(CuaFailure.escalation(reply)?.recommended, "foreground")
        XCTAssertTrue(CuaFailure.isRetryableCuaRefusal("lane_busy"))
        XCTAssertTrue(CuaFailure.isRetryableCuaRefusal("px_frame_mismatch"))
        XCTAssertFalse(CuaFailure.isRetryableCuaRefusal("off_space_or_ax_unresolved"))
        XCTAssertTrue(CuaFailure.canFallbackToAXElement("off_space_or_ax_unresolved"))
        XCTAssertTrue(CuaFailure.canFallbackToAXElement("target_focus_unconfirmed"))
        XCTAssertFalse(CuaFailure.canFallbackToAXElement("window_not_found"))
        // Recovered foreground typing stops immediately if the person returns mid-typing (`explicitFg == false`), while explicit foreground=true stays explicit.
        XCTAssertTrue(CuaFailure.shouldStopRecoveredTyping(explicitFg: false, foreground: true, sent: 3, userActive: true))
        XCTAssertFalse(CuaFailure.shouldStopRecoveredTyping(explicitFg: false, foreground: true, sent: 0, userActive: true))
        XCTAssertFalse(CuaFailure.shouldStopRecoveredTyping(explicitFg: true, foreground: true, sent: 3, userActive: true))
    }

    func testAdditionalMessagingBundlesAndNilTargetWindowStillUseSafeTitleRedactionAndTruncation() {
        let bundles = ["desktop.WhatsApp", "org.telegram.desktop", "com.tdesktop.Telegram"]
        for bundle in bundles {
            let windows = [
                WindowSnapshot(id: 77, pid: 700, appName: "Chat", bundleId: bundle, title: "OTP 445566", x: 10, y: 10, width: 400, height: 400, layer: 0, alpha: 1, isRegular: true),
                WindowSnapshot(id: 10, pid: 100, appName: "TextEdit", bundleId: "com.apple.TextEdit", title: "Doc", x: 0, y: 0, width: 1000, height: 800, layer: 0, alpha: 1, isRegular: true),
            ]
            let diag = WindowDiagnostics.diagnose(
                windows: windows,
                targetPid: 100,
                targetAppName: "TextEdit",
                targetBundleId: "com.apple.TextEdit",
                targetWindowId: 10,
                targetWindowBounds: PointRect(x: 0, y: 0, width: 1000, height: 800),
                targetWindowTitle: "Doc",
                targetMinimized: false,
                targetHidden: false,
                frontmostPid: 700,
                point: (100, 100),
                ignoredWindowIds: [],
                deny: DenyList.standard(env: nil)
            )
            XCTAssertEqual(diag.coveredBy?.appName, "Chat")
            XCTAssertFalse(diag.json.serialized().contains("445566"), "\(bundle) covering title must never leave the helper")

            let nilWinTarget = WindowDiagnostics.diagnose(
                windows: [],
                targetPid: 700,
                targetAppName: "Chat",
                targetBundleId: bundle,
                targetWindowId: nil,
                targetWindowBounds: nil,
                targetWindowTitle: "OTP 445566",
                targetMinimized: true,
                targetHidden: false,
                frontmostPid: 100,
                point: nil,
                ignoredWindowIds: [],
                deny: DenyList.standard(env: nil)
            )
            XCTAssertNil(nilWinTarget.windowTitle, "\(bundle) target must redact title even when targetWindowId == nil")
        }

        // Long off-screen target titles with targetWindowId == nil still pass through safeTitle trimming & 100-char truncation.
        let longTitle = "   " + String(repeating: "a", count: 140) + "   "
        let truncatedDiag = WindowDiagnostics.diagnose(
            windows: [],
            targetPid: 100,
            targetAppName: "Notes",
            targetBundleId: "com.apple.Notes",
            targetWindowId: nil,
            targetWindowBounds: nil,
            targetWindowTitle: longTitle,
            targetMinimized: true,
            targetHidden: false,
            frontmostPid: 200,
            point: nil,
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil)
        )
        XCTAssertEqual(truncatedDiag.windowTitle, String(repeating: "a", count: 100) + "…")

        // Bounds-matched off-screen/protected window id in privateWindowIds also redacts target title when targetWindowId == nil.
        let offscreenPrivate = [
            WindowSnapshot(id: 555, pid: 888, appName: "Safari", bundleId: "com.apple.Safari", title: "Vault Login", x: 50, y: 50, width: 600, height: 400, layer: 0, alpha: 0, isRegular: true),
        ]
        let privDiag = WindowDiagnostics.diagnose(
            windows: offscreenPrivate,
            targetPid: 888,
            targetAppName: "Safari",
            targetBundleId: "com.apple.Safari",
            targetWindowId: nil,
            targetWindowBounds: PointRect(x: 50, y: 50, width: 600, height: 400),
            targetWindowTitle: "Vault Login",
            targetMinimized: false,
            targetHidden: true,
            frontmostPid: 100,
            point: nil,
            ignoredWindowIds: [],
            deny: DenyList.standard(env: nil),
            privateWindowIds: [555]
        )
        XCTAssertNil(privDiag.windowTitle)
    }
}
