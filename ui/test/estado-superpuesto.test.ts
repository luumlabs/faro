import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { OVERLAID, overlayLive } from '../src/api/state-overlay.ts'

/*
 * /api/state is built before the events that follow it, and reaches the phone after some of them (A171): what the
 * socket delivered while it was on its way is laid over it, in order.
 */
const plain = (a: any) => a
const quiet = (c: string) => c.startsWith('vigia:')
const none = { approvals: [], running: {}, control: {} }

test('an approval, a run and a «Te toca» that arrived while the snapshot was on its way are not lost', () => {
  const out = overlayLive(none, [
    { type: 'approval.created', approval: { id: 'apr1' } },
    { type: 'run.started', conversationId: 'c1', agentId: 'a1' },
    { type: 'browser.control', sessionKey: 'c1', holder: 'person', reason: 'handoff' },
  ], plain, quiet)
  assert.deepEqual(out.approvals.map((a) => a.id), ['apr1'])
  assert.deepEqual(out.running, { c1: 'a1' })
  assert.deepEqual(Object.keys(out.control), ['c1'])
})

test('what ended meanwhile stays ended: a finished run, a decided approval, a handback', () => {
  const out = overlayLive(
    { approvals: [{ id: 'apr1' }, { id: 'apr2' }], running: { c1: 'a1' }, control: { c1: { reason: 'handoff' } as any } },
    [{ type: 'run.finished', conversationId: 'c1' }, { type: 'approval.decided', approval: { id: 'apr1' } }, { type: 'browser.control', sessionKey: 'c1', holder: 'agent' }],
    plain,
    quiet,
  )
  assert.deepEqual(out.approvals.map((a) => a.id), ['apr2'])
  assert.deepEqual(out.running, {})
  assert.deepEqual(out.control, {})
})

test('events are applied in the order they came, and a background run is never shown', () => {
  const out = overlayLive(none, [
    { type: 'approval.created', approval: { id: 'x' } },
    { type: 'approval.decided', approval: { id: 'x' } },
    { type: 'run.started', conversationId: 'vigia:1', agentId: 'a' },
  ], plain, quiet)
  assert.deepEqual(out.approvals, [])
  assert.deepEqual(out.running, {})
})

test('the store keeps those events while a snapshot is in flight and lays them over it', () => {
  const src = readFileSync(new URL('../src/api/store.ts', import.meta.url), 'utf8')
  const refresh = src.slice(src.indexOf('export async function refreshState()'), src.indexOf('/**\n * Conversations whose first load'))
  assert.match(refresh, /inFlight\.add\(journal\)/)
  assert.match(refresh, /overlayLive\(/)
  assert.match(refresh, /approvals: over\.approvals/)
  assert.match(src, /if \(inFlight\.size && OVERLAID\.has\(e\.type\)\) for \(const j of inFlight\) j\.push\(e\)/)
  for (const t of ['approval.created', 'approval.decided', 'run.started', 'run.finished', 'browser.control']) assert.ok(OVERLAID.has(t), t)
})

test('a card that changed while it waits (a forget: its step still carries what she forgot) is shown as it is now, and a decided one does not come back (A122)', () => {
  const out = overlayLive(
    { approvals: [{ id: 'apr1', title: 'Escribir a Ana', always: { offered: true } } as any], running: {}, control: {} },
    [
      { type: 'approval.updated', approval: { id: 'apr1', status: 'pending', title: 'Una acción sobre algo que pediste olvidar', carriesForgotten: true } },
      { type: 'approval.updated', approval: { id: 'gone', status: 'pending', title: 'x' } },
      { type: 'approval.updated', approval: { id: 'apr1', status: 'approved', title: 'y' } },
    ],
    plain,
    quiet,
  )
  // What the event does not carry («Siempre») stays as the card had it.
  assert.deepEqual(out.approvals, [{ id: 'apr1', status: 'pending', title: 'Una acción sobre algo que pediste olvidar', carriesForgotten: true, always: { offered: true } }])
  assert.ok(OVERLAID.has('approval.updated'))
})
