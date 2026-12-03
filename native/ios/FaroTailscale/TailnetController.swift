// TailnetController.swift — part of the FaroTailscale Capacitor plugin.
//
// Owns the embedded TailscaleKit node: starts it, tracks its state (by
// polling TailscaleNode.statusJSON(), which keeps working across iOS
// suspension, unlike the loopback LocalAPI), and manages the loopback
// forwarders that tunnel the WebView's TCP connections through the tailnet.

import Foundation
import Network
import os
import TailscaleKit
#if canImport(UIKit)
import UIKit
#endif

/// State reported to JavaScript.
enum TailnetState: String, Sendable {
    case stopped
    case starting
    case needsLogin
    case needsMachineAuth
    case running
    case error
}

struct TailnetSnapshot: Sendable, Equatable {
    var state: TailnetState
    var authURL: String?
    var ips: [String] = []
    var dnsName: String?
    var hostname: String?
    var message: String?

    static let stopped = TailnetSnapshot(state: .stopped)

    var jsObject: [String: Any] {
        var d: [String: Any] = ["state": state.rawValue]
        if let authURL { d["authURL"] = authURL }
        if !ips.isEmpty { d["ips"] = ips }
        if let dnsName { d["dnsName"] = dnsName }
        if let hostname { d["hostname"] = hostname }
        if let message { d["message"] = message }
        return d
    }
}

enum ControllerEvent: Sendable {
    /// Node state changed ("status" event in JS).
    case status(TailnetSnapshot)
    /// A loopback forwarder died and could not be re-created ("forwarderClosed" event in JS).
    case forwarderClosed(host: String, port: UInt16, localPort: UInt16, message: String)
    /// Device network path came up, went down, or switched interfaces ("networkChanged" event in JS).
    case networkChanged(online: Bool, changed: Bool)
    /// App is entering the foreground; `suspended` says whether the process froze or the network changed while away.
    case foreground(suspended: Bool, online: Bool, awayMs: Int, returnedAt: Double)
}

struct ForwarderInfo: Sendable {
    let host: String
    let port: UInt16
    let localPort: UInt16
    let activeConnections: Int
}

struct StartOptions: Sendable {
    var hostname: String
    var authKey: String?
    var controlURL: String?
    var verbose: Bool
}

enum FaroTailscaleError: Error, LocalizedError {
    case notStarted
    case timeout(TailnetState)
    case tailscale(String)
    case stopped
    case invalidArgument(String)

    var code: String {
        switch self {
        case .notStarted: return "NOT_STARTED"
        case .timeout: return "TIMEOUT"
        case .tailscale: return "TAILSCALE_ERROR"
        case .stopped: return "STOPPED"
        case .invalidArgument: return "INVALID_ARGUMENT"
        }
    }

    var errorDescription: String? {
        switch self {
        case .notStarted: return "Tailscale is not started; call start() first"
        case .timeout(let s): return "timed out waiting for Tailscale (state: \(s.rawValue))"
        case .tailscale(let m): return m
        case .stopped: return "Tailscale was stopped"
        case .invalidArgument(let m): return m
        }
    }
}

/// Human-readable text for TailscaleKit's TailscaleError (its default
/// localizedDescription is just "error N").
func describeTailscaleError(_ error: Error) -> String {
    guard let e = error as? TailscaleError else {
        return (error as? LocalizedError)?.errorDescription ?? "\(error)"
    }
    switch e {
    case .badInterfaceHandle: return "invalid Tailscale handle"
    case .listenerClosed: return "listener closed"
    case .invalidTimeout: return "invalid timeout"
    case .connectionClosed: return "connection closed"
    case .readFailed: return "read failed"
    case .shortWrite: return "short write"
    case .invalidProxyAddress: return "invalid proxy address"
    case .invalidControlURL: return "invalid control URL"
    case .cannotFetchIps(let d): return "cannot fetch IPs" + (d.map { ": \($0)" } ?? "")
    case .posixError(let p, let d): return "\(p.code)" + (d.map { ": \($0)" } ?? "")
    case .unknownPosixError(let c, let d): return "error \(c)" + (d.map { ": \($0)" } ?? "")
    case .internalError(let d): return d ?? "internal Tailscale error"
    @unknown default: return "\(e)"
    }
}

/// LogSink for TailscaleKit. Go-side logs are discarded unless verbose.
struct FaroLogSink: LogSink {
    let logFileHandle: Int32?
    let verbose: Bool
    private static let logger = Logger(subsystem: "faro.tailscale", category: "tailscalekit")

    init(verbose: Bool) {
        self.verbose = verbose
        // -1 = discard Go logs. For verbose, hand Go a dup of stderr: libtailscale
        // wraps the fd in an os.File whose finalizer may close it later.
        self.logFileHandle = verbose ? dup(STDERR_FILENO) : -1
    }

