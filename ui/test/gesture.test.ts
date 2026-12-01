import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GESTURE, gesture, hapticGate, IDLE, type GestureEvent, type GestureOut, type GestureState, type Where } from '../src/components/explore/gesture.ts'

/*
 * One vocabulary of gestures for every chart (docs/visual/critica.md §3.2). What a finger means decides whether the
 * page scrolls under her thumb or the chart reads, so it is proved here sample by sample, as the browser would send
 * them.
 */

type Ev = Partial<GestureEvent> & Pick<GestureEvent, 'type' | 'x' | 'y' | 't'>
function play(events: Ev[], where: Where = 'chat', from: GestureState = IDLE): { outs: (GestureOut | null)[]; state: GestureState } {
  let state = from
  const outs: (GestureOut | null)[] = []
  for (const e of events) {
    const step = gesture(state, { id: 1, pointer: 'touch', buttons: e.type === 'up' ? 0 : 1, ...e }, where)
    state = step.state
    outs.push(step.out)
  }
  return { outs, state }
}
const kinds = (outs: (GestureOut | null)[]) => outs.filter(Boolean).map((o) => o!.kind)

test('the thresholds are named once, as the critique fixed them', () => {
  assert.deepEqual(GESTURE, { slop: 6, tapMs: 260, doubleMs: 320, armMs: 320, pressMs: 450, hapticMs: 40 })
})

test('a finger that goes sideways reads, one that goes up or down leaves the page to scroll', () => {
  const sideways = play([
    { type: 'down', x: 100, y: 50, t: 0 },
    { type: 'move', x: 103, y: 51, t: 16 },
    { type: 'move', x: 110, y: 52, t: 32 },
    { type: 'move', x: 140, y: 60, t: 48 },
    { type: 'up', x: 140, y: 60, t: 64 },
  ])
  // Within the slop nothing is decided; then it reads, follows the finger, and the light goes when it lifts.
  assert.deepEqual(sideways.outs, [null, null, { kind: 'read', x: 110, y: 52 }, { kind: 'read', x: 140, y: 60 }, { kind: 'leave' }])
  assert.equal(sideways.state.mode, 'idle')
  const down = play([
    { type: 'down', x: 100, y: 50, t: 0 },
    { type: 'move', x: 102, y: 60, t: 16 },
    { type: 'move', x: 130, y: 90, t: 32 },
    { type: 'up', x: 130, y: 90, t: 48 },
  ])
  assert.deepEqual(kinds(down.outs), ['scroll'], 'once the page has it, nothing more is read, even sideways')
})

test('a tap picks; two quick taps in one place are a double one; a slow or moving touch is no tap', () => {
  const tap = play([
    { type: 'down', x: 50, y: 50, t: 0 },
    { type: 'up', x: 52, y: 51, t: 120 },
  ])
  assert.deepEqual(tap.outs, [null, { kind: 'pick', x: 52, y: 51 }])
  const double = play(
    [
      { type: 'down', x: 60, y: 50, t: 300 },
      { type: 'up', x: 61, y: 50, t: 380 },
    ],
    'chat',
    tap.state,
  )
  assert.deepEqual(double.outs[1], { kind: 'double', x: 61, y: 50 })
  // Too late, or somewhere else: just another tap.
  assert.deepEqual(play([{ type: 'down', x: 60, y: 50, t: 600 }, { type: 'up', x: 60, y: 50, t: 650 }], 'chat', tap.state).outs[1]!.kind, 'pick')
  assert.deepEqual(play([{ type: 'down', x: 140, y: 50, t: 200 }, { type: 'up', x: 140, y: 50, t: 260 }], 'chat', tap.state).outs[1]!.kind, 'pick')
  // Held longer than a tap, without moving and without the arming tick: nothing.
  assert.deepEqual(kinds(play([{ type: 'down', x: 50, y: 50, t: 0 }, { type: 'up', x: 50, y: 50, t: 300 }]).outs), [])
})

