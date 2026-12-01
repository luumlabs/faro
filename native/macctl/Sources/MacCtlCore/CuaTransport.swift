import Foundation
import Darwin

/// A lost acknowledgement is not permission to repeat input through another engine.
public enum CuaResponse: Sendable {
    case unavailable
    case uncertain
    case reply(Data)
}

/// The driver's standard input and output, as macctl holds them: the only way in. The driver is run with its
/// runtime inside the process that reads these two pipes (CuaLaunch.arguments), so it listens nowhere: there is no
/// socket, no path and no port another program could reach, and whoever holds these descriptors is the process that
/// created the pipes. Line-delimited JSON-RPC 2.0, as MCP speaks it over stdio.
///
/// Not safe to share between threads: its owner serializes the requests (CuaTransport's queue, CuaDriver's lock).
public final class CuaWire {
    public enum Outcome {
        /// Nothing left this process.
        case unsent
        /// The request was written, at least in part, and no answer to it can be trusted any more.
        case lost
        case result([String: Any])
        /// The driver answered that it would not run the request (JSON-RPC `error`).
        case refused([String: Any])
    }

    private let input: Int32
    private let output: Int32
    private var nextID = 0
    private var buffer = Data()

    /// Takes over both descriptors: `output` is written to (the driver's stdin), `input` is read (its stdout).
    /// Closing them is how the driver is told to leave.
    public init?(input: Int32, output: Int32) {
        self.input = input
        self.output = output
        for fd in [input, output] {
            // Not handed down to any program this one starts, and a driver that died is an error, not a signal.
            guard fcntl(fd, F_SETFD, FD_CLOEXEC) == 0, fcntl(fd, F_SETFL, O_NONBLOCK) == 0, fcntl(fd, F_SETNOSIGPIPE, 1) == 0 else {
                Darwin.close(input); Darwin.close(output)
                return nil
            }
        }
    }

    deinit { Darwin.close(input); Darwin.close(output) }

    private static func wait(_ fd: Int32, _ events: Int16, until deadline: UInt64) -> Bool {
        while DispatchTime.now().uptimeNanoseconds < deadline {
            let remaining = deadline - min(deadline, DispatchTime.now().uptimeNanoseconds)
            var item = pollfd(fd: fd, events: events, revents: 0)
            let milliseconds = Int32(min(UInt64(Int32.max), max(1, remaining / 1_000_000)))
            let ready = poll(&item, 1, milliseconds)
            if ready < 0 && errno == EINTR { continue }
            return ready > 0 && item.revents & events != 0
        }
        return false
    }

    /// True when the whole line was written; `sent` says whether any of it was.
    private func write(_ object: [String: Any], until deadline: UInt64) -> (done: Bool, sent: Bool) {
        guard var data = try? JSONSerialization.data(withJSONObject: object) else { return (false, false) }
        data.append(0x0A)
        var sent = 0
        while sent < data.count {
            guard Self.wait(output, Int16(POLLOUT), until: deadline) else { return (false, sent > 0) }
            let n = data.withUnsafeBytes { Darwin.write(output, $0.baseAddress!.advanced(by: sent), data.count - sent) }
            if n < 0 && (errno == EINTR || errno == EAGAIN) { continue }
            guard n > 0 else { return (false, sent > 0) }
            sent += n
        }
        return (true, true)
    }

    /// Something the driver is told and does not answer.
    public func notify(_ method: String, timeout: TimeInterval) -> Bool {
        let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(max(0.001, timeout) * 1_000_000_000)
        return write(["jsonrpc": "2.0", "method": method], until: deadline).done
    }

    /// One request and the answer that carries its id. After `.lost` this wire must be dropped: what arrives later
    /// could be the answer to the request that was given up on.
    public func request(_ method: String, _ params: [String: Any], timeout: TimeInterval) -> Outcome {
        let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(max(0.001, timeout) * 1_000_000_000)
        nextID += 1
        let written = write(["jsonrpc": "2.0", "id": nextID, "method": method, "params": params], until: deadline)
        guard written.done else { return written.sent ? .lost : .unsent }
        var chunk = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            while let newline = buffer.firstIndex(of: 0x0A) {
                let line = Data(buffer[..<newline])
                buffer = Data(buffer[buffer.index(after: newline)...])
                guard let frame = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { return .lost }
                // What the driver says on its own (a notification, a request of its own) answers nothing.
                if frame["method"] != nil { continue }
                guard (frame["id"] as? Int) == nextID else { return .lost }
                if let result = frame["result"] as? [String: Any] { return .result(result) }
                if let error = frame["error"] as? [String: Any] { return .refused(error) }
                return .lost
            }
            guard buffer.count < 8 * 1024 * 1024, Self.wait(input, Int16(POLLIN), until: deadline) else { return .lost }
            let n = Darwin.read(input, &chunk, chunk.count)
            if n < 0 && (errno == EINTR || errno == EAGAIN) { continue }
            guard n > 0 else { return .lost }
            buffer.append(contentsOf: chunk[..<n])
        }
    }
}

/// The driver's tools, called one at a time on one serial queue. No timer or reader can resume another request.
public final class CuaTransport: @unchecked Sendable {
    private let queue = DispatchQueue(label: "faro.cua.rpc")
    private let timeout: TimeInterval
    private let connection: @Sendable () -> CuaWire?
    private var wire: CuaWire?

    /// `connection` hands over the wire of a driver that is ready for tool calls, or nil when there is none to talk
    /// to. It is asked again after every wire this transport had to drop; dropping it ends that driver.
    public init(timeout: TimeInterval = 8, connection: @escaping @Sendable () -> CuaWire?) {
        self.timeout = timeout
        self.connection = connection
    }

    /// `session` is the driver's label for a run of calls that share snapshots and tokens.
    public func call(_ tool: String, arguments: Data, session: String) async -> CuaResponse {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: self.exchange(tool, arguments, session)) }
        }
    }

    private func exchange(_ tool: String, _ arguments: Data, _ session: String) -> CuaResponse {
        guard var args = try? JSONSerialization.jsonObject(with: arguments) as? [String: Any] else { return .unavailable }
        args["session"] = session
        if wire == nil { wire = connection() }
        guard let wire else { return .unavailable }
        // Handed up in the shape the adapter reads: `ok` says whether the driver ran the tool at all, `result` is the
        // tool's own answer (which may itself be an error: `isError`).
        let reply: [String: Any]
        switch wire.request("tools/call", ["name": tool, "arguments": args], timeout: timeout) {
        case .unsent: self.wire = nil; return .unavailable
        case .lost: self.wire = nil; return .uncertain
        case .result(let result): reply = ["ok": true, "result": result]
        case .refused(let error): reply = ["ok": false, "error": error]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: reply) else { self.wire = nil; return .uncertain }
        return .reply(data)
    }
}
