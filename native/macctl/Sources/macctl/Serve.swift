import AppKit
import MacCtlCore

/*
 * `macctl serve`: the resident engine. One process for the life of the Faro server, so an action costs an IPC
 * round trip (milliseconds) instead of launching a binary. Protocol, one JSON object per line:
 *
 *   in   {"id": "r1", "cmd": "state" | "act" | "open" | "apps" | "session" | "handoff" | "cancel" | "ping" | <any CLI
 *         command>, "args": {...}}
 *   out  {"id": "r1", "ok": true, "result": {...}}  or  {"id": "r1", "ok": false, "error": "...", "code": "..."}
 *   out  {"event": "cancelled" | "locked" | "unlocked" | "handback" | "hers", ...}   (unsolicited)
 *
 * Requests run one at a time on the main thread (AppKit owns the overlay there). `cancel` is handled at once on
 * the reader thread so it can stop an action in progress. The process exits when stdin closes (the server died).
 */
@MainActor
enum Serve {
    private static var queue: [(id: JSON, cmd: String, args: [String: Any])] = []
    private static var busy = false

    static func run() -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        Engine.lockPolicy = LockPolicy.parse(ProcessInfo.processInfo.environment["MACCTL_LOCK_POLICY"])
        Clipboard.giveBackOnTerm()
        Guard.start()
        Front.watch()
        ProtectedAccess.start()
        let reader = Thread { readLoop() }
        reader.name = "faro.stdin"
        reader.start()
        Writer.event("ready", [("version", .string(Commands.version)), ("pid", .int(Int(getpid())))] + Perm.report()
                         + [("locked", .bool(Guard.locked)), ("protectedAccess", ProtectedAccess.report)])
        app.run()
        exit(0)
    }

    nonisolated static func readLoop() {
        while let line = readLine(strippingNewline: true) {
            guard !line.isEmpty else { continue }
            guard let data = line.data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            else {
                Writer.line(["ok": false, "error": "invalid JSON request", "code": .string(ErrorCode.usage)])
                continue
            }
            let id: JSON = (obj["id"] as? String).map { .string($0) } ?? (obj["id"] as? NSNumber).map { .int($0.intValue) } ?? .null
            let cmd = (obj["cmd"] as? String) ?? ""
            let args = (obj["args"] as? [String: Any]) ?? [:]
            if cmd == "live_take" { Flags.shared.interrupt() }
            // Stopping must not wait behind the action it stops. A run the server stops is named: only that one stops.
            if cmd == "cancel" {
                // A session named «» names no run: like Esc, it stops what acts now.
                let named = (args["session"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                let s = Flags.shared.cancel(session: named)
                Writer.event("cancelled", [("reason", .string((args["reason"] as? String) ?? "server")), ("session", .from(s.session))])
                if s.wasCurrent { DispatchQueue.main.async { MainActor.assumeIsolated { Session.end() } } }
                Writer.line(["id": id, "ok": true, "result": ["ok": true]])
                continue
            }
            DispatchQueue.main.async { MainActor.assumeIsolated { enqueue(id: id, cmd: cmd, args: args) } }
        }
        // The server is gone: nothing should stay on screen, and a paste in flight gives her clipboard back (a secret it
        // lent stays readable by any app otherwise). Not from the main thread, which may be inside that paste, and the
        // exit does not wait for it either.
        Clipboard.giveBackNow()
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) { _exit(0) }
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                Session.end()
                Session.endHandoff()
                exit(0)
            }
        }
    }

    static func enqueue(id: JSON, cmd: String, args: [String: Any]) {
        if cmd == "live_take" { queue.insert((id, cmd, args), at: 0) }
        else { queue.append((id, cmd, args)) }
        pump()
    }

    static func pump() {
        guard !busy, !queue.isEmpty else { return }
        let next = queue.removeFirst()
        busy = true
        Task { @MainActor in
            let reply = await handle(id: next.id, cmd: next.cmd, args: next.args)
            Writer.line(reply)
            busy = false
            pump()
        }
    }

    static func handle(id: JSON, cmd: String, args: [String: Any]) async -> JSON {
        Commands.started = Date()
        Commands.timeoutSeconds = (args["timeout"] as? NSNumber)?.doubleValue ?? 30
        do {
            try ProtectedAccess.before(cmd, args: args)
            defer { ProtectedAccess.after() }
            var commandArgs = args
            commandArgs.removeValue(forKey: "_protected")
            let result = try await dispatch(cmd, Req(commandArgs))
            try ProtectedAccess.validate(afterStep: true)
            return ["id": id, "ok": true, "result": result]
        } catch let e as StepError {
            return ["id": id, "ok": false, "error": .string("step \(e.index + 1) (\(e.action)): \(e.error.message)"),
                    "code": .string(e.error.code), "step": .int(e.index), "done": .array(e.done), "info": e.error.info ?? .null]
        } catch let e as MacCtlError {
            return ["id": id, "ok": false, "error": .string(e.message), "code": .string(e.code), "info": e.info ?? .null]
        } catch {
            return ["id": id, "ok": false, "error": .string(String(describing: error)), "code": .string(ErrorCode.internalError)]
        }
    }

    static func dispatch(_ cmd: String, _ a: Req) async throws -> JSON {
        Guard.refresh()
        PrivateInput.shared.settle()
        if Session.personHasControl, !["live_capture", "live_take", "live_return", "live_input", "ping", "hello", "status", "permissions", "calendar", "handoff", "handoff_end", "config", "protected_status", "protected_end"].contains(cmd) {
            throw MacCtlError(ErrorCode.personControl, "The person has control; agent reads and actions are paused")
        }
        switch cmd {
        case "protected_validation_prepare": return try await ProtectedAccess.prepareValidation()
        case "protected_validation": return try await ProtectedAccess.validateNative(manual: false)
        case "protected_validation_manual": return try await ProtectedAccess.validateNative(manual: true)
        case "protected_status": return ProtectedAccess.status()
        case "protected_end":
            ProtectedAccess.end(a.string("session") ?? "")
            return ["ok": true]
        case "live_capture":
            if let p = a.string("lockPolicy") { Engine.lockPolicy = LockPolicy.parse(p) }
            return try await Live.capture(a)
        case "live_take": return try Live.take(a)
        case "live_return": return try Live.handBack(a)
        case "live_input":
            if let p = a.string("lockPolicy") { Engine.lockPolicy = LockPolicy.parse(p) }
            return try await Live.input(a)
        case "ping":
            return ["ok": true, "locked": .bool(Guard.locked), "personHasControl": .bool(Session.personHasControl),
                    "handoffId": .from(Session.handoffId), "userIdleSeconds": .int(Int(Guard.userIdleSeconds))]
        case "hello", "status":
            return .object([("version", .string(Commands.version))] + Perm.report() + [
                ("locked", .bool(Guard.locked)), ("lockPolicy", .string(Engine.lockPolicy.rawValue)),
                ("active", .bool(Flags.shared.active)), ("personHasControl", .bool(Session.personHasControl)),
                ("handoffId", .from(Session.handoffId)), ("handoffConversation", .from(Session.handoffConversation)),
                ("userIdleSeconds", .int(Int(Guard.userIdleSeconds))),
            ])
        case "config":
            if let p = a.string("lockPolicy") { Engine.lockPolicy = LockPolicy.parse(p) }
            if let s = a.double("idleSeconds") { Session.idleSeconds = max(3, min(120, s)) }
            return ["ok": true, "lockPolicy": .string(Engine.lockPolicy.rawValue)]
        case "session":
            switch (a.string("op") ?? "").lowercased() {
            case "end": Session.end()
            case "begin":
                try Session.checkCanAct(a.string("session"))
                Session.touch(a.string("session"), agent: a.string("agent"), app: a.string("app"), near: nil)
            default: throw MacCtlError(ErrorCode.usage, "session: op must be begin or end")
            }
            return ["ok": true]
        case "handoff":
            try Session.handoff(
                id: a.requireString("handoffId"),
                reason: a.string("reason") ?? "",
                replacing: a.string("previousHandoffId"),
                conversation: a.string("conversationId"))
            return ["ok": true]
        case "handoff_end":
            Session.endHandoff(id: a.string("handoffId"))
            return ["ok": true]
        case "describe": return try await Engine.describe(a)
        case "state": return try await Engine.state(a)
        case "act": return try await Act.run(a)
        case "open": return try await Engine.open(a)
        case "permissions":
            // Never prompts from here: the app asks once, in its own setup step. Screen Recording's answer is the one
            // this process got when it started (macOS caches it per process); the server starts a new one after a grant.
            return .object(Perm.report())
        default:
            return try await legacy(cmd, a)
        }
    }

    /// Any CLI command, with its options as JSON fields ({"cmd": "menu", "args": {"app": "Notas", "path": "Archivo>Nueva"}}).
    static func legacy(_ cmd: String, _ a: Req) async throws -> JSON {
        guard let spec = Commands.specs[cmd], cmd != "help" else {
            throw MacCtlError(ErrorCode.usage, "unknown command '\(cmd)'")
        }
        var options: [String: String] = [:]
        var flags = Set<String>()
        for (k, v) in a.raw {
            if spec.flags.contains(k) {
                if (v as? NSNumber)?.boolValue == true { flags.insert(k) }
            } else if spec.options.contains(k) {
                if let s = v as? String { options[k] = s } else if let n = v as? NSNumber { options[k] = n.stringValue }
            } else {
                throw MacCtlError(ErrorCode.usage, "\(cmd): unknown option '\(k)'")
            }
        }
        flags.remove("prompt")
        // Actions through the old commands follow the same session rules as `act`.
        if ["press", "setvalue", "focus", "menu", "click", "move", "scroll", "type", "key", "activate", "quit"].contains(cmd) {
            try Session.checkCanAct(nil)
        }
        return try await Commands.run(ParsedArgs(command: cmd, options: options, flags: flags))
    }
}