    func log(_ message: String) {
        if verbose { Self.logger.debug("\(message, privacy: .public)") }
    }
}

/// Thread-safe flag the (synchronous, background-queue) dialer can check.
final class RunningGate: Sendable {
    private let lock = OSAllocatedUnfairLock<(handle: TailscaleHandle?, running: Bool)>(initialState: (nil, false))

    func set(handle: TailscaleHandle?, running: Bool) {
        lock.withLock { $0 = (handle, running) }
    }

    var current: (handle: TailscaleHandle?, running: Bool) {
        lock.withLock { $0 }
    }
}

/// The framework's entries Faro adds to it (native/ios/tailscalekit/faro_rebind.go).
/// FaroTsnetWoke: the node binds its sockets again and looks for its paths
/// anew; after a sleep (`slept` not 0) it probes Disco (redialing DERP only if
/// Disco does not answer) and warms WireGuard sessions via PingTSMP before
/// returning. Blocks for ~1.5 s at most; 0 when everything was asked.
/// FaroTsnetDialTimeout: bounded dial through tsnet so stalled dials never leak.
/// FaroTsnetPoll: the node looks at its interfaces (a change is acted on).
@_silgen_name("FaroTsnetPrepareForClose")
private func FaroTsnetPrepareForClose(_ handle: TailscaleHandle)

@_silgen_name("FaroTsnetRefreshControl")
private func FaroTsnetRefreshControl(_ handle: TailscaleHandle) -> Int32

@_silgen_name("FaroTsnetWoke")
private func FaroTsnetWoke(_ handle: TailscaleHandle, _ slept: Int32) -> Int32
@_silgen_name("FaroTsnetPoll")
private func FaroTsnetPoll(_ handle: TailscaleHandle) -> Int32
@_silgen_name("FaroTsnetDialTimeout")
private func FaroTsnetDialTimeout(
    _ handle: TailscaleHandle,
    _ network: UnsafePointer<CChar>,
    _ addr: UnsafePointer<CChar>,
    _ timeoutMs: Int32,
    _ connOut: UnsafeMutablePointer<tailscale_conn>
) -> Int32

/// Dials host:port over the tailnet with TailscaleKit and returns the
/// connection's file descriptor (one end of a socketpair that libtailscale
/// pipes to the tailnet TCP connection; supports read/write/shutdown).
///
/// Uses FaroTsnetDialTimeout (3.5 s budget) so an unresponsive path fails
/// cleanly instead of hanging indefinitely on context.Background().
func tailnetDial(gate: RunningGate, host: String, port: UInt16) throws -> Int32 {
    let (handle, running) = gate.current
    guard let handle else { throw FaroTailscaleError.notStarted }
    // tsnet's Dial blocks until the node is Running; never park a thread on
    // that (e.g. while waiting for the user to log in).
    guard running else { throw FaroTailscaleError.tailscale("Tailscale is not connected yet") }

    let address: String
    if host.contains(":") && !host.hasPrefix("[") {
        address = "[\(host)]:\(port)" // IPv6 literal
    } else {
        address = "\(host):\(port)"
    }
    var conn: tailscale_conn = 0
    let rc = FaroTsnetDialTimeout(handle, "tcp", address, 3500, &conn)
    guard rc == 0 else {
        var buf = [CChar](repeating: 0, count: 256)
        let msg: String
        if tailscale_errmsg(handle, &buf, buf.count) == 0 {
            msg = String(decoding: buf.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)
        } else {
            msg = "error \(rc)"
        }
        throw FaroTailscaleError.tailscale("dial \(address): \(msg)")
    }
    return conn
}

/// The subset of ipnstate.Status (JSON) that we need.
private struct IPNStatus: Decodable {
    struct PeerStatus: Decodable {
        var DNSName: String?
        var HostName: String?
    }
    var BackendState: String
    var AuthURL: String?
    var TailscaleIPs: [String]?
    var `Self`: PeerStatus?
}

/// Where the node's events go: the JS plugin once it is loaded. A background launch (the notices' background refresh,
/// FaroTailnet) runs the same node with nobody listening yet.
final class TailnetEvents: @unchecked Sendable {
    static let shared = TailnetEvents()
    private let lock = NSLock()
    private var sink: (@Sendable (ControllerEvent) -> Void)?

    func set(_ sink: (@Sendable (ControllerEvent) -> Void)?) {
        lock.lock()
        self.sink = sink
        lock.unlock()
    }

    func deliver(_ event: ControllerEvent) {
        lock.lock()
        let sink = self.sink
        lock.unlock()
        sink?(event)
    }
}

// A recovery probe carries only the loopback forwarder's ephemeral secret. A redirect is itself
// evidence that the peer answered and must not carry the request to a different server.
private final class KeepLocalProbe: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

