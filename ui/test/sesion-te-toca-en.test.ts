// The interface in English (FARO_LANG=en before anything loads: the language is fixed when the modules evaluate).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TaskProgress } from '../../shared/task-progress.ts'
import { openSessions } from './support/sesiones.ts'

process.env.FARO_LANG = 'en'

const progress = (status: TaskProgress['status']): TaskProgress => ({ status, goal: 'Check the invoices', done: ['Read the inbox'], pending: [], steps: 2, round: 1, updatedAt: '2026-11-23T10:00:00.000Z' })

test('in English too: a paused task being worked on says «Working»; one nobody works on says «Waiting for you»', async () => {
  const { said } = await openSessions(
    { running: { cnv_step: 'agt_1' }, taskProgress: { cnv_step: progress('paused'), cnv_back: progress('paused'), cnv_done: progress('done') } },
    [{ id: 'cnv_step', title: 'Approved step' }, { id: 'cnv_back', title: 'Interrupted' }, { id: 'cnv_done', title: 'Finished' }],
  )
  assert.deepEqual(said['Approved step'], ['Working'])
  assert.deepEqual(said['Interrupted'], ['Waiting for you'])
  assert.deepEqual(said['Finished'], [])
})

test('in English agentStatus is «running» while the paused task it has is being worked on', async () => {
  const { agentStatus, said } = await openSessions({ running: { cnv_step: 'agt_1' }, taskProgress: { cnv_step: progress('paused') } }, [{ id: 'cnv_step', title: 'Approved step' }])
  assert.equal(agentStatus(), 'running')
  assert.deepEqual(said['Approved step'], ['Working'])
})
