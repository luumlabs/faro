// The interface in English (FARO_LANG=en before anything loads: the language is fixed when the modules evaluate).
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.FARO_LANG = 'en'

test('what a pending step waits for is worded in English: no Spanish label rides in with it', async () => {
  const { progressView } = await import('../src/components/chat/work.ts')
  const { pendingItem } = await import('../../shared/task-progress.ts')
  const pv = progressView({
    status: 'done',
    goal: 'Check the invoices',
    done: ['Read the inbox'],
    pending: [pendingItem('verify', 'Notify: Status'), pendingItem('approval', 'Save to your memory “Lupe”'), pendingItem('check', 'Send the report'), pendingItem('resume', 'Look for invoices')],
    steps: 3,
    round: 1,
    updatedAt: '2026-11-23T10:00:00.000Z',
  })!
  assert.deepEqual(pv.pending, ['Verify: Notify: Status', 'Waiting for approval: Save to your memory “Lupe”', 'Check whether it went through: Send the report', 'Pick up: Look for invoices'])
  assert.doesNotMatch(pv.pending.join(' '), /Verificar|Esperando|Comprobar|Retomar/)
})
