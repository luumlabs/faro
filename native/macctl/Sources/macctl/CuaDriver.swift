import Darwin
import Foundation
import MacCtlCore

/*
 * The Cua Driver inside Faro, run as macctl's own child (the copy that ships beside macctl: CuaLaunch).
 *
 * It is started the first time something is to be delivered through it, and inherits Faro's place in macOS's
 * privacy checks: a child of macctl is charged to the app that started macctl, so it uses Faro's Accessibility and
 * Screen Recording and has no grant, row or prompt of its own. That is also why nobody else may reach it:
 *   - it listens nowhere. macctl talks to it on the child's own standard input and output (CuaWire), two pipes that
 *     only macctl and that child ever hold; there is no socket another program of hers could connect to;
 *   - the file is the one Faro's team signed, checked on disk before it is run and in the running process before
 *     anything is written to it (CuaTrust);
 *   - it is asked what it will do before it is used: only Faro's tools, by the policy macctl wrote (CuaLaunch.policyHolds).
 * It ends with macctl: told to at exit, and by itself when macctl dies any other way (its stdin is a pipe whose
 * other end only macctl holds).
 */
final class CuaDriver: @unchecked Sendable {
    static let shared = CuaDriver()

    private let lock = NSLock()
    private var process: Process?
    private var folder: String?
    private var starts = CuaLaunch.Starts()
    private var endsAtExit = false

    /// The wire of a driver started now, proven to be Faro's and ready for its tools, or nil: then macctl's own
    /// engine delivers the input. The transport asks only when it holds no wire: the driver it talked to before, if
    /// any, is ended here. Starting is bounded (CuaLaunch.Starts), whatever the reason the last one was dropped.
    func connection() -> CuaWire? {
        lock.lock(); defer { lock.unlock() }
        stop()
        guard let executable = CuaLaunch.executable(macctl: Self.ownPath), starts.allow() else { return nil }
        guard let wire = start(executable) else { stop(); return nil }
        return wire
    }

    private static let ownPath: String = {
        var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        return proc_pidpath(getpid(), &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : ""
    }()

    private func start(_ executable: String) -> CuaWire? {
        guard CuaTrust.mayRun(executable) else { return nil }
        var template = Array(CuaLaunch.folderTemplate(tmp: NSTemporaryDirectory(), owner: getpid()).utf8CString)
        guard mkdtemp(&template) != nil else { return nil }
        let folder = String(cString: template)
        self.folder = folder
        clearAbandoned(in: (folder as NSString).deletingLastPathComponent)
        let environment = CuaLaunch.environment(home: NSHomeDirectory(), folder: folder)
        guard let policy = environment["CUA_DRIVER_POLICY_FILE"],
              FileManager.default.createFile(atPath: policy, contents: Data(CuaLaunch.policy.utf8), attributes: [.posixPermissions: 0o600]) else { return nil }
        var toDriver: [Int32] = [-1, -1], fromDriver: [Int32] = [-1, -1]
        guard pipe(&toDriver) == 0 else { return nil }
        guard pipe(&fromDriver) == 0 else { toDriver.forEach { Darwin.close($0) }; return nil }
        // The child's ends: its stdin and stdout, and nobody else's (no other program macctl starts inherits them).
        let stdin = FileHandle(fileDescriptor: toDriver[0], closeOnDealloc: true)
        let stdout = FileHandle(fileDescriptor: fromDriver[1], closeOnDealloc: true)
        _ = fcntl(toDriver[0], F_SETFD, FD_CLOEXEC)
        _ = fcntl(fromDriver[1], F_SETFD, FD_CLOEXEC)
        guard let wire = CuaWire(input: fromDriver[0], output: toDriver[1]) else { return nil }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: executable)
        child.arguments = CuaLaunch.arguments
        child.environment = environment
        child.currentDirectoryURL = URL(fileURLWithPath: folder)
        child.standardInput = stdin
        child.standardOutput = stdout
        // What the driver says when it cannot start is only worth reading while looking into it.
        child.standardError = ProcessInfo.processInfo.environment["FARO_CUA_DEBUG"] != nil ? FileHandle.standardError : FileHandle.nullDevice
        do { try child.run() } catch { return nil }
        try? stdin.close()
        try? stdout.close()
        process = child
        if !endsAtExit {
            endsAtExit = true
            atexit { CuaDriver.shared.end() }
        }
        guard CuaTrust.isOurs(child.processIdentifier), ready(wire) else {
            CuaTrust.discard(child.processIdentifier)
            return nil
        }
        return wire
    }

    /// The driver answers as the program it should be, and says it will run Faro's tools and no other.
    private func ready(_ wire: CuaWire) -> Bool {
        let hello: [String: Any] = ["protocolVersion": "2025-06-18", "capabilities": [String: Any](), "clientInfo": ["name": "faro-macctl", "version": "1"]]
        guard case .result = wire.request("initialize", hello, timeout: 5),
              wire.notify("notifications/initialized", timeout: 1),
              case .result(let list) = wire.request("tools/list", [:], timeout: 3),
              let offered = list["tools"] as? [[String: Any]],
              case .result(let denial) = wire.request("tools/call", ["name": CuaLaunch.probe, "arguments": [String: Any]()], timeout: 3) else { return false }
        return CuaLaunch.policyHolds(offered: offered.map { $0["name"] as? String ?? "" }, denial: denial)
    }

    private func stop() {
        // A driver whose wire was dropped leaves on its own (its stdin closed); it is not waited for.
        if let process, process.isRunning { process.terminate() }
        process = nil
        if let folder { try? FileManager.default.removeItem(atPath: folder) }
        folder = nil
    }

    /// At exit. A start in progress on another thread is left to the pipe: the driver ends when macctl is gone.
    private func end() {
        guard lock.try() else { return }
        defer { lock.unlock() }
        stop()
    }

    /// A macctl that was killed could not remove its folder (its driver ended with it): the next one does.
    private func clearAbandoned(in base: String) {
        for name in (try? FileManager.default.contentsOfDirectory(atPath: base)) ?? [] {
            guard let owner = CuaLaunch.folderOwner(name), owner != getpid(), kill(owner, 0) != 0, errno == ESRCH else { continue }
            try? FileManager.default.removeItem(atPath: base + "/" + name)
        }
    }
}
