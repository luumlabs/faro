import XCTest
@testable import MacCtlCore

final class Audit4DenyTests: XCTestCase {
    func testEveryPrivateAppFamilyStaysProtectedInBothModes() {
        let apps = [
            "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.SecurityAgent", "com.apple.loginwindow",
            "com.apple.AuthKitUI", "com.apple.LocalAuthentication.UIAgent", "com.apple.CoreAuthUI",
            "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "org.keepassxc.keepassxc",
            "me.proton.pass.desktop", "ch.protonmail.pass.desktop", "com.lastpass.LastPass", "com.dashlane.Dashlane",
            "in.sinew.Enpass-Desktop", "com.nordsec.nordpass", "com.authy.authy-mac", "com.google.Authenticator",
            "com.protonmail.bridge", "ch.protonmail.protonmail-bridge", "com.faro.desktop",
        ]
        for runners in [false, true] {
            let policy = DenyList.standard(env: nil, allowRunners: runners)
            for app in apps { XCTAssertTrue(policy.isDenied(app), app) }
            for app in ["com.apple.TextEdit", "com.apple.Notes", "com.apple.Safari"] { XCTAssertFalse(policy.isDenied(app), app) }
        }
    }

    func testEveryRunnerFamilyOpensOnlyInAutomaticMode() {
        let apps = ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.mitchellh.ghostty",
                    "org.alacritty", "io.alacritty", "net.kovidgoyal.kitty", "co.zeit.hyper", "com.github.wez.wezterm",
                    "com.apple.ScriptEditor2", "com.apple.Automator", "com.latenightsw.ScriptDebugger8"]
        for app in apps {
            XCTAssertTrue(DenyList.standard(env: nil).isDenied(app), app)
            XCTAssertFalse(DenyList.standard(env: nil, allowRunners: true).isDenied(app), app)
        }
    }
}