test('two fingers mark a stretch between them; lifting one settles it, and the rest of the hand does nothing', () => {
  const { outs, state } = play([
    { type: 'down', id: 1, x: 80, y: 50, t: 0 },
    { type: 'down', id: 2, x: 200, y: 60, t: 20 },
    { type: 'move', id: 2, x: 220, y: 60, t: 40 },
    { type: 'move', id: 1, x: 60, y: 50, t: 50 },
    { type: 'up', id: 1, x: 60, y: 50, t: 400 },
    { type: 'move', id: 2, x: 300, y: 60, t: 420 },
    { type: 'up', id: 2, x: 300, y: 60, t: 500 },
  ])
  assert.deepEqual(outs, [
    null,
    { kind: 'range', x0: 80, x1: 200, done: false },
    { kind: 'range', x0: 80, x1: 220, done: false },
    { kind: 'range', x0: 60, x1: 220, done: false },
    { kind: 'range', x0: 60, x1: 220, done: true },
    null,
    null,
  ])
  assert.equal(state.mode, 'idle')
})

test('inside a deck strip a quick swipe is the strip\'s; a held finger reads; two fingers are never a stretch', () => {
  const swipe = play(
    [
      { type: 'down', x: 100, y: 50, t: 0 },
      { type: 'move', x: 130, y: 50, t: 40 },
      { type: 'move', x: 200, y: 50, t: 80 },
    ],
    'deck',
  )
  assert.deepEqual(kinds(swipe.outs), ['scroll'], 'a sideways swipe in a deck never scrubs')
  const held = play(
    [
      { type: 'down', x: 100, y: 50, t: 0 },
      { type: 'tick', x: 100, y: 50, t: GESTURE.armMs },
      { type: 'move', x: 130, y: 50, t: 400 },
      { type: 'up', x: 130, y: 50, t: 500 },
    ],
    'deck',
  )
  assert.deepEqual(held.outs, [null, { kind: 'read', x: 100, y: 50 }, { kind: 'read', x: 130, y: 50 }, { kind: 'leave' }])
  // A held finger that then moves (no tick came) is armed by the time it moves.
  assert.deepEqual(kinds(play([{ type: 'down', x: 100, y: 50, t: 0 }, { type: 'move', x: 140, y: 50, t: 340 }], 'deck').outs), ['read'])
  // The tick Explore sends is the down's moment plus armMs, at any moment: 1800.003 + 320 − 1800.003 is 319.9999999999998
  // in doubles, and a finger held still there must still light.
  for (const t of [1800.003, 3900.123, 130870.507]) {
    const tick = play([{ type: 'down', x: 100, y: 50, t }, { type: 'tick', x: 100, y: 50, t: t + GESTURE.armMs }], 'chat')
    assert.deepEqual(tick.outs, [null, { kind: 'read', x: 100, y: 50 }], `held from ${t}`)
    assert.deepEqual(kinds(play([{ type: 'down', x: 100, y: 50, t }, { type: 'move', x: 100, y: 51, t: t + GESTURE.armMs }], 'chat').outs), ['read'], `moved at the arming moment from ${t}`)
  }
  // Too early, the tick does nothing.
  assert.deepEqual(play([{ type: 'down', x: 100, y: 50, t: 0 }, { type: 'tick', x: 100, y: 50, t: 100 }], 'deck').outs, [null, null])
  const two = play(
    [
      { type: 'down', id: 1, x: 80, y: 50, t: 0 },
      { type: 'down', id: 2, x: 200, y: 50, t: 20 },
    ],
    'deck',
  )
  assert.deepEqual(kinds(two.outs), [])
})

