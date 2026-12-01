import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CONTROL, psShowsEnvironments, startedWith } from './support/ps.ts'

// The tests that prove a connector's keys are not in its environment (conector-claves, proton-setup) first ask whether
// ps shows environments on this Mac at all, and skip when it does not. A slow answer must not pass for «it does not».

test('the environment probe skips only when ps lists the control without its environment, and fails when ps never lists it', { skip: process.platform !== 'darwin' }, async () => {
  // ps that never lists the control (a loaded Mac, a control that did not start): a failure that says so, not a skip.
  await assert.rejects(psShowsEnvironments('PROBE_MARKER', 'probe_marker_value', () => '', 300), /ps to list the control process/)
  // Listed with its arguments and nothing else: this Mac does not show environments.
  assert.equal(await psShowsEnvironments('PROBE_MARKER', 'probe_marker_value', () => `node -e ${CONTROL}`), false)
  // Listed before it started (its parent's arguments, no marker yet), then as itself: the answer is the later one.
  let reads = 0
  assert.equal(await psShowsEnvironments('PROBE_MARKER', 'probe_marker_value', (pid) => (++reads < 3 ? 'node --test' : startedWith(pid))), true)
})
