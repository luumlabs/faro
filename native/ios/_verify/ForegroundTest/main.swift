import Dispatch
import Foundation

// Two foreground cycles overlap when the first wake is suspended as iOS backgrounds the app again.
let gate = ForegroundGate(initialForeground: false)
gate.noteBeat(suspended: true, wall: CFAbsoluteTimeGetCurrent())
let first = gate.prepareForeground(wallGapLimit: 60)
precondition(first.changed && first.suspended)
let duplicate = gate.prepareForeground(wallGapLimit: 60)
precondition(!duplicate.changed && duplicate.cycle == first.cycle)
gate.enterBackground()
gate.notePath(online: false, changedWhileAway: true)
gate.notePath(online: true, changedWhileAway: true)
let second = gate.prepareForeground(wallGapLimit: 60)
precondition(second.suspended && second.online && second.cycle != first.cycle)
precondition(gate.activeCycle == second.cycle)

let entered = DispatchSemaphore(value: 0)
let dial = DispatchSemaphore(value: 0)
Task.detached {
    entered.signal()
    await gate.waitIfWakePending()
    dial.signal()
}
precondition(entered.wait(timeout: .now() + 2) == .success)
precondition(!gate.finishWake(for: first.cycle))
precondition(dial.wait(timeout: .now() + .milliseconds(75)) == .timedOut,
             "A previous wake let a dial through before the active cycle finished")
precondition(gate.finishWake(for: second.cycle))
precondition(dial.wait(timeout: .now() + 2) == .success)

// Node teardown releases waiting background and foreground requests even without a lifecycle callback.
gate.enterBackground()
gate.noteBeat(suspended: true, wall: CFAbsoluteTimeGetCurrent())
_ = gate.prepareForeground(wallGapLimit: 60)
precondition(gate.finishWake(for: nil))
Task.detached {
    await gate.waitIfWakePending()
    dial.signal()
}
precondition(dial.wait(timeout: .now() + 2) == .success)
print("PASS foreground gate: duplicate events, overlapping wakes, network changes, and stopped node")
