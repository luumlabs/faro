import AppKit
import ApplicationServices
import CoreGraphics
import IOKit.pwr_mgt
import MacCtlCore

/*
 * The resident engine's session: while the agent drives the Mac, an overlay says so ("Faro está usando tu Mac ·
 * Esc para parar"), the Mac does not fall asleep, and Esc stops everything at once. The lock-screen guard and the
 * person's «Tomar el control» live here too.
 */

/// One JSON object per line on stdout, from any thread.
enum Writer {
    private static let lock = NSLock()
    static func line(_ json: JSON) {
        let text = json.serialized() + "\n"
        lock.lock()
        FileHandle.standardOutput.write(text.data(using: .utf8) ?? Data())
        lock.unlock()
    }

    static func event(_ name: String, _ extra: [(String, JSON)] = []) {
        line(.object([("event", .string(name))] + extra))
    }
}

// MARK: - Lock screen

@MainActor
enum Guard {
    static private(set) var locked = false

    static func start() {
        locked = screenIsLocked()
        let dnc = DistributedNotificationCenter.default()
        dnc.addObserver(forName: NSNotification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { setLocked(true) }
        }
        dnc.addObserver(forName: NSNotification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { setLocked(screenIsLocked()) }
        }
        // Fast user switching: another person's session is in front.
        let ws = NSWorkspace.shared.notificationCenter
        ws.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { setLocked(true) }
        }
        ws.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { setLocked(screenIsLocked()) }
        }
    }

    static func setLocked(_ now: Bool) {
        guard now != locked else { return }
        locked = now
        Writer.event(now ? "locked" : "unlocked")
        if now { Session.screenLocked() }
    }

    /// Notifications can arrive late or be missed. Re-read the OS at an operation boundary.
    @discardableResult
    static func refresh() -> Bool {
        setLocked(screenIsLocked())
        return locked
    }

    static func requireInteractiveSession() throws {
        try ProtectedAccess.validateGUI()
        if refresh() {
            throw MacCtlError(ErrorCode.screenLocked, "macOS has locked this session; native accessibility and input are unavailable until the session is unlocked")
        }
    }

    /// The session dictionary says whether the screen is locked (or this session is not on the console).
    static func screenIsLocked() -> Bool {
        guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        if (d["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true { return true }
        if let onConsole = d[kCGSessionOnConsoleKey as String] as? NSNumber, !onConsole.boolValue { return true }
        return false
    }

    /// Seconds since the person last touched the keyboard, mouse or trackpad (Faro's own keys and clicks are not hers).
    static var userIdleSeconds: Double {
        Presence.idle(combined: CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: UInt32.max)!))
    }
}

/// Her presence told apart from Faro's own input (MacCtlCore/PresenceClock), from any thread: Input.post notes Faro's
/// events sent to the front app, and the Esc watcher's tap notes each of hers.
enum Presence {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var clock = PresenceClock()
    private static var now: Double { ProcessInfo.processInfo.systemUptime }

    static func posted() { lock.lock(); clock.posted(at: now); lock.unlock() }
    static func saw() { lock.lock(); clock.saw(hersAt: now); lock.unlock() }
    static func idle(combined: Double) -> Double {
        lock.lock()
        defer { lock.unlock() }
        return clock.idle(combined: combined, now: now)
    }
}

// MARK: - Keep awake while acting

enum Power {
    nonisolated(unsafe) private static var assertion: IOPMAssertionID = 0
    nonisolated(unsafe) private static var held = false

    /// The Mac does not idle-sleep while the agent acts (the display may still sleep and lock).
    static func hold(_ on: Bool) {
        if on == held { return }
        if on {
            let ok = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
                OverlayText.powerReason.text as CFString, &assertion)
            held = ok == kIOReturnSuccess
        } else {
            IOPMAssertionRelease(assertion)
            held = false
        }
    }
}

// MARK: - Esc to stop

/// Watches for the person's Esc on its own thread (so it works while the main thread is busy typing) through an
/// event tap, which the Accessibility permission already allows. Esc stops the agent and is swallowed, so it does
/// not also reach the app. Faro's own key events are tagged and ignored.
final class EscWatch: @unchecked Sendable {
    static let shared = EscWatch()
    /// The tap thread is running (or starting).
    private var tapUp = false
    private var monitorUp = false
    private var lastFailure: Date?
    private var tap: CFMachPort?
    private let lock = NSLock()

    /// Called before every action. The tap needs Accessibility: when the permission arrives while this engine is
    /// already running, the next action starts it (it used to be decided once, so Esc stayed half-deaf until a
    /// restart). A tap that macOS refused is tried again at most every 30 s; meanwhile the global monitor listens.
    func ensure() {
        lock.lock()
        defer { lock.unlock() }
        if tapUp { return }
        let canTap = ProcessInfo.processInfo.environment["MACCTL_NO_ESC_TAP"] != "1" && AXIsProcessTrusted()
            && (lastFailure.map { Date().timeIntervalSince($0) > 30 } ?? true)
        guard canTap else {
            if !monitorUp {
                monitorUp = true
                DispatchQueue.main.async { MainActor.assumeIsolated { EscWatch.globalMonitorFallback() } }
            }
            return
        }
        tapUp = true
        let thread = Thread { [weak self] in self?.runTap() }
        thread.name = "faro.esc"
        thread.qualityOfService = .userInteractive
        thread.start()
    }

