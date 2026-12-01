import Carbon
import CoreGraphics
import Foundation
import MacCtlCore

/// Synthetic mouse/keyboard input via CGEvent, in global screen points (origin = top-left of the
/// main display, same space as AX frames).
enum Input {
    static let hidSource = CGEventSource(stateID: .hidSystemState)
    /// Events for one app's process carry their own modifier state, never the person's held keys.
    static let privateSource = CGEventSource(stateID: .privateState)
    static var source: CGEventSource? { pidTarget == nil ? hidSource : privateSource }

    /// Every event Faro posts is tagged, so the Esc watcher never mistakes the agent's own Esc for the person's.
    static let marker: Int64 = 0x4641_524F  // "FARO"

    /// When set, events go to this process only (CGEventPostToPid): the app is not brought to the front and the
    /// person's cursor does not move.
    static var pidTarget: pid_t?
    /// The window those events are addressed to (mouse events), when known.
    static var windowTarget: CGWindowID?

    /// Keys sent to the front app go only while this holds (Engine.inForeground: that app is still in front), checked
    /// before each key (MacCtlCore/KeyGate): she clicking another app stops them there instead of typing into hers.
    static var frontGuard: (() -> Bool)?
    /// The keys of the current step (Act.keyboard starts it).
    static var gate = KeyGate()
    /// The guard stopped them, after `keysSent`.
    static var frontLost: Bool { gate.lost }
    static var keysSent: Int { gate.sent }

    private static func mayPress() -> Bool {
        gate.next(toProcess: pidTarget != nil || frontGuard == nil) { frontGuard?() ?? true }
    }

