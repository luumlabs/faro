import XCTest
import Foundation
import Darwin
@testable import MacCtlCore

/// Stands for the driver: the other ends of the two pipes macctl would hold, served on a thread.
private final class FakeDriver: @unchecked Sendable {
    private var wire: CuaWire?
    private let done = DispatchGroup()

    /// `serve` gets what the driver reads (its stdin) and what it writes (its stdout); both close when it returns.
    init(serve: @escaping @Sendable (_ stdin: Int32, _ stdout: Int32) -> Void) {
        var toDriver: [Int32] = [-1, -1], fromDriver: [Int32] = [-1, -1]
        precondition(pipe(&toDriver) == 0 && pipe(&fromDriver) == 0)
        wire = CuaWire(input: fromDriver[0], output: toDriver[1])
        let stdin = toDriver[0], stdout = fromDriver[1]
        // A fake that answers after macctl gave up on it writes into a closed pipe: an error here, not a signal.
        _ = fcntl(stdout, F_SETNOSIGPIPE, 1)
        done.enter()
        DispatchQueue.global().async { [done] in
            defer { close(stdin); close(stdout); done.leave() }
            serve(stdin, stdout)
        }
    }

    deinit { _ = done.wait(timeout: .now() + 4) }

    /// Handed over once, the way CuaDriver hands the wire of a driver it started.
    func take() -> CuaWire? {
        defer { wire = nil }
        return wire
    }

    /// The next line, nil at the end of the stream (macctl dropped the wire) or after three seconds of silence.
    static func line(_ fd: Int32) -> [String: Any]? {
        var data = Data()
        var c: UInt8 = 0
        while true {
            var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            guard poll(&p, 1, 3000) > 0, read(fd, &c, 1) == 1 else { return nil }
            if c == 10 { return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] }
            data.append(c)
        }
    }

    static func send(_ fd: Int32, _ frame: [String: Any], split: Bool = false) {
        var data = try! JSONSerialization.data(withJSONObject: frame)
        data.append(10)
        if split {
            let half = data.count / 2
            data.withUnsafeBytes { _ = write(fd, $0.baseAddress, half) }
            usleep(2_000)
            data.withUnsafeBytes { _ = write(fd, $0.baseAddress!.advanced(by: half), data.count - half) }
        } else { data.withUnsafeBytes { _ = write(fd, $0.baseAddress, data.count) } }
    }

    static func answer(_ fd: Int32, id: Any, result: [String: Any] = [:], split: Bool = false) {
        send(fd, ["jsonrpc": "2.0", "id": id, "result": result], split: split)
    }
}

/// Hands out the wires of these drivers, one per time the transport asks.
private final class Drivers: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [FakeDriver]
    private(set) var asked = 0
    init(_ drivers: FakeDriver...) { waiting = drivers }
    func next() -> CuaWire? {
        lock.lock(); defer { lock.unlock() }
        asked += 1
        return waiting.isEmpty ? nil : waiting.removeFirst().take()
    }
}

