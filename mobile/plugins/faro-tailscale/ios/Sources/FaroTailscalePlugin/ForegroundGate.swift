import Foundation
import os
#if canImport(UIKit)
import UIKit
#endif

/// Synchronizes foreground wake transitions between the main thread (UIKit scene
/// notifications) and the TailnetController actor so JS hears `foreground` in 0 ms
/// and no `connect()` call can slip past before `FaroTsnetWoke` starts.
final class ForegroundGate: Sendable {
    struct State {
        var inForeground: Bool
        var cycle: UInt64 = 0
        var backgroundAt: CFAbsoluteTime?
        var lastWallBeat = CFAbsoluteTimeGetCurrent()
        var sawSuspension = false
        var pathOnline = true
        var pathChangedWhileAway = false
        var wakePending = false
        var wakeWaiters: [CheckedContinuation<Void, Never>] = []
    }

    private let lock: OSAllocatedUnfairLock<State>

    init(initialForeground: Bool = ForegroundGate.currentForeground()) {
        self.lock = OSAllocatedUnfairLock(initialState: State(inForeground: initialForeground))
    }

    static func currentForeground() -> Bool {
        #if canImport(UIKit)
        if Thread.isMainThread {
            return MainActor.assumeIsolated { UIApplication.shared.applicationState != .background }
        }
        return DispatchQueue.main.sync {
            MainActor.assumeIsolated { UIApplication.shared.applicationState != .background }
        }
        #else
        return true
        #endif
    }

    var activeCycle: UInt64? {
        lock.withLock { $0.inForeground ? $0.cycle : nil }
    }

    func noteBeat(suspended: Bool, wall: CFAbsoluteTime) {
        lock.withLock { s in
            if suspended { s.sawSuspension = true }
            s.lastWallBeat = wall
        }
    }

    func noteReset(wall: CFAbsoluteTime) {
        lock.withLock { s in
            s.lastWallBeat = wall
            s.sawSuspension = false
            s.pathChangedWhileAway = false
        }
    }

    func notePath(online: Bool, changedWhileAway: Bool) {
        lock.withLock { s in
            s.pathOnline = online
            if changedWhileAway { s.pathChangedWhileAway = true }
        }
    }

    func enterBackground() {
        lock.withLock { s in
            if s.backgroundAt == nil { s.backgroundAt = CFAbsoluteTimeGetCurrent() }
            s.inForeground = false
        }
    }

    /// Called synchronously on the main thread when the scene enters foreground.
    /// Closes `wakePending` immediately when suspended so any concurrent `connect()`
    /// waits for `FaroTsnetWoke` even before the actor task runs.
    func prepareForeground(wallGapLimit: CFAbsoluteTime) -> (changed: Bool, suspended: Bool, online: Bool, awayMs: Int, cycle: UInt64) {
        lock.withLock { s in
            guard !s.inForeground else { return (false, false, s.pathOnline, 0, s.cycle) }
            s.inForeground = true
            s.cycle &+= 1
            let now = CFAbsoluteTimeGetCurrent()
            let away = max(0, now - (s.backgroundAt ?? now))
            s.backgroundAt = nil
            let gap = now - s.lastWallBeat >= wallGapLimit
            s.lastWallBeat = now
            let suspended = away >= 30 || s.sawSuspension || gap || s.pathChangedWhileAway
            s.sawSuspension = false
            s.pathChangedWhileAway = false
            if suspended && s.pathOnline {
                s.wakePending = true
            }
            return (true, suspended, s.pathOnline, Int(away * 1000), s.cycle)
        }
    }

    /// A stopped node releases all waiters. A lifecycle callback can only finish its own wake.
    @discardableResult
    func finishWake(for cycle: UInt64?) -> Bool {
        let waiters = lock.withLock { s -> [CheckedContinuation<Void, Never>]? in
            if let cycle, cycle != s.cycle { return nil }
            s.wakePending = false
            let ws = s.wakeWaiters
            s.wakeWaiters.removeAll()
            return ws
        }
        guard let waiters else { return false }
        for w in waiters { w.resume() }
        return true
    }

    func waitIfWakePending() async {
        let fast = lock.withLock { !$0.wakePending }
        if fast { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let resumeNow = lock.withLock { s -> Bool in
                if !s.wakePending { return true }
                s.wakeWaiters.append(cont)
                return false
            }
            if resumeNow { cont.resume() }
        }
    }
}
