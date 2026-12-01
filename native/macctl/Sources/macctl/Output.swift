import Foundation
import MacCtlCore

/// Writes exactly one JSON object to stdout and exits. Thread-safe: the first caller wins
/// (the watchdog and the main path can race; later callers block until the process exits).
enum Output {
    private static let lock = NSLock()

    static func emit(_ json: JSON, exitCode: Int32) -> Never {
        lock.lock()  // intentionally never unlocked: we exit while holding it
        let text = json.serialized() + "\n"
        FileHandle.standardOutput.write(text.data(using: .utf8) ?? Data())
        exit(exitCode)
    }

    static func success(_ json: JSON) -> Never { emit(json, exitCode: 0) }

    static func fail(_ error: MacCtlError) -> Never { emit(error.json, exitCode: 1) }

    /// Hard deadline for the whole invocation so the caller never hangs.
    static func startWatchdog(seconds: Double) {
        let s = max(1, seconds)
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + s) {
            fail(MacCtlError(ErrorCode.timeout, "macctl timed out after \(JSON.format(s))s (the target app may be unresponsive)"))
        }
    }
}

/// Logs diagnostics to stderr (never stdout) when MACCTL_DEBUG is set.
func debugLog(_ message: @autoclosure () -> String) {
    if ProcessInfo.processInfo.environment["MACCTL_DEBUG"] != nil {
        FileHandle.standardError.write(("[macctl] " + message() + "\n").data(using: .utf8) ?? Data())
    }
}