final class CuaTransportTests: XCTestCase, @unchecked Sendable {
    private func body(_ response: CuaResponse) -> [String: Any]? {
        guard case .reply(let data) = response else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    func testAToolCallIsOneRequestWithItsSessionAndComesBackAsTheAdapterReadsIt() async {
        let driver = FakeDriver { stdin, stdout in
            for _ in 1...3 {
                guard let request = FakeDriver.line(stdin), let params = request["params"] as? [String: Any] else { return }
                FakeDriver.answer(stdout, id: request["id"]!, result: ["structuredContent": ["asked": request["method"]!, "params": params, "version": request["jsonrpc"]!]], split: true)
            }
        }
        let drivers = Drivers(driver)
        let client = CuaTransport(timeout: 1) { drivers.next() }
        for _ in 1...3 {
            let reply = body(await client.call("get_window_state", arguments: Data(#"{"pid":7}"#.utf8), session: "faro-test"))
            XCTAssertEqual(reply?["ok"] as? Bool, true)
            let echoed = (reply?["result"] as? [String: Any])?["structuredContent"] as? [String: Any]
            XCTAssertEqual(echoed?["asked"] as? String, "tools/call")
            XCTAssertEqual(echoed?["version"] as? String, "2.0")
            let params = echoed?["params"] as? [String: Any]
            XCTAssertEqual(params?["name"] as? String, "get_window_state")
            XCTAssertEqual(params?["arguments"] as? NSDictionary, ["pid": 7, "session": "faro-test"])
        }
        XCTAssertEqual(drivers.asked, 1, "one driver, one wire, for as long as it answers")
    }

    func testWhatTheDriverSaysOnItsOwnIsNotAnAnswer() async {
        let driver = FakeDriver { stdin, stdout in
            guard let request = FakeDriver.line(stdin) else { return }
            FakeDriver.send(stdout, ["jsonrpc": "2.0", "method": "notifications/message", "params": ["level": "info"]])
            // A request of the driver's own that happens to carry the same id.
            FakeDriver.send(stdout, ["jsonrpc": "2.0", "id": request["id"]!, "method": "roots/list"])
            FakeDriver.answer(stdout, id: request["id"]!, result: ["real": true])
        }
        let client = CuaTransport(timeout: 1) { driver.take() }
        let reply = body(await client.call("click", arguments: Data("{}".utf8), session: "s"))
        XCTAssertEqual((reply?["result"] as? [String: Any])?["real"] as? Bool, true)
    }

    func testAnAnswerThatComesTooLateEndsThatDriverAndAnswersNothing() async {
        let ended = expectation(description: "the driver that was given up on sees its stdin close")
        let slow = FakeDriver { stdin, stdout in
            guard let request = FakeDriver.line(stdin) else { return }
            usleep(180_000)
            FakeDriver.answer(stdout, id: request["id"]!, result: ["late": true])
            if FakeDriver.line(stdin) == nil { ended.fulfill() }
        }
        let fresh = FakeDriver { stdin, stdout in
            guard let request = FakeDriver.line(stdin) else { return }
            FakeDriver.answer(stdout, id: request["id"]!, result: ["late": false])
        }
        let drivers = Drivers(slow, fresh)
        let client = CuaTransport(timeout: 0.12) { drivers.next() }
        guard case .uncertain = await client.call("click", arguments: Data("{}".utf8), session: "s") else { return XCTFail("input without an acknowledgement must not be replayed") }
        try? await Task.sleep(nanoseconds: 150_000_000)
        let second = body(await client.call("get_window_state", arguments: Data("{}".utf8), session: "s"))
        XCTAssertEqual((second?["result"] as? [String: Any])?["late"] as? Bool, false)
        XCTAssertEqual(drivers.asked, 2)
        await fulfillment(of: [ended], timeout: 4)
    }

    func testAnAnswerToAnotherRequestIsNotSuccess() async {
        let driver = FakeDriver { stdin, stdout in
            guard FakeDriver.line(stdin) != nil else { return }
            FakeDriver.answer(stdout, id: 777)
        }
        let client = CuaTransport(timeout: 1) { driver.take() }
        guard case .uncertain = await client.call("click", arguments: Data("{}".utf8), session: "s") else { return XCTFail("mismatched response was accepted") }
    }

    func testADriverThatLeavesAfterTheInputIsUncertain() async {
        let driver = FakeDriver { stdin, _ in _ = FakeDriver.line(stdin) }
        let client = CuaTransport(timeout: 1) { driver.take() }
        guard case .uncertain = await client.call("click", arguments: Data("{}".utf8), session: "s") else { return XCTFail("lost response was treated as safe fallback") }
    }

    func testNoDriverOrADeadOneFailsBeforeAnythingIsSent() async {
        let none = CuaTransport(timeout: 1) { nil }
        guard case .unavailable = await none.call("click", arguments: Data("{}".utf8), session: "s") else { return XCTFail("expected safe fallback before input") }
        // Its pipes are closed at the other end: the write fails as an error (never as SIGPIPE, which would end macctl).
        let drivers = Drivers(FakeDriver { _, _ in })
        usleep(100_000)
        let client = CuaTransport(timeout: 1) { drivers.next() }
        guard case .unavailable = await client.call("click", arguments: Data("{}".utf8), session: "s") else { return XCTFail("nothing was sent: safe fallback") }
        guard case .unavailable = await client.call("click", arguments: Data("not json".utf8), session: "s") else { return XCTFail("arguments that are not an object are never sent") }
    }

    func testARequestTheDriverWillNotRunIsNotAResult() async {
        let driver = FakeDriver { stdin, stdout in
            guard let request = FakeDriver.line(stdin) else { return }
            FakeDriver.send(stdout, ["jsonrpc": "2.0", "id": request["id"]!, "error": ["code": -32602, "message": "Unknown tool"]])
        }
        let client = CuaTransport(timeout: 1) { driver.take() }
        let reply = body(await client.call("nope", arguments: Data("{}".utf8), session: "s"))
        XCTAssertEqual(reply?["ok"] as? Bool, false)
        XCTAssertNil(reply?["result"])
        XCTAssertEqual((reply?["error"] as? [String: Any])?["code"] as? Int, -32602)
    }

    func testConcurrentCallsAreSerializedAndCorrelated() async {
        let driver = FakeDriver { stdin, stdout in
            for _ in 0..<12 {
                guard let request = FakeDriver.line(stdin), let params = request["params"] as? [String: Any],
                      let args = params["arguments"] as? [String: Any] else { return }
                FakeDriver.answer(stdout, id: request["id"]!, result: args)
            }
        }
        let client = CuaTransport(timeout: 2) { driver.take() }
        await withTaskGroup(of: Bool.self) { group in
            for n in 0..<12 {
                group.addTask {
                    let response = await client.call("read", arguments: Data("{\"n\":\(n)}".utf8), session: "s")
                    guard case .reply(let data) = response,
                          let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let result = reply["result"] as? [String: Any] else { return false }
                    return result["n"] as? Int == n
                }
            }
            for await matched in group { XCTAssertTrue(matched) }
        }
    }

    func testTheWireStartsADriverTheWayMCPDoesAndIsHeldByNoOtherProgram() {
        var toDriver: [Int32] = [-1, -1], fromDriver: [Int32] = [-1, -1]
        XCTAssertEqual(pipe(&toDriver), 0)
        XCTAssertEqual(pipe(&fromDriver), 0)
        defer { close(toDriver[0]); close(fromDriver[1]) }
        guard let wire = CuaWire(input: fromDriver[0], output: toDriver[1]) else { return XCTFail("two open pipes make a wire") }
        // Not handed down to any program this one starts: these two descriptors are the power to use the driver.
        XCTAssertNotEqual(fcntl(fromDriver[0], F_GETFD) & FD_CLOEXEC, 0)
        XCTAssertNotEqual(fcntl(toDriver[1], F_GETFD) & FD_CLOEXEC, 0)

        let stdin = toDriver[0], stdout = fromDriver[1]
        let served = DispatchGroup()
        served.enter()
        DispatchQueue.global().async {
            defer { served.leave() }
            guard let hello = FakeDriver.line(stdin) else { return }
            FakeDriver.answer(stdout, id: hello["id"]!, result: ["method": hello["method"]!])
            guard let note = FakeDriver.line(stdin), let list = FakeDriver.line(stdin) else { return }
            FakeDriver.answer(stdout, id: list["id"]!, result: ["after": note["method"]!, "noteHasId": note["id"] != nil])
        }
        guard case .result(let first) = wire.request("initialize", ["protocolVersion": "2025-06-18"], timeout: 1) else { return XCTFail("no answer") }
        XCTAssertEqual(first["method"] as? String, "initialize")
        XCTAssertTrue(wire.notify("notifications/initialized", timeout: 1))
        guard case .result(let second) = wire.request("tools/list", [:], timeout: 1) else { return XCTFail("no answer") }
        XCTAssertEqual(second["after"] as? String, "notifications/initialized")
        XCTAssertEqual(second["noteHasId"] as? Bool, false, "a notification asks for no answer")
        XCTAssertEqual(served.wait(timeout: .now() + 4), .success)
        XCTAssertNil(CuaWire(input: -1, output: -1))
    }
}
