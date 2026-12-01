import XCTest
@testable import MacCtlCore

/// An app Faro opens starts without Faro's own variables (13 Nov 2026).
final class LaunchEnvTests: XCTestCase {
    func testNothingOfFarosOrItsHelpersGoesToTheApp() {
        let env = ["HOME": "/Users/x", "PATH": "/usr/bin", "LANG": "es_ES.UTF-8", "FARO_DATA_DIR": "/Users/x/Library/Application Support/Faro",
                   "FARO_PORT": "47820", "MACCTL_ALLOW_RUNNERS": "1", "MACCTL_DENY": "com.faro.*", "CUA_DRIVER_POLICY_FILE": "/tmp/p.yaml"]
        XCTAssertEqual(LaunchEnv.forApp(env), ["HOME": "/Users/x", "PATH": "/usr/bin", "LANG": "es_ES.UTF-8"])
    }
}
