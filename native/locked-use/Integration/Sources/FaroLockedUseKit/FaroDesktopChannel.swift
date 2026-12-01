import Darwin
import Foundation

/// Private rendezvous between the signed Faro desktop and its native engine.
/// The browser/server bridge carries only the random rendezvous and runtime
/// identities. macOS verifies the real desktop process on the connected socket;
/// no token supplied through model arguments can stand in for that identity.
public final class FaroDesktopChannel: @unchecked Sendable {
    public struct Endpoint: Codable, Sendable {
        public let path: String
        public let challenge: String
        public let pid: Int32
    }
    private struct Request: Decodable {
        let version: Int
        let id: String
        let operation: String
        let challenge: String
        let runId: String?
        let conversationId: String?
    }
    private struct Reply: Encodable {
        let version = 1
        let id: String
        let ok: Bool
        let error: String?
    }
    public let endpoint: Endpoint
    private let directory: String
    private let listener: Int32
    private let queue = DispatchQueue(label: "com.faro.locked-use.desktop")
    private let mutex = NSLock()
    private let requirement: String
    private let onStop: @Sendable () -> Void
    private var acceptSource: DispatchSourceRead?
    private var readSource: DispatchSourceRead?
    private var timer: DispatchSourceTimer?
    private var descriptor: Int32 = -1
    private var identity: LockedUsePeerIdentity?
    private var decoder = LockedUseIPCFrame()
    private var grant: FaroTaskGrant?
    private var connection: LockedUseConnection?
    private var inFlight = false
    private var stopped = false