test('the mouse: hovering reads, a click picks, a drag past the slop marks a stretch, leaving lets go', () => {
  const m = (e: Ev): Ev => ({ pointer: 'mouse', buttons: 0, ...e })
  let state: GestureState = IDLE
  const run = (e: Ev) => {
    const step = gesture(state, { id: 1, pointer: 'mouse', buttons: 0, ...m(e) } as GestureEvent, 'chat')
    state = step.state
    return step.out
  }
  assert.deepEqual(run({ type: 'move', x: 10, y: 5, t: 0 }), { kind: 'read', x: 10, y: 5 })
  assert.deepEqual(run({ type: 'down', x: 10, y: 5, t: 10, buttons: 1 }), { kind: 'read', x: 10, y: 5 })
  assert.deepEqual(run({ type: 'move', x: 13, y: 5, t: 20, buttons: 1 }), { kind: 'read', x: 13, y: 5 }, 'inside the slop the light just follows')
  assert.deepEqual(run({ type: 'move', x: 40, y: 9, t: 30, buttons: 1 }), { kind: 'range', x0: 10, x1: 40, done: false })
  assert.deepEqual(run({ type: 'leave', x: 400, y: 9, t: 35, buttons: 1 }), null, 'a captured drag does not end by leaving')
  assert.deepEqual(run({ type: 'up', x: 60, y: 9, t: 40 }), { kind: 'range', x0: 10, x1: 60, done: true })
  // A long press without moving is still a click (a cursor is exact).
  run({ type: 'down', x: 70, y: 5, t: 1000, buttons: 1 })
  assert.deepEqual(run({ type: 'up', x: 70, y: 5, t: 1900 }), { kind: 'pick', x: 70, y: 5 })
  run({ type: 'down', x: 71, y: 5, t: 2000, buttons: 1 })
  assert.deepEqual(run({ type: 'up', x: 71, y: 5, t: 2050 }), { kind: 'double', x: 71, y: 5 })
  assert.deepEqual(run({ type: 'leave', x: 900, y: 5, t: 2100 }), { kind: 'leave' })
  // A button held from outside the chart is someone else's drag; the right button is not ours.
  assert.equal(run({ type: 'move', x: 20, y: 5, t: 3000, buttons: 1 }), null)
  assert.equal(run({ type: 'down', x: 20, y: 5, t: 3100, buttons: 2 }), null)
})

test('a pen above the glass lights like a cursor; on the glass it is a finger', () => {
  let state: GestureState = IDLE
  const run = (e: Ev) => {
    const step = gesture(state, { id: 3, pointer: 'pen', buttons: 0, ...e } as GestureEvent, 'chat')
    state = step.state
    return step.out
  }
  assert.deepEqual(run({ type: 'move', x: 30, y: 10, t: 0 }), { kind: 'read', x: 30, y: 10 })
  assert.equal(run({ type: 'down', x: 30, y: 10, t: 10, buttons: 1 }), null, 'touching down is undecided, like a finger')
  assert.deepEqual(run({ type: 'up', x: 30, y: 10, t: 90 }), { kind: 'pick', x: 30, y: 10 })
  assert.equal(run({ type: 'leave', x: 30, y: 10, t: 95 }), null, 'lifted, it had nothing lit')
  assert.deepEqual(run({ type: 'move', x: 34, y: 12, t: 100 }), { kind: 'read', x: 34, y: 12 }, 'above the glass again, it lights')
  assert.deepEqual(run({ type: 'leave', x: 34, y: 12, t: 110 }), { kind: 'leave' })
})

test('when the browser takes the gesture, what was being read goes', () => {
  const { outs } = play([
    { type: 'down', x: 100, y: 50, t: 0 },
    { type: 'move', x: 120, y: 50, t: 16 },
    { type: 'cancel', x: 120, y: 50, t: 32 },
  ])
  assert.deepEqual(kinds(outs), ['read', 'leave'])
})

test('the hand feels each new datum once, never more than 25 times a second, and the one it stops on', () => {
  const gate = hapticGate()
  assert.equal(gate(1, 0), true)
  assert.equal(gate(1, 100), false, 'the same datum again: nothing')
  assert.equal(gate(2, 110), true)
  assert.equal(gate(3, 120), false, 'too soon after the last')
  assert.equal(gate(3, 150), true, 'the one skipped too fast is still felt when the finger stays on it')
  const slow = hapticGate(100)
  slow(1, 0)
  assert.equal(slow(2, 50), false)
  assert.equal(slow(2, 100), true)
})