actor TailnetController {
    /// The app's one node: the web view's plugin and the app's own native code (FaroTailnet) share it, so a background
    /// launch never starts a second node on the same state.
    static let shared = TailnetController(emit: { TailnetEvents.shared.deliver($0) })

    private let emit: @Sendable (ControllerEvent) -> Void
    private let log = Logger(subsystem: "faro.tailscale", category: "controller")
    private let gate = RunningGate()
    private let foregroundGate = ForegroundGate()

    private var closing: Task<Void, Never>?
    private var loggingOut: Task<Void, Never>?
    private var identityRevision: UInt64 = 0
    private var node: TailscaleNode?
    private var handle: TailscaleHandle?
    private var logSink: FaroLogSink?
    private var options: StartOptions?
    private var snapshot = TailnetSnapshot.stopped
    private var generation = 0
    private var pollTask: Task<Void, Never>?
    private var beatTask: Task<Void, Never>?
    private var upTask: Task<Void, Never>?
    private var waiters: [CheckedContinuation<TailnetSnapshot, Error>] = []
    private var forwarders: [String: LoopbackForwarder] = [:]
    private var needsLoginSince: Date?
    private var kickedLogin = false
    /// When this process last ran for sure: the poll beats every few seconds
    /// while it runs, so a longer gap is a suspension.
    private var lastAlive = ContinuousClock.now
    private var lastBeat = ContinuousClock.now
    private var lastWallBeat = CFAbsoluteTimeGetCurrent()
    private var sawSuspension = false
    private var lastRebind: ContinuousClock.Instant?
    /** The node being told it woke: whoever comes meanwhile waits for it. */
    private var waking: Task<Void, Never>?
    private struct RecoveryCycle: Equatable {
        let identity: UInt64
        let cycle: UInt64
    }
    private var checkedWake: RecoveryCycle?
    private var wakeRecovery: (key: RecoveryCycle, task: Task<Void, Error>)?
    private var pathMonitor: NWPathMonitor?
    private let pathQueue = DispatchQueue(label: "faro.tailscale.path", qos: .userInitiated)
    private var lastPathSignature: String?
    private var pathRevision: UInt64 = 0
    private var pathOnline = true
    private var pathChangedWhileAway = false
    private var inForeground: Bool

    /// How long start() waits for running / needsLogin before rejecting.
    static let startTimeout: Duration = .seconds(60)
    /// Asleep this long, the relay's connection is not to be believed either.
    static let longSleep: Duration = .seconds(30)
    /// A 1 s beat delayed past 2.5 s means iOS genuinely froze the process.
    static let suspendGap: Duration = .milliseconds(2500)
    static let suspendWallGap: CFAbsoluteTime = 2.5

    init(emit: @escaping @Sendable (ControllerEvent) -> Void) {
        self.emit = emit
        self.inForeground = foregroundGate.activeCycle != nil
    }

    var current: TailnetSnapshot { snapshot }

    var forwarderInfo: [ForwarderInfo] {
        forwarders.values.map {
            ForwarderInfo(host: $0.remoteHost, port: $0.remotePort, localPort: $0.localPort, activeConnections: $0.activeConnections)
        }
    }

    /// Starts the node (or returns the current state if already started) and
    /// waits until it is running or needs login.
    func start(_ opts: StartOptions) async throws -> TailnetSnapshot {
        let identity = identityRevision
        guard loggingOut == nil else { throw FaroTailscaleError.stopped }
        if node != nil && snapshot.state == .error {
            await stop() // a failed node is not reusable; start over
        }
        if let closing {
            let gen = generation
            await closing.value
            if gen == generation {
                self.closing = nil
            } else if node == nil {
                throw FaroTailscaleError.stopped
            }
        }
        // An older reconnect must never recreate a node while its identity is being removed.
        guard loggingOut == nil, identity == identityRevision else { throw FaroTailscaleError.stopped }
        if node == nil {
            try await startNode(opts)
        }
        guard loggingOut == nil, identity == identityRevision else { throw FaroTailscaleError.stopped }
        if let settled = settledResult() {
            return try settled.get()
        }
        let gen = generation
        let timeout = Task { [weak self] in
            try? await Task.sleep(for: Self.startTimeout)
            await self?.timeoutWaiters(generation: gen)
        }
        defer { timeout.cancel() }
        return try await withCheckedThrowingContinuation { cont in
            waiters.append(cont)
        }
    }

    /// The forwarder to host:port, created on first use: its current port and
    /// the secret every connection must present. The JS asks before every
    /// request, so a port that moved (after a possible suspension) is never
    /// used stale.
    func connect(host: String, port: UInt16, reset: Bool = false, checkTunnel: Bool = false, replacePort: UInt16? = nil) async throws -> (port: UInt16, secret: String) {
        let identity = identityRevision
        let gen = generation
        guard loggingOut == nil else { throw FaroTailscaleError.stopped }
        await foregroundGate.waitIfWakePending()
        await waking?.value
        guard loggingOut == nil, identity == identityRevision, gen == generation || wakeRecovery?.key.identity == identity else { throw FaroTailscaleError.stopped }

        // Ordinary requests and simultaneous WebView handshakes use the listener
        // *after* recovery. A second caller must not leave with a port about to close.
        if let active = wakeRecovery, active.key.identity == identity {
            try await active.task.value
        } else if checkTunnel, let handle, let saved = options, pathOnline, snapshot.state == .running,
                  let cycle = foregroundGate.activeCycle, checkedWake != RecoveryCycle(identity: identity, cycle: cycle) {
            let key = RecoveryCycle(identity: identity, cycle: cycle)
            checkedWake = key
            let recovery = Task { try await recoverSilentPath(host: host, port: port, cycle: cycle, identity: identity, generation: gen, handle: handle, saved: saved) }
            wakeRecovery = (key, recovery)
            defer { if wakeRecovery?.key == key { wakeRecovery = nil } }
            try await recovery.value
        } else {
            return try await openForwarder(host: host, port: port, reset: reset, replacePort: replacePort)
        }
        guard loggingOut == nil, identity == identityRevision else { throw FaroTailscaleError.stopped }
        return try await openForwarder(host: host, port: port)
    }

    private func recoverSilentPath(host: String, port: UInt16, cycle: UInt64, identity: UInt64, generation gen: Int, handle: TailscaleHandle, saved: StartOptions) async throws {
        guard generation == gen, identityRevision == identity, loggingOut == nil, foregroundGate.activeCycle == cycle else { throw FaroTailscaleError.stopped }
        let endpoint = try await openForwarder(host: host, port: port)
        let answered = await Self.probeEndpoint(endpoint)
        guard gen == generation, loggingOut == nil, identity == identityRevision else { throw FaroTailscaleError.stopped }
        guard pathOnline, foregroundGate.activeCycle == cycle else { return }
        if answered || forwarders.values.contains(where: { $0.hasBusyConnection }) {
            log.notice("wake probe: native response or active transfer; refreshing local listener")
            forwarders["\(host.lowercased()):\(port)"]?.markStale()
            return
        }
        log.notice("wake probe: native path did not answer; refreshing control session")
        let rc = await Task.detached { FaroTsnetRefreshControl(handle) }.value
        guard generation == gen, identityRevision == identity, loggingOut == nil else { throw FaroTailscaleError.stopped }
        if rc == 0 {
            log.notice("wake probe: control session refreshed")
            await refresh()
            if pathOnline && foregroundGate.activeCycle == cycle { await woke(front: true, forceReset: true) }
        } else {
            log.notice("wake probe: control refresh unavailable")
        }
        guard generation == gen, identityRevision == identity, loggingOut == nil else { throw FaroTailscaleError.stopped }
        guard foregroundGate.activeCycle == cycle && pathOnline else { return }
        forwarders["\(host.lowercased()):\(port)"]?.markStale()
        let fresh = try await openForwarder(host: host, port: port)
        let answeredAfterRefresh = await Self.probeEndpoint(fresh)
        guard generation == gen, identityRevision == identity, loggingOut == nil else { throw FaroTailscaleError.stopped }
        guard !answeredAfterRefresh, foregroundGate.activeCycle == cycle, pathOnline,
              !forwarders.values.contains(where: { $0.hasBusyConnection }) else { return }
        log.notice("wake probe: two independent reads failed; reopening paired node")
        await stop()
        log.notice("wake probe: previous node closed")
        guard generation == gen + 1, identityRevision == identity, loggingOut == nil else { throw FaroTailscaleError.stopped }
        let state = try await start(saved)
        guard state.state == .running, identityRevision == identity, loggingOut == nil else { throw FaroTailscaleError.notStarted }
        log.notice("wake probe: persisted node settled")
    }

    private func openForwarder(host: String, port: UInt16, reset: Bool = false, replacePort: UInt16? = nil) async throws -> (port: UInt16, secret: String) {
        guard loggingOut == nil, node != nil else { throw FaroTailscaleError.notStarted }
        let gen = generation
        let key = "\(host.lowercased()):\(port)"
        if reset {
            forwarders[key]?.resetConnections()
            if pathOnline {
                await woke(front: true, forceReset: false)
            }
            guard gen == generation, loggingOut == nil, node != nil else { throw FaroTailscaleError.stopped }
        }
        if let existing = forwarders[key], existing.isListening {
            let endpoint = try await existing.endpoint(replacing: replacePort)
            guard gen == generation, loggingOut == nil, forwarders[key] === existing else { throw FaroTailscaleError.stopped }
            return endpoint
        }
        forwarders[key]?.stop()
        forwarders[key] = nil

        let gate = self.gate
        let fwd = LoopbackForwarder(
            remoteHost: host,
            remotePort: port,
            dial: { h, p in try tailnetDial(gate: gate, host: h, port: p) },
            onFatal: { [weak self] message in
                Task { await self?.forwarderDied(key: key, message: message) }
            })
        // Installed before the first await, so a concurrent connect() reuses it.
        forwarders[key] = fwd
        do {
            let ep = try await fwd.endpoint()
            guard gen == generation, loggingOut == nil, forwarders[key] === fwd else { throw FaroTailscaleError.stopped }
            log.info("forwarding 127.0.0.1:\(ep.port, privacy: .public) -> \(host, privacy: .public):\(port, privacy: .public)")
            return ep
        } catch {
            if forwarders[key] === fwd { forwarders[key] = nil }
            fwd.stop()
            throw error
        }
    }

    private static func probeEndpoint(_ endpoint: (port: UInt16, secret: String)) async -> Bool {
        var url = URLComponents()
        url.scheme = "http"
        url.host = "127.0.0.1"
        url.port = Int(endpoint.port)
        url.path = "/api/health"
        url.queryItems = [URLQueryItem(name: "_ft", value: endpoint.secret)]
        guard let target = url.url else { return false }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.timeoutIntervalForRequest = 3
        config.timeoutIntervalForResource = 3
        let session = URLSession(configuration: config, delegate: KeepLocalProbe(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: target)
        request.httpMethod = "HEAD"
        do {
            let (_, response) = try await session.data(for: request)
            return response is HTTPURLResponse
        } catch { return false }
    }

    func stop() async {
        generation += 1
        let gen = generation
        let oldNode = node
        let oldHandle = handle
        node = nil
        pollTask?.cancel()
        pollTask = nil
        beatTask?.cancel()
        beatTask = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPathSignature = nil
        upTask?.cancel()
        upTask = nil
        gate.set(handle: nil, running: false)
        for f in forwarders.values { f.stop() }
        forwarders.removeAll()
        handle = nil
        // Release the stopped node's waiters before yielding. A subsequent node may prepare its own wake during close().
        foregroundGate.noteReset(wall: CFAbsoluteTimeGetCurrent())
        foregroundGate.finishWake(for: nil)
        logSink = nil
        options = nil
        needsLoginSince = nil
        kickedLogin = false
        sawSuspension = false
        pathChangedWhileAway = false
        failWaiters(FaroTailscaleError.stopped)
        update(.stopped)
        if let oldNode {
            let logger = log
            closing = Task {
                if let oldHandle { await Task.detached { FaroTsnetPrepareForClose(oldHandle) }.value }
                do {
                    try await oldNode.close()
                } catch {
                    logger.error("close: \(describeTailscaleError(error), privacy: .public)")
                }
            }
        }
        if let closing {
            await closing.value
            if gen == generation { self.closing = nil }
        }
    }

    nonisolated func noteDidEnterBackground() {
        foregroundGate.enterBackground()
    }

    /// Synchronous main-thread entry point on sceneWillEnterForeground: closes the
    /// wake barrier at 0 ms and emits `.foreground` immediately before any async hop.
    nonisolated func prepareWillEnterForeground() -> (handled: Bool, suspended: Bool, online: Bool, cycle: UInt64) {
        let prep = foregroundGate.prepareForeground(wallGapLimit: Self.suspendWallGap)
        guard prep.changed else { return (false, false, prep.online, prep.cycle) }
        emit(.foreground(suspended: prep.suspended, online: prep.online, awayMs: prep.awayMs, returnedAt: Date().timeIntervalSince1970 * 1000))
        return (true, prep.suspended, prep.online, prep.cycle)
    }

    func applicationDidEnterBackground() {
        guard foregroundGate.activeCycle == nil else { return }
        inForeground = false
    }

    private func recordBeat(generation gen: Int) {
        guard gen == generation, node != nil else { return }
        let now = ContinuousClock.now
        let wall = CFAbsoluteTimeGetCurrent()
        let froze = now - lastBeat >= Self.suspendGap || wall - lastWallBeat >= Self.suspendWallGap
        if froze {
            sawSuspension = true
        }
        lastBeat = now
        lastWallBeat = wall
        foregroundGate.noteBeat(suspended: froze, wall: wall)
    }

    private func consumeSuspension() -> Bool {
        let now = ContinuousClock.now
        let wall = CFAbsoluteTimeGetCurrent()
        let gap = now - lastBeat >= Self.suspendGap || wall - lastWallBeat >= Self.suspendWallGap
        lastBeat = now
        lastWallBeat = wall
        let was = sawSuspension || gap
        sawSuspension = false
        foregroundGate.noteReset(wall: wall)
        return was
    }

    /// Completes the foreground transition started synchronously by `prepareWillEnterForeground()`.
    /// `online` is what the page was told then. A path update that reached this actor in between
    /// was taken as one seen while away, and sent nothing: the path as it is now decides here,
    /// and the page hears it when it differs (else it waited on «offline» with nothing to end it).
    func finishWillEnterForeground(suspended: Bool, online: Bool, cycle: UInt64) async {
        guard foregroundGate.activeCycle == cycle else {
            foregroundGate.finishWake(for: cycle)
            return
        }
        inForeground = true
        _ = consumeSuspension()
        pathChangedWhileAway = false
        let now = pathOnline
        let revision = pathRevision
        let gen = generation
        if !suspended && online && now {
            guard foregroundGate.finishWake(for: cycle) else { return }
            if snapshot.state == .running, let handle {
                Task.detached { _ = FaroTsnetPoll(handle) }
            }
            await refresh()
            return
        }
        for f in forwarders.values { f.resetConnections() }
        if now {
            await woke(front: true, forceReset: true)
        }
        guard foregroundGate.finishWake(for: cycle) else { return }
        await refresh()
        // The path as it is after the waits above: one that changed during them was already told by pathUpdated (this
        // actor is in front now), and `now` would tell the page the old one again.
        let end = pathOnline
        if gen == generation, revision == pathRevision, foregroundGate.activeCycle == cycle, end != online {
            emit(.networkChanged(online: end, changed: true))
        }
    }

    /// Call when the app returns to the foreground: if the process stayed running
    /// in the background (AppDelegate's grace task) on the same live network, keep
    /// the forwarders and sockets intact; if iOS suspended it or the network path
    /// changed while away, rotate forwarders, close stale piped sockets, and wake
    /// the tailnet node before anything dials through it.
    func applicationWillEnterForeground() async {
        let prep = prepareWillEnterForeground()
        guard prep.handled else { return }
        await finishWillEnterForeground(suspended: prep.suspended, online: prep.online, cycle: prep.cycle)
    }

    /// The process runs again, or the network path switched. On iOS the node
    /// never notices a sleep by itself (netmon's look at the clock is off on
    /// mobile), so it is told through FaroTsnetWoke. When suspended or after a
    /// path switch (`slept`), DERP is redialed and peer sessions are probed via
    /// Disco before firing a WireGuard handshake.
    func woke(front: Bool, forceReset: Bool = false) async {
        let now = ContinuousClock.now
        let slept = forceReset || consumeSuspension() || now - lastAlive >= Self.longSleep
        lastAlive = now
        let justTold = lastRebind.map { now - $0 < .seconds(2) } ?? false
        if node != nil, let handle, front || slept, slept || !justTold {
            lastRebind = now
            let before = waking
            waking = Task {
                await before?.value
                await Self.bounded(seconds: 2) {
                    let rc = FaroTsnetWoke(handle, slept ? 1 : 0)
                    if rc != 0 { Logger(subsystem: "faro.tailscale", category: "controller").debug("woke: \(rc, privacy: .public)") }
                }
            }
        }
        await waking?.value
    }

    /// This iPhone was removed from Faro: sign its node out (best effort, a
    /// few seconds at most), stop it, and delete its state, so the phone no
    /// longer holds a key to the person's tailnet.
    func logout() async {
        if let loggingOut {
            await loggingOut.value
            return
        }
        identityRevision &+= 1
        let removal = Task { await self.removeIdentity() }
        loggingOut = removal
        await removal.value
    }

    private func removeIdentity() async {
        defer { loggingOut = nil }
        if let node, snapshot.state == .running {
            let client = LocalAPIClient(localNode: node, logger: logSink)
            await Self.bounded(seconds: 5) {
                do {
                    try await client.resetAuth()
                } catch {
                    Logger(subsystem: "faro.tailscale", category: "controller").error("resetAuth: \(describeTailscaleError(error), privacy: .public)")
                }
            }
        }
        await stop()
        if let dir = try? Self.stateDirectory() {
            do {
                try FileManager.default.removeItem(at: dir)
            } catch {
                log.error("removing Tailscale state: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Runs `work` but returns after `seconds` even if it has not finished.
    private static func bounded(seconds: Double, _ work: @escaping @Sendable () async -> Void) async {
        let once = OSAllocatedUnfairLock(initialState: false)
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let finish: @Sendable () -> Void = {
                if once.withLock({ done in
                    defer { done = true }
                    return !done
                }) { cont.resume() }
            }
            Task.detached {
                await work()
                finish()
            }
            Task.detached {
                try? await Task.sleep(for: .seconds(seconds))
                finish()
            }
        }
    }

    // MARK: - internals

    private func startNode(_ opts: StartOptions) async throws {
        let dir = try Self.stateDirectory()
        let sink = FaroLogSink(verbose: opts.verbose)
        let config = Configuration(
            hostName: opts.hostname,
            path: dir.path,
            authKey: opts.authKey,
            controlURL: opts.controlURL ?? kDefaultControlURL,
            ephemeral: false)
        update(TailnetSnapshot(state: .starting, hostname: opts.hostname))
        let newNode: TailscaleNode
        do {
            newNode = try TailscaleNode(config: config, logger: sink)
        } catch {
            let msg = describeTailscaleError(error)
            update(TailnetSnapshot(state: .error, message: msg))
            throw FaroTailscaleError.tailscale(msg)
        }
        generation += 1
        let gen = generation
        node = newNode
        let newHandle = await newNode.tailscale
        guard gen == generation, node === newNode else { throw FaroTailscaleError.stopped }
        handle = newHandle
        // A node that starts now has not slept.
        lastAlive = ContinuousClock.now
        lastBeat = ContinuousClock.now
        lastWallBeat = CFAbsoluteTimeGetCurrent()
        sawSuspension = false
        pathChangedWhileAway = false
        foregroundGate.noteReset(wall: lastWallBeat)
        foregroundGate.notePath(online: pathOnline, changedWhileAway: false)
        logSink = sink
        // The SDK consumes an enrollment key only on first start. A recovery must
        // use the identity on disk and must never keep or replay that enrollment key.
        options = StartOptions(hostname: opts.hostname, authKey: nil, controlURL: opts.controlURL, verbose: opts.verbose)
        needsLoginSince = nil
        kickedLogin = false
        startMonitor(generation: gen)

        // up() blocks (in a detached task inside TailscaleKit) until the node
        // is Running, or fails on a backend error (e.g. an invalid auth key).
        upTask = Task { [weak self] in
            do {
                try await newNode.up()
                await self?.upFinished(generation: gen, error: nil)
            } catch {
                await self?.upFinished(generation: gen, error: error)
            }
        }
        beatTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { return }
                await self.recordBeat(generation: gen)
            }
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let interval = await self.pollOnce(generation: gen)
                guard let interval else { return }
                try? await Task.sleep(for: interval)
            }
        }
    }

    private func startMonitor(generation gen: Int) {
        pathMonitor?.cancel()
        lastPathSignature = nil
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            // Track the primary active route interface (`first`) so background awdl0/utun
            // companion toggles do not spuriously reset live Wi-Fi or cellular sockets.
            let primary = path.availableInterfaces.first.map { "\($0.type):\($0.name)" } ?? "none"
            let sig = "\(online ? "1" : "0")|\(primary)"
            Task { await self?.pathUpdated(generation: gen, online: online, signature: sig) }
        }
        monitor.start(queue: pathQueue)
    }

    private func pathUpdated(generation gen: Int, online: Bool, signature: String) async {
        guard gen == generation, node != nil else { return }
        guard let previous = lastPathSignature else {
            lastPathSignature = signature
            pathOnline = online
            foregroundGate.notePath(online: online, changedWhileAway: false)
            return
        }
        guard signature != previous else { return }
        pathRevision &+= 1
        let revision = pathRevision
        lastPathSignature = signature
        pathOnline = online
        guard inForeground, let cycle = foregroundGate.activeCycle else {
            pathChangedWhileAway = true
            foregroundGate.notePath(online: online, changedWhileAway: true)
            return
        }
        foregroundGate.notePath(online: online, changedWhileAway: false)
        for f in forwarders.values { f.resetConnections() }
        if online {
            await woke(front: true, forceReset: true)
            await refresh()
        }
        // Another path or node can take over while the actor waits for the rebind.
        guard gen == generation, revision == pathRevision, foregroundGate.activeCycle == cycle else { return }
        emit(.networkChanged(online: online, changed: true))
    }

    /// Returns the next poll interval, or nil when this generation is over.
    private func pollOnce(generation gen: Int) async -> Duration? {
        guard gen == generation, node != nil else { return nil }
        // The beat: a long gap since the last one is a sleep the node must hear about.
        await woke(front: false)
        await refresh()
        guard gen == generation else { return nil }
        // …and on every beat it looks at its interfaces: its own watch of them may not have survived a sleep, and a
        // node that saw them down would stay paused with nothing to wake it.
        if snapshot.state == .running, let handle {
            Task.detached { _ = FaroTsnetPoll(handle) }
        }
        return snapshot.state == .running ? .seconds(5) : .seconds(1)
    }

    private func upFinished(generation gen: Int, error: Error?) async {
        guard gen == generation else { return } // stopped meanwhile
        if let error {
            let msg = describeTailscaleError(error)
            log.error("up: \(msg, privacy: .public)")
            update(TailnetSnapshot(state: .error, hostname: options?.hostname, message: msg))
        } else {
            await refresh()
        }
    }

    private func refresh() async {
        guard let node else { return }
        let gen = generation
        let data: Data
        do {
            data = try await node.statusJSON()
        } catch {
            log.debug("statusJSON: \(describeTailscaleError(error), privacy: .public)")
            return
        }
        guard gen == generation else { return }
        guard let st = try? JSONDecoder().decode(IPNStatus.self, from: data) else {
            log.error("could not decode status JSON")
            return
        }
        if snapshot.state == .error && st.BackendState != "Running" {
            return // keep the error visible until a stop()/start()
        }
        let requested = options?.hostname
        var next = TailnetSnapshot(state: .starting, hostname: requested)
        switch st.BackendState {
        case "Running":
            let ips = st.TailscaleIPs ?? []
            guard !ips.isEmpty else { break }
            let dns = st.Self?.DNSName.map { $0.hasSuffix(".") ? String($0.dropLast()) : $0 }
            var host = requested
            if let dns, let first = dns.split(separator: ".").first, !first.isEmpty {
                host = String(first)
            } else if let h = st.Self?.HostName, !h.isEmpty {
                host = h
            }
            next = TailnetSnapshot(state: .running, ips: ips, dnsName: dns, hostname: host)
        case "NeedsLogin":
            if let url = st.AuthURL, !url.isEmpty {
                next = TailnetSnapshot(state: .needsLogin, authURL: url, hostname: requested)
            }
            await kickLoginIfStuck(hasURL: !(st.AuthURL ?? "").isEmpty)
        case "NeedsMachineAuth":
            next = TailnetSnapshot(state: .needsMachineAuth, hostname: requested,
                                   message: "this device must be approved in the Tailscale admin console")
        case "InUseOtherUser":
            next = TailnetSnapshot(state: .error, hostname: requested, message: "Tailscale is in use by another user")
        default:
            break // NoState, Starting, Stopped: transitional
        }
        if st.BackendState != "NeedsLogin" {
            needsLoginSince = nil
            kickedLogin = false
        }
        guard gen == generation else { return }
        update(next)
    }

    /// tsnet requests an auth URL itself at startup; after a later logout or
    /// key expiry nobody does, so ask for one if none shows up.
    private func kickLoginIfStuck(hasURL: Bool) async {
        guard !hasURL, !kickedLogin, let node else { return }
        guard let since = needsLoginSince else {
            needsLoginSince = Date()
            return
        }
        guard Date().timeIntervalSince(since) > 8 else { return }
        kickedLogin = true
        log.info("no auth URL yet; requesting interactive login")
        do {
            try await LocalAPIClient(localNode: node, logger: logSink).startLoginInteractive()
        } catch {
            log.error("startLoginInteractive: \(describeTailscaleError(error), privacy: .public)")
        }
    }

    private func update(_ next: TailnetSnapshot) {
        let changed = next != snapshot
        snapshot = next
        // Keep the dial gate in sync (read synchronously by forwarders).
        gate.set(handle: handle, running: handle != nil && next.state == .running)
        if changed {
            emit(.status(next))
        }
        if let settled = settledResult() {
            let ws = waiters
            waiters.removeAll()
            for w in ws { w.resume(with: settled) }
        }
    }

    private func settledResult() -> Result<TailnetSnapshot, Error>? {
        switch snapshot.state {
        case .running, .needsMachineAuth:
            return .success(snapshot)
        case .needsLogin where snapshot.authURL != nil:
            return .success(snapshot)
        case .error:
            return .failure(FaroTailscaleError.tailscale(snapshot.message ?? "Tailscale error"))
        default:
            return nil
        }
    }

    private func timeoutWaiters(generation gen: Int) {
        guard gen == generation, !waiters.isEmpty else { return }
        failWaiters(FaroTailscaleError.timeout(snapshot.state))
    }

    private func failWaiters(_ error: Error) {
        let ws = waiters
        waiters.removeAll()
        for w in ws { w.resume(throwing: error) }
    }

    private func forwarderDied(key: String, message: String) {
        guard let f = forwarders[key], !f.isListening else { return }
        forwarders[key] = nil
        f.stop()
        log.error("\(message, privacy: .public)")
        emit(.forwarderClosed(host: f.remoteHost, port: f.remotePort, localPort: f.localPort, message: message))
    }

    /// <Application Support>/FaroTailscale, excluded from backups (the node
    /// key must not be restored onto another device).
    static func stateDirectory() throws -> URL {
        let fm = FileManager.default
        let base = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var dir = base.appendingPathComponent("FaroTailscale", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dir.setResourceValues(values)
        return dir
    }
}