    private func tapFailed() {
        lock.lock()
        tapUp = false
        lastFailure = Date()
        let addMonitor = !monitorUp
        monitorUp = true
        lock.unlock()
        if addMonitor { DispatchQueue.main.async { MainActor.assumeIsolated { EscWatch.globalMonitorFallback() } } }
    }

    private func runTap() {
        // Her keys and clicks are also noted, to tell when she is at the Mac without counting Faro's own (Presence).
        let types: [CGEventType] = [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]
        let mask = types.reduce(CGEventMask(0)) { $0 | CGEventMask(1 << $1.rawValue) }
        let callback: CGEventTapCallBack = { _, type, event, _ in
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let t = EscWatch.shared.tap { CGEvent.tapEnable(tap: t, enable: true) }
                return Unmanaged.passUnretained(event)
            }
            let hers = event.getIntegerValueField(.eventSourceUserData) != Input.marker
            if hers { Presence.saw() }
            if type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 53, hers, Flags.shared.active {
                EscWatch.stop(reason: "esc")
                return nil
            }
            return Unmanaged.passUnretained(event)
        }
        guard let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                                        eventsOfInterest: mask, callback: callback, userInfo: nil)
        else {
            tapFailed()
            return
        }
        tap = t
        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
        CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
        CGEvent.tapEnable(tap: t, enable: true)
        CFRunLoopRun()
    }

    /// Without a tap: a global key monitor (sees Esc, cannot swallow it).
    @MainActor static func globalMonitorFallback() {
        NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { e in
            if e.keyCode == 53, Flags.shared.active { EscWatch.stop(reason: "esc") }
        }
    }

    /// From any thread: stop now, tell the server, take the overlay down.
    static func stop(reason: String) {
        let session = Flags.shared.cancel().session
        Writer.event("cancelled", [("reason", .string(reason)), ("session", .from(session))])
        DispatchQueue.main.async { MainActor.assumeIsolated { Session.end() } }
    }
}

// MARK: - Session

@MainActor
enum Session {
    static var current: String?
    static var agent: String?
    /// «Tomar el control»: the person has the Mac; every agent action is refused until she gives it back.
    static var personHasControl = false
    static var idleSeconds: Double = 12
    private static var idleTimer: Timer?
    private static var work = ActiveWork()

    static func beginAct(_ session: String?, agent: String?) {
        work.begin()
        touch(session, agent: agent, app: nil, near: nil)
    }

    static func finishAct() {
        work.finish()
        if Flags.shared.active { armIdleTimer() }
    }

    private static func armIdleTimer() {
        idleTimer?.invalidate()
        idleTimer = nil
        guard work.isIdle else { return }
        idleTimer = Timer.scheduledTimer(withTimeInterval: idleSeconds, repeats: false) { _ in
            MainActor.assumeIsolated { if work.isIdle { Session.end() } }
        }
    }

    static func checkCanAct(_ session: String?) throws {
        if personHasControl {
            throw MacCtlError(ErrorCode.personControl, "the person has taken control of the Mac; wait until she gives it back")
        }
        if Flags.shared.isCancelled(session) {
            throw MacCtlError(ErrorCode.cancelled, "the person stopped the agent (Esc); do not keep using the Mac in this task")
        }
        if Guard.locked, Engine.lockPolicy == .stop {
            throw MacCtlError(ErrorCode.screenLocked, "the screen is locked; nothing is operated until it is unlocked")
        }
    }

    /// An action is about to run: overlay up, keep awake, Esc armed, idle timer restarted.
    static func touch(_ session: String?, agent name: String?, app: String?, near: CGRect?) {
        if session != current || !Flags.shared.active {
            current = session
            Flags.shared.begin(session)
        } else {
            Flags.shared.clearAbort()
        }
        if let name { agent = name }
        Power.hold(true)
        EscWatch.shared.ensure()
        if !Guard.locked { Overlay.show(agent: agent, app: app, near: near) }
        armIdleTimer()
    }

    static func end() {
        idleTimer?.invalidate()
        idleTimer = nil
        Flags.shared.active = false
        Overlay.hide()
        Power.hold(false)
    }

    static func screenLocked() {
        Overlay.hide()
        if Engine.lockPolicy == .stop, Flags.shared.active { EscWatch.stop(reason: "locked") }
    }

    /// «Tomar el control» on the Mac: the agent stops, the person gets a panel with «Devolver el control».
    private(set) static var handoffId: String?
    private(set) static var handoffConversation: String?

    static func checkHandoff(_ id: String) throws {
        guard personHasControl, handoffId == id else { throw MacCtlError(ErrorCode.personControl, "This chat no longer holds the Mac") }
    }

    static func handoff(id: String, reason: String, replacing: String? = nil, conversation: String? = nil) throws {
        if personHasControl, handoffId != id, handoffId != replacing, conversation == nil || conversation != handoffConversation {
            throw MacCtlError(ErrorCode.personControl, "the person is holding the Mac for another conversation")
        }
        end()
        personHasControl = true
        handoffId = id
        handoffConversation = conversation
        Overlay.showHandoff(reason: reason) {
            guard handoffId == id else { return }
            personHasControl = false
            handoffId = nil
            handoffConversation = nil
            Writer.event("handback", [("handoffId", .string(id))])
        }
    }

    static func endHandoff(id: String? = nil) {
        if let id, handoffId != id { return }
        personHasControl = false
        handoffId = nil
        handoffConversation = nil
        Overlay.hideHandoff()
    }
}
