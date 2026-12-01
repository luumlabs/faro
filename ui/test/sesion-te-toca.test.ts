import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TaskProgress } from '../../shared/task-progress.ts'
import { openSessions } from './support/sesiones.ts'

/*
 * «Te toca» is said only when it really is her turn (audit «runtime», second round). A task the server stores as
 * «paused» is an interrupted one (she is to say «sigue») or the one whose approved step is running right now; the
 * sheet of sessions must not tell her it is her turn while Faro works. In English: sesion-te-toca-en.test.ts.
 */

const progress = (status: TaskProgress['status']): TaskProgress => ({ status, goal: 'Revisar las facturas', done: ['Leyó la bandeja'], pending: [], steps: 2, round: 1, updatedAt: '2026-11-23T10:00:00.000Z' })

const rows = [
  { id: 'cnv_step', title: 'Paso aprobado' },
  { id: 'cnv_back', title: 'Interrumpida' },
  { id: 'cnv_card', title: 'Espera su permiso' },
  { id: 'cnv_done', title: 'Terminada' },
  { id: 'cnv_work', title: 'Trabajando' },
]

const pulse = {
  // The step she approved is running (and a turn works on another chat), under a progress stored as «paused».
  running: { cnv_step: 'agt_1', cnv_card: 'agt_1', cnv_work: 'agt_1' },
  approvals: [{ conversationId: 'cnv_card', agentId: 'agt_1' }],
  taskProgress: { cnv_step: progress('paused'), cnv_back: progress('paused'), cnv_card: progress('running'), cnv_done: progress('done'), cnv_work: progress('running') },
}

test('a paused task being worked on says «En marcha»; one nobody works on, and a card that waits for her, say «Te toca»', async () => {
  const { said, sessionStatus } = await openSessions(pulse, rows)
  assert.deepEqual(said['Paso aprobado'], ['En marcha'], 'the approved step runs: not her turn')
  assert.deepEqual(said['Interrumpida'], ['Te toca'], 'interrupted, nobody works on it: she is to say «sigue»')
  assert.deepEqual(said['Espera su permiso'], ['Te toca'], 'a card waits for her, whatever else runs')
  assert.deepEqual(said['Terminada'], [], 'a finished task says nothing')
  assert.deepEqual(said['Trabajando'], ['En marcha'])
  assert.deepEqual(['cnv_step', 'cnv_back', 'cnv_card', 'cnv_done', 'cnv_work'].map(sessionStatus), ['running', 'turn', 'turn', 'idle', 'running'])
})

test('the agent status is «running» while the only paused task it has is the one being worked on, and «turn» once nobody is (Solo Faro hides the separate agent strip)', async () => {
  const working = await openSessions({ running: { cnv_step: 'agt_1' }, taskProgress: { cnv_step: progress('paused') } }, rows)
  assert.equal(working.agentStatus(), 'running')
  assert.deepEqual(working.said['Paso aprobado'], ['En marcha'])
  const interrupted = await openSessions({ taskProgress: { cnv_step: progress('paused') } }, rows)
  assert.equal(interrupted.agentStatus(), 'turn')
  assert.deepEqual(interrupted.said['Paso aprobado'], ['Te toca'])
})