    public init(onStop: @escaping @Sendable () -> Void) throws {
        let own = try LockedUseSigningIdentity.current()
        guard own.signingIdentifier == "com.faro.macctl", let team = own.teamIdentifier else {
            throw LockedUseClientApprovals.Failure.unapproved
        }
        requirement = "identifier \"com.faro.desktop\" and anchor apple generic and certificate leaf[subject.OU] = \"\(team)\""
        self.onStop = onStop
        var template = Array("/tmp/faro-pa-\(geteuid())-XXXXXX".utf8CString)
        guard let name = mkdtemp(&template) else { throw POSIXError(.EIO) }
        directory = String(cString: name)
        endpoint = Endpoint(path: directory + "/socket", challenge: UUID().uuidString, pid: getpid())
        listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { rmdir(directory); throw POSIXError(.EIO) }
        do {
            try LockedUseIPCSocket.configure(listener)
            var address = try LockedUseIPCSocket.address(path: endpoint.path)
            let bound = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
            }
            guard bound == 0, chmod(endpoint.path, 0o600) == 0, listen(listener, 1) == 0 else { throw POSIXError(.EIO) }
        } catch {
            Darwin.close(listener); unlink(endpoint.path); rmdir(directory); throw error
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: listener, queue: queue)
        source.setEventHandler { [weak self] in self?.acceptDesktop() }
        acceptSource = source; source.resume()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 0.2, repeating: .milliseconds(200))
        timer.setEventHandler { [weak self] in self?.checkExpiry() }
        self.timer = timer; timer.resume()
    }

    deinit {
        timer?.cancel(); acceptSource?.cancel(); readSource?.cancel()
        connection?.end(disconnecting: true)
        if descriptor >= 0 { Darwin.close(descriptor) }
        Darwin.close(listener); unlink(endpoint.path); rmdir(directory)
    }

    private func acceptDesktop() {
        let candidate = accept(listener, nil, nil)
        guard candidate >= 0 else { return }
        do {
            try LockedUseIPCSocket.configure(candidate)
            let peer = try LockedUsePeerIdentity.verified(socket: candidate, requirement: requirement)
            guard peer.userID == geteuid(), peer.hardenedRuntime, !peer.permitsCodeInjection,
                  peer.auditSessionID == LockedUseSession.current().auditSessionID,
                  descriptor < 0, !stopped else { throw LockedUseClientApprovals.Failure.unapproved }
            descriptor = candidate; identity = peer
            let source = DispatchSource.makeReadSource(fileDescriptor: candidate, queue: queue)
            source.setEventHandler { [weak self] in self?.readDesktop() }
            readSource = source; source.resume()
        } catch { Darwin.close(candidate) }
    }

    private func readDesktop() {
        guard descriptor >= 0 else { return }
        do {
            guard let identity else { throw LockedUseClientApprovals.Failure.unapproved }
            _ = try identity.revalidated(socket: descriptor)
            var bytes = [UInt8](repeating: 0, count: 4096)
            let count = Darwin.read(descriptor, &bytes, bytes.count)
            if count < 0 && [EAGAIN, EWOULDBLOCK, EINTR].contains(errno) { return }
            guard count > 0 else { throw LockedUseIPCFrame.Failure.truncated }
            for frame in try decoder.append(Data(bytes.prefix(count))) {
                let request = try JSONDecoder().decode(Request.self, from: frame)
                guard request.version == 1, request.challenge == endpoint.challenge,
                      FaroTaskGrant.validID(request.id) else { throw LockedUseIPCFrame.Failure.malformed }
                let failure: String?
                do { try handle(request); failure = nil }
                catch { failure = String(describing: error) }
                try LockedUseIPCSocket.writeAll(try LockedUseIPCFrame.encode(Reply(id: request.id, ok: failure == nil, error: failure)), descriptor: descriptor)
            }
        } catch { disconnect() }
    }

    private func handle(_ request: Request) throws {
        if request.operation == "revoke" {
            mutex.lock()
            let matches = grant?.runID == request.runId && grant?.conversationID == request.conversationId
            mutex.unlock()
            if matches { revoke() }
            return
        }
        guard request.operation == "grant", let run = request.runId, let conversation = request.conversationId else {
            throw LockedUseIPCFrame.Failure.malformed
        }
        mutex.lock(); defer { mutex.unlock() }
        guard !stopped else { throw FaroTaskGrant.Failure.missing }
        let now = ProcessInfo.processInfo.systemUptime
        if var old = grant, old.runID == run, old.conversationID == conversation {
            try old.renew(runID: run, conversationID: conversation, now: now)
            grant = old
        } else {
            guard !inFlight, connection?.isLeased != true else { throw FaroTaskGrant.Failure.busy }
            connection?.end(disconnecting: true)
            grant = try FaroTaskGrant(runID: run, conversationID: conversation, now: now)
            connection = LockedUseConnection(clientSocket: descriptor, onStop: onStop)
        }
    }

    private func checkExpiry() {
        mutex.lock()
        let expired = grant.map { ProcessInfo.processInfo.systemUptime >= $0.expiresAt } ?? false
        mutex.unlock()
        if expired { revoke() }
    }

    private func revoke() {
        mutex.lock(); let connection = connection; let hadScope = grant != nil; grant = nil; mutex.unlock()
        if hadScope { onStop() }
        connection?.end(disconnecting: true)
    }

    private func disconnect() {
        mutex.lock(); stopped = true; mutex.unlock()
        revoke()
        readSource?.cancel(); readSource = nil
        if descriptor >= 0 { Darwin.close(descriptor); descriptor = -1 }
    }

    /// Called inside the native engine's serial dispatch, around the complete
    /// async action. A separate thread handles expiry/disconnect while it runs.
    public func begin(runID: String, conversationID: String, validation: Bool = false) throws {
        try begin(runID: runID, conversationID: conversationID, validation: validation, existingLeaseOnly: false)
    }

    private func begin(runID: String, conversationID: String, validation: Bool, existingLeaseOnly: Bool) throws {
        let active: LockedUseConnection
        mutex.lock()
        do {
            guard !stopped, !inFlight, let grant, let connection else { throw FaroTaskGrant.Failure.missing }
            try grant.check(runID: runID, conversationID: conversationID, now: ProcessInfo.processInfo.systemUptime)
            active = connection
            inFlight = true
        } catch { mutex.unlock(); throw error }
        mutex.unlock()
        do { try active.beginAction(validation: validation, existingLeaseOnly: existingLeaseOnly) }
        catch { finish(); throw error }
    }

    public func validate() throws {
        mutex.lock()
        let current = grant; let connection = connection; let stopped = stopped
        mutex.unlock()
        guard !stopped, let current else { throw FaroTaskGrant.Failure.missing }
        try current.check(runID: current.runID, conversationID: current.conversationID, now: ProcessInfo.processInfo.systemUptime)
        if let connection, connection.isLeased { try connection.validateAction() }
        else { try LockedUseActionScope.validate(requireBroker: true) }
    }

    public func finish() {
        mutex.lock(); let connection = connection; inFlight = false; mutex.unlock()
        connection?.endAction()
    }

    public func beginView(conversationID: String) throws {
        mutex.lock(); let run = grant?.runID; let conversation = grant?.conversationID; mutex.unlock()
        guard conversation == conversationID, let run else { throw FaroTaskGrant.Failure.wrongRun }
        try begin(runID: run, conversationID: conversationID, validation: false, existingLeaseOnly: true)
    }

    public func end(runID: String) {
        mutex.lock(); let matches = grant?.runID == runID; mutex.unlock()
        if matches { revoke() }
    }

    /// Only the fixed native setup probe records evidence. A renderer/model
    /// cannot submit a success flag, component hash, screenshot or target app.
    public func recordNativeValidation(manual: Bool) throws {
        try validate()
        mutex.lock(); let current = connection; mutex.unlock()
        guard let current else { throw FaroTaskGrant.Failure.missing }
        try current.recordValidation(manual: manual)
    }

    public func endValidationLease() {
        mutex.lock(); let current = connection; mutex.unlock()
        current?.end()
    }

    public var isLeased: Bool {
        mutex.lock(); defer { mutex.unlock() }
        return connection?.isLeased == true
    }
}
