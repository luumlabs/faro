import XCTest
@testable import MacCtlCore

/// What each request needs from an installed protected access (ProtectedAccess.before). Putting away what Faro opened
/// comes after the task's scope has closed (server tidyMac): until 16 Nov it was refused for lack of one, and with the
/// protection installed no app Faro opened was ever put away.
final class ProtectedStepTests: XCTestCase {
    func testEndingFarosOwnSessionNeedsNothing() {
        XCTAssertEqual(ProtectedStep(command: "session", args: ["op": "end"]), .administrative)
        XCTAssertEqual(ProtectedStep(command: "session", args: ["op": "END"]), .administrative)
        for command in ["ping", "hello", "status", "permissions", "config", "calendar", "protected_status", "protected_end", "live_return", "handoff_end"] {
            XCTAssertEqual(ProtectedStep(command: command, args: [:]), .administrative, command)
        }
    }

    func testPuttingAwayAnAppFaroOpenedNeedsHerFreeMacNotATaskScope() {
        let tidy: [String: Any] = ["app": "com.apple.iWork.Pages", "wait": 3, "tidy": true, "pid": 4242, "launched": 1_763_300_000.5]
        XCTAssertEqual(ProtectedStep(command: "quit", args: tidy), .tidy)
    }

    func testEverythingElseNeedsTheTasksScope() {
        XCTAssertEqual(ProtectedStep(command: "session", args: ["op": "begin", "session": "run_1"]), .scoped)
        XCTAssertEqual(ProtectedStep(command: "session", args: [:]), .scoped)
        // The agent's own mac_quit, and a quit that only says tidy in a string, are steps of its task.
        XCTAssertEqual(ProtectedStep(command: "quit", args: ["app": "Pages"]), .scoped)
        XCTAssertEqual(ProtectedStep(command: "quit", args: ["app": "Pages", "tidy": false]), .scoped)
        XCTAssertEqual(ProtectedStep(command: "quit", args: ["app": "Pages", "tidy": "true"]), .scoped)
        XCTAssertEqual(ProtectedStep(command: "quit", args: ["app": "Pages", "force": true, "tidy": true]), .scoped)
        // A tidy that does carry a task's scope is checked against it.
        XCTAssertEqual(ProtectedStep(command: "quit", args: ["app": "Pages", "tidy": true, "_protected": ["runId": "r", "conversationId": "c"]]), .scoped)
        for command in ["act", "state", "describe", "open", "activate", "click", "type", "key", "screenshot", "live_capture", "live_input", "handoff", "protected_validation"] {
            XCTAssertEqual(ProtectedStep(command: command, args: [:]), .scoped, command)
        }
    }
}