    static func post(_ e: CGEvent?) {
        guard let e else { return }
        e.setIntegerValueField(.eventSourceUserData, value: marker)
        if isMouse(e.type) { lastPosted = e.location }
        if let pid = pidTarget {
            if let w = windowTarget, isMouse(e.type) {
                e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(w))
                e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(w))
            }
            e.postToPid(pid)
        } else {
            e.post(tap: .cghidEventTap)
            // macOS counts it as input in her session: it is not her coming back (Guard.userIdleSeconds).
            Presence.posted()
        }
    }

    static func isMouse(_ t: CGEventType) -> Bool {
        [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .mouseMoved,
         .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel].contains(t)
    }

    /// Runs `body` with every event addressed to `pid` (and `window`), then restores global posting.
    static func toProcess<T>(_ pid: pid_t, window: CGWindowID? = nil, _ body: () throws -> T) rethrows -> T {
        let (p, w) = (pidTarget, windowTarget)
        pidTarget = pid
        windowTarget = window
        defer { pidTarget = p; windowTarget = w }
        return try body()
    }

    static func pause(_ ms: Int) {
        if ms > 0 { usleep(useconds_t(ms * 1000)) }
    }

    static func flags(_ m: KeyModifiers) -> CGEventFlags {
        var f: CGEventFlags = []
        if m.contains(.command) { f.insert(.maskCommand) }
        if m.contains(.shift) { f.insert(.maskShift) }
        if m.contains(.option) { f.insert(.maskAlternate) }
        if m.contains(.control) { f.insert(.maskControl) }
        if m.contains(.function) { f.insert(.maskSecondaryFn) }
        return f
    }

    static var mouseLocation: CGPoint { CGEvent(source: nil)?.location ?? .zero }

    /// Where our own last mouse event left the pointer, to tell our movement from the person's.
    private static var lastPosted: CGPoint?

    /// Runs pointer-moving input and puts the person's cursor back, so working in the background never drags it.
    ///
    /// The pointer is only restored when it is still exactly where our last event left it: if the person moved the
    /// mouse while the agent was clicking, their position wins. The warp posts no events, so no app sees a jump.
    static func preservingPointer<T>(_ body: () throws -> T) rethrows -> T {
        let start = mouseLocation
        defer {
            if let last = lastPosted, last != start, mouseLocation == last { CGWarpMouseCursorPosition(start) }
            lastPosted = nil
        }
        return try body()
    }

    // MARK: Mouse

    static func move(to p: CGPoint) {
        post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    }

    /// Press, move in small steps, release: a drag the app sees as one gesture.
    static func drag(from a: CGPoint, to b: CGPoint, steps: Int = 12) {
        move(to: a)
        pause(30)
        post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left))
        pause(60)
        let n = max(2, steps)
        for i in 1...n {
            if Flags.shared.abortRequested { break }
            let t = Double(i) / Double(n)
            let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
            post(CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left))
            pause(16)
        }
        pause(40)
        post(CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left))
    }

    enum Button: String { case left, right, middle }

    static func click(at p: CGPoint, button: Button, count: Int, modifiers: KeyModifiers) {
        let (down, up, cgButton): (CGEventType, CGEventType, CGMouseButton) = {
            switch button {
            case .left: return (.leftMouseDown, .leftMouseUp, .left)
            case .right: return (.rightMouseDown, .rightMouseUp, .right)
            case .middle: return (.otherMouseDown, .otherMouseUp, .center)
            }
        }()
        let f = flags(modifiers)
        move(to: p)
        pause(40)
        for i in 1...max(1, count) {
            for type in [down, up] {
                guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: cgButton) else { continue }
                e.setIntegerValueField(.mouseEventClickState, value: Int64(i))
                e.flags = f
                post(e)
                pause(type == down ? 25 : 0)
            }
            if i < count { pause(70) }
        }
    }

    /// Positive dy scrolls down (reveals content below); positive dx scrolls right.
    static func scroll(dx: Int, dy: Int, pixels: Bool) {
        // CGEvent wheel deltas are positive for "up"/"left", so negate. Large deltas are split
        // into steps so apps that clamp per-event deltas still move the full distance.
        let step = pixels ? 200 : 10
        var remX = dx, remY = dy
        repeat {
            let sx = max(-step, min(step, remX)), sy = max(-step, min(step, remY))
            let e = CGEvent(
                scrollWheelEvent2Source: source, units: pixels ? .pixel : .line,
                wheelCount: 2, wheel1: Int32(-sy), wheel2: Int32(-sx), wheel3: 0)
            post(e)
            remX -= sx
            remY -= sy
            pause(15)
        } while remX != 0 || remY != 0
    }

    // MARK: Keyboard

    /// Character -> (key code, needs shift) for the current keyboard layout.
    private static var layoutCache = InputLayoutCache<[Character: (UInt16, Bool)]>()
    static var layoutMap: [Character: (UInt16, Bool)] {
        guard let src = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let id = TISGetInputSourceProperty(src, kTISPropertyInputSourceID) else { return [:] }
        let key = (Unmanaged<CFString>.fromOpaque(id).takeUnretainedValue() as String) + ":" + String(LMGetKbdType())
        return layoutCache.value(for: key) { buildLayoutMap(src) }
    }

    static func buildLayoutMap(_ src: TISInputSource) -> [Character: (UInt16, Bool)] {
        var map: [Character: (UInt16, Bool)] = [:]
        guard let ptr = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData)
        else { return map }
        let data = Unmanaged<CFData>.fromOpaque(ptr).takeUnretainedValue() as Data
        let kbdType = UInt32(LMGetKbdType())
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.baseAddress else { return }
            let layout = base.assumingMemoryBound(to: UCKeyboardLayout.self)
            for shifted in [false, true] {
                let modState: UInt32 = shifted ? UInt32((shiftKey >> 8) & 0xFF) : 0
                for code in UInt16(0)..<UInt16(128) where !KeyCodes.keypadKeys.contains(code) {
                    var dead: UInt32 = 0
                    var len = 0
                    var chars = [UniChar](repeating: 0, count: 4)
                    let status = UCKeyTranslate(
                        layout, code, UInt16(kUCKeyActionDown), modState, kbdType,
                        OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, chars.count, &len, &chars)
                    guard status == noErr, len == 1, chars[0] >= 0x20, chars[0] != 0x7F,
                          let scalar = Unicode.Scalar(chars[0])
                    else { continue }
                    let ch = Character(scalar)
                    if map[ch] == nil { map[ch] = (code, shifted) }
                }
            }
        }
        return map
    }

    static func resolve(_ combo: KeyCombo) throws -> (code: UInt16, flags: CGEventFlags) {
        var f = flags(combo.modifiers)
        let code: UInt16
        switch combo.key {
        case .keyCode(let c):
            code = c
        case .character(let ch):
            if let (c, shift) = layoutMap[ch] ?? KeyCodes.ansiResolve(ch).map({ ($0.code, $0.shift) }) {
                code = c
                if shift { f.insert(.maskShift) }
            } else {
                throw MacCtlError(ErrorCode.invalidArgument, "key '\(ch)' is not on the current keyboard layout; use `type --text` instead")
            }
        }
        if KeyCodes.arrowKeys.contains(code) { f.insert(.maskNumericPad) }
        if KeyCodes.fnFlagKeys.contains(code) { f.insert(.maskSecondaryFn) }
        return (code, f)
    }

    /// Presses a combo: explicit modifier key downs, the key, then modifier ups (robust for apps
    /// that track modifier state rather than event flags). fn is conveyed via flags only, since a
    /// bare fn press can trigger the Globe-key action.
    static func press(_ combo: KeyCombo) throws {
        let (code, keyFlags) = try resolve(combo)
        guard mayPress() else { return }
        var mods = combo.modifiers
        if keyFlags.contains(.maskShift) { mods.insert(.shift) }
        let held = KeyCodes.modifierKeys.filter { mods.contains($0.0) }
        var current: CGEventFlags = []
        for (m, mcode) in held {
            current.formUnion(flags(m))
            let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(mcode), keyDown: true)
            e?.flags = current
            post(e)
            pause(8)
        }
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
            e?.flags = keyFlags.union(current)
            post(e)
            pause(down ? 12 : 8)
        }
        for (m, mcode) in held.reversed() {
            current.subtract(flags(m))
            let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(mcode), keyDown: false)
            e?.flags = current
            post(e)
            pause(8)
        }
    }

    static func pressKeyCode(_ code: UInt16) {
        guard mayPress() else { return }
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
            e?.flags = []
            post(e)
            pause(6)
        }
    }

    /// Types arbitrary Unicode (accents, emoji, CJK) independent of keyboard layout.
    static func type(_ text: String, chunk: Int, delayMs: Int) {
        for seg in TypeChunker.segments(text, graphemesPerEvent: chunk) {
            // Esc (or the server) stops typing between two characters; so does another app coming to the front.
            if Flags.shared.abortRequested { return }
            switch seg {
            case .key(let code):
                pressKeyCode(code)
                if frontLost { return }
            case .text(let s):
                guard mayPress() else { return }
                var units = Array(s.utf16)
                for down in [true, false] {
                    guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                    e.flags = []
                    e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
                    post(e)
                }
            }
            pause(delayMs)
        }
    }
}
