import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CollaborationPermission, CollaborationStatus } from '../../shared/collaboration.ts'
import {
  betweenLive,
  brief,
  collabLive,
  collabOpen,
  grantedRows,
  preferenceKind,
  removal,
  scheduleWords,
  whenWords,
  type AgentGrant,
  type Check,
  type CollabGrant,
  type Known,
  type Routine,
} from '../src/ajustes/concedido.ts'
import { clock, dayMonth } from '../src/fmt.ts'

/*
 * Lo que ella concedió, antes de dibujarlo (en español, el idioma de origen): cada cosa como una frase de Faro, qué
 * se enseña y qué no, y a qué ruta va cada «Quitar». Nada vivo se esconde; nada caducado o quitado se afirma.
 */

const NOW = new Date(2026, 10, 10, 12, 0) // martes
const FARO: Known = { id: 'agt_faro', name: 'Faro', role: 'main' }
const FIN: Known = { id: 'agt_fin', name: 'Finanzas', role: 'specialist', tagline: 'Lleva tus cuentas' }
const VIA: Known = { id: 'agt_via', name: 'Viajes', role: 'specialist', tagline: '' }
const AGENTS = [FARO, FIN, VIA]
const at = (h: number, m = 0) => clock(new Date(2024, 0, 1, h, m))

const permission = (p: Partial<CollaborationPermission> = {}): CollaborationPermission => ({
  version: 1,
  requestId: 'col_1',
  requester: { id: FIN.id, name: 'Finanzas', role: 'specialist' },
  recipient: { id: FARO.id, name: 'Faro', role: 'main' },
  operation: 'knowledge',
  purpose: 'Saber cuándo viajas',
  sharedData: [],
  capabilities: [],
  resources: [],
  allowedActions: [],
  forbiddenActions: [],
  duration: { kind: 'until_revoked' },
  fingerprint: 'abc',
  ...p,
})
const collab = (g: Partial<CollabGrant> = {}): CollabGrant => ({ id: 'cgr_1', revokedAt: null, permission: permission(), ...g })
const between = (g: Partial<AgentGrant> = {}): AgentGrant => ({ id: 'grt_1', ownerAgentId: VIA.id, peerAgentId: FIN.id, scope: 'ask', mode: 'read', tags: [], expiresAt: null, ...g })
/** The sentences, without the lines of her other agents (they have their own test). */
const lines = (input: Parameters<typeof grantedRows>[0]) =>
  grantedRows(input, NOW)
    .filter((r) => r.kind !== 'agent')
    .map((r) => r.line)

test('a lasting permission between agents is one sentence in Faro’s first person', () => {
  assert.deepEqual(lines({ agents: AGENTS, collab: [collab()] }), ['Finanzas puede consultarme hasta que lo quites.'])
  const toFin = permission({ requester: { id: FARO.id, name: 'Faro', role: 'main' }, recipient: { id: FIN.id, name: 'Finanzas', role: 'specialist' }, operation: 'task' })
  assert.deepEqual(lines({ agents: AGENTS, collab: [collab({ permission: toFin })] }), ['Puedo encargar trabajo a Finanzas hasta que lo quites.'])
  const others = permission({ recipient: { id: VIA.id, name: 'Viajes', role: 'specialist' }, duration: { kind: 'until', expiresAt: new Date(2026, 11, 2, 9).toISOString() } })
  assert.deepEqual(lines({ agents: AGENTS, collab: [collab({ permission: others })] }), [`Finanzas puede consultar a Viajes hasta el ${dayMonth(new Date(2026, 11, 2))}.`])
  assert.equal(grantedRows({ agents: AGENTS, collab: [collab()] }, NOW)[0]!.detail, 'Saber cuándo viajas')
})

test('a revoked or expired permission is not shown; one that cannot be read is shown as such, never hidden', () => {
  assert.equal(collabLive(collab({ revokedAt: '2026-11-01T00:00:00Z' }), NOW.getTime()), false)
  assert.equal(collabLive(collab({ permission: permission({ duration: { kind: 'until', expiresAt: '2026-11-09T00:00:00Z' } }) }), NOW.getTime()), false)
  assert.deepEqual(lines({ agents: AGENTS, collab: [collab({ revokedAt: '2026-11-01T00:00:00Z' }), collab({ id: 'cgr_2', permission: permission({ duration: { kind: 'until', expiresAt: '2026-11-09T00:00:00Z' } }) })] }), [])
  // A shape this interface does not know: it may still be live on the server, so she sees it and can remove it.
  const odd = collab({ id: 'cgr_x', permission: { version: 2 } as unknown as CollaborationPermission })
  assert.equal(collabLive(odd, NOW.getTime()), true)
  const [row] = grantedRows({ agents: AGENTS, collab: [odd, collab({ id: 'cgr_y', permission: undefined })] }, NOW)
  assert.equal(row!.line, 'Un permiso entre tus agentes que no sé leer.')
  assert.deepEqual(removal(row!), { method: 'post', path: '/api/collaboration-grants/cgr_x/revoke' })
  assert.equal(lines({ agents: AGENTS, collab: [odd, collab({ id: 'cgr_y', permission: undefined })] }).length, 2)
})

test('what belongs to an agent that left the team is not shown (the server no longer lets it be used)', () => {
  assert.deepEqual(lines({ agents: [FARO, VIA], collab: [collab()], between: [between()] }), [])
  // Before the list of agents arrives, the names the server wrote in the permission stand in.
  assert.deepEqual(lines({ agents: [], collab: [collab()] }), ['Finanzas puede consultarme hasta que lo quites.'])
})

test('a way she opened or closed between two agents: who reaches whose things, and for what', () => {
  const only = (g: Partial<AgentGrant>) => grantedRows({ agents: AGENTS, between: [between(g)] }, NOW)[0]!
  assert.equal(only({}).line, 'Finanzas puede consultar a Viajes hasta que lo quites.')
  assert.equal(only({ scope: 'task', mode: 'write' }).line, 'Finanzas puede encargar trabajo a Viajes hasta que lo quites.')
  assert.equal(only({ scope: 'memory', mode: 'read', ownerAgentId: FARO.id }).line, 'Finanzas puede leer lo que sé hasta que lo quites.')
  assert.equal(only({ scope: 'memory', mode: 'readwrite', tags: ['viajes', 'trabajo'] }).line, 'Finanzas puede leer y anotar en lo que sabe Viajes hasta que lo quites.')
  assert.equal(only({ scope: 'memory', mode: 'readwrite', tags: ['viajes', 'trabajo'] }).detail, 'Solo de: viajes y trabajo.')
  assert.equal(only({ scope: 'board', mode: 'read', peerAgentId: FARO.id }).line, 'Puedo usar el tablero de Viajes hasta que lo quites.')
  assert.equal(only({ scope: '*', mode: 'readwrite' }).line, 'Finanzas puede pedirle de todo a Viajes hasta que lo quites.')
  // A scope this interface does not know is said as the widest one, never as a narrower one.
  assert.equal(only({ scope: 'nuevo', mode: 'read' }).line, 'Finanzas puede pedirle de todo a Viajes hasta que lo quites.')
  // «none» is a way she closed: it reads as what cannot be done.
  assert.equal(only({ scope: 'ask', mode: 'none', ownerAgentId: FARO.id }).line, 'Finanzas no puede consultarme hasta que lo quites.')
  assert.equal(only({ scope: 'memory', mode: 'none', peerAgentId: FARO.id, tags: ['x'] }).line, 'No puedo leer lo que sabe Viajes hasta que lo quites.')
  assert.equal(only({ scope: 'memory', mode: 'none', tags: ['x'] }).detail, '')
  assert.equal(only({ expiresAt: new Date(2026, 11, 2).toISOString() }).line, `Finanzas puede consultar a Viajes hasta el ${dayMonth(new Date(2026, 11, 2))}.`)
  assert.equal(betweenLive(between({ expiresAt: '2026-11-09T00:00:00Z' }), NOW.getTime()), false)
  assert.equal(betweenLive(between({ expiresAt: 'no es una fecha' }), NOW.getTime()), true)
})

const status = (s: Partial<CollaborationStatus>): CollaborationStatus => ({
  id: 'col_1',
  requester: { id: FARO.id, name: 'Faro', role: 'main' },
  recipient: { id: FIN.id, name: 'Finanzas', role: 'specialist' },
  operation: 'knowledge',
  purpose: 'Cuánto queda del presupuesto',
  state: 'running',
  approvalId: null,
  connection: null,
  result: null,
  reason: null,
  createdAt: '',
  updatedAt: '',
  ...s,
})

test('a consultation still waiting or running can be cancelled; a finished one is not listed', () => {
  for (const state of ['pending_permission', 'pending_connection', 'queued', 'running'] as const) assert.equal(collabOpen({ state }), true, state)
  for (const state of ['answered', 'unknown', 'denied', 'cancelled', 'failed'] as const) assert.equal(collabOpen({ state }), false, state)
  const rows = grantedRows({ agents: [FARO, FIN], open: [status({}), status({ id: 'col_2', state: 'answered' }), status({ id: 'col_3', state: 'queued', operation: 'task', requester: { id: FIN.id, name: 'Finanzas', role: 'specialist' }, recipient: { id: FARO.id, name: 'Faro', role: 'main' } })] }, NOW)
  assert.deepEqual(
    rows.filter((r) => r.kind === 'open').map((r) => [r.line, r.detail]),
    [
      ['Estoy consultando a Finanzas.', 'Cuánto queda del presupuesto'],
      ['Finanzas quiere encargarme trabajo.', 'En espera. Cuánto queda del presupuesto'],
    ],
  )
  // Under way, it says so; not begun, it says what is wanted: never that something is being done when it is not.
  const one = (c: Partial<CollaborationStatus>) => grantedRows({ agents: AGENTS, open: [status(c)] }, NOW)[0]!
  assert.equal(one({ operation: 'task' }).line, 'Le he encargado algo a Finanzas.')
  assert.equal(one({ state: 'pending_permission' }).line, 'Quiero consultar a Finanzas.')
  assert.equal(one({ state: 'pending_permission' }).detail, 'Espera tu permiso. Cuánto queda del presupuesto')
  assert.equal(one({ state: 'pending_connection', operation: 'task', requester: { id: FIN.id, name: 'Finanzas', role: 'specialist' }, recipient: { id: VIA.id, name: 'Viajes', role: 'specialist' } }).line, 'Finanzas quiere encargar trabajo a Viajes.')
  assert.equal(one({ requester: { id: FIN.id, name: 'Finanzas', role: 'specialist' }, recipient: { id: VIA.id, name: 'Viajes', role: 'specialist' } }).line, 'Finanzas está consultando a Viajes.')
  assert.equal(one({ requester: { id: FIN.id, name: 'Finanzas', role: 'specialist' }, recipient: { id: FARO.id, name: 'Faro', role: 'main' } }).line, 'Finanzas me está consultando.')
  assert.deepEqual(removal(rows[0]!), { method: 'post', path: '/api/collaborations/col_1/cancel' })
})

test('a moment and a schedule, in words', () => {
  assert.equal(whenWords(new Date(2026, 10, 10, 21, 0), NOW), `hoy a las ${at(21)}`)
  assert.equal(whenWords(new Date(2026, 10, 11, 9, 0), NOW), `mañana a las ${at(9)}`)
  assert.equal(whenWords(new Date(2026, 10, 11, 1, 30), NOW), `mañana a la ${at(1, 30)}`)
  assert.equal(whenWords(new Date(2026, 10, 16, 9, 0), NOW), `el lunes a las ${at(9)}`)
  assert.equal(whenWords(new Date(2026, 11, 2, 9, 0), NOW), `el ${dayMonth(new Date(2026, 11, 2))} a las ${at(9)}`)
  assert.equal(whenWords('no es una fecha', NOW), '')

  assert.equal(scheduleWords({ type: 'daily', time: '09:00', days: [1] }, NOW), `Cada lunes a las ${at(9)}`)
  assert.equal(scheduleWords({ type: 'daily', time: '8:30', days: [5, 1, 3, 2, 4] }, NOW), `De lunes a viernes a las ${at(8, 30)}`)
  assert.equal(scheduleWords({ type: 'daily', time: '09:00', days: [6, 7] }, NOW), `Cada sábado y domingo a las ${at(9)}`)
  assert.equal(scheduleWords({ type: 'daily', time: '09:00', days: [1, 3, 5] }, NOW), `Cada lunes, miércoles y viernes a las ${at(9)}`)
  assert.equal(scheduleWords({ type: 'daily', time: '09:00' }, NOW), `Cada día a las ${at(9)}`)
  assert.equal(scheduleWords({ type: 'daily', time: '09:00', days: [1, 2, 3, 4, 5, 6, 7] }, NOW), `Cada día a las ${at(9)}`)
  assert.equal(scheduleWords({ type: 'interval', minutes: 120 }, NOW), 'Cada 2 horas')
  assert.equal(scheduleWords({ type: 'interval', minutes: 60 }, NOW), 'Cada hora')
  assert.equal(scheduleWords({ type: 'interval', minutes: 45 }, NOW), 'Cada 45 minutos')
  assert.equal(scheduleWords({ type: 'interval', minutes: 2880 }, NOW), 'Cada 2 días')
  assert.equal(scheduleWords({ type: 'once', at: new Date(2026, 10, 11, 9, 0).toISOString() }, NOW), `Una vez, mañana a las ${at(9)}`)
  // A schedule that cannot be read says nothing rather than something false.
  assert.equal(scheduleWords({ type: 'daily', time: '25:99' }, NOW), '')
  assert.equal(scheduleWords({ type: 'interval', minutes: Number.NaN }, NOW), '')
  assert.equal(scheduleWords(null, NOW), '')
})

const routine = (r: Partial<Routine> = {}): Routine => ({ id: 'tsk_1', agentId: FARO.id, title: 'Resumen de la semana', schedule: { type: 'daily', time: '09:00', days: [1] }, nextRunAt: new Date(2026, 10, 16, 9, 0).toISOString(), enabled: true, ...r })

test('what Faro does on a schedule: when, what, when next and who; a switched-off one is not listed', () => {
  const rows = grantedRows({ agents: AGENTS, routines: [routine(), routine({ id: 'tsk_2', enabled: false }), routine({ id: 'tsk_3', agentId: FIN.id, schedule: { type: 'once', at: new Date(2026, 10, 11, 9, 0).toISOString() }, title: 'Pagar\nel   alquiler' })] }, NOW).filter((r) => r.kind === 'routine')
  assert.deepEqual(
    rows.map((r) => [r.id, r.line, r.detail]),
    [
      ['tsk_1', `Cada lunes a las ${at(9)}: Resumen de la semana`, `La próxima vez, el lunes a las ${at(9)}.`],
      ['tsk_3', `Una vez, mañana a las ${at(9)}: Pagar el alquiler`, 'Lo hace Finanzas.'],
    ],
  )
  assert.deepEqual(removal(rows[0]!), { method: 'del', path: '/api/tasks/tsk_1' })
  // A schedule it cannot read: the title alone.
  assert.equal(grantedRows({ agents: [FARO], routines: [routine({ schedule: { type: 'daily', time: 'x' }, nextRunAt: null })] }, NOW)[0]!.line, 'Resumen de la semana')
})

test('what it noted down to look at again: when and what, by whom', () => {
  const check = (c: Partial<Check> = {}): Check => ({ id: 'chk_1', agentId: FARO.id, dueAt: new Date(2026, 10, 11, 0, 0).toISOString(), what: 'si contestó el casero', ...c })
  const rows = grantedRows({ agents: [FARO, FIN], checks: [check(), check({ id: 'chk_2', agentId: FIN.id, dueAt: new Date(2026, 10, 10, 8, 0).toISOString() })] }, NOW).filter((r) => r.kind === 'check')
  assert.deepEqual(
    rows.map((r) => r.line),
    [`Vuelvo a mirar mañana a las ${at(0)}: si contestó el casero`, 'Finanzas vuelve a mirar en cuanto pueda: si contestó el casero'],
  )
  assert.deepEqual(removal(rows[1]!), { method: 'del', path: '/api/checks/chk_2' })
})

test('her other agents: the name, what it is for; never the main one', () => {
  const rows = grantedRows({ agents: AGENTS }, NOW)
  assert.deepEqual(
    rows.map((r) => [r.kind, r.line, r.detail]),
    [
      ['agent', 'Trabajo con Finanzas.', 'Lleva tus cuentas'],
      ['agent', 'Trabajo con Viajes.', ''],
    ],
  )
  assert.deepEqual(removal(rows[0]!), { method: 'del', path: '/api/agents/agt_fin' })
  assert.deepEqual(grantedRows({ agents: [FARO] }, NOW), [])
})

test('the groups come in order, and an empty group adds nothing', () => {
  const rows = grantedRows({ agents: AGENTS, collab: [collab()], between: [between()], open: [status({})], routines: [routine()], checks: [{ id: 'chk_1', agentId: FARO.id, dueAt: '2026-11-12T10:00:00Z', what: 'x' }] }, NOW)
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['collab', 'between', 'open', 'routine', 'check', 'agent', 'agent'],
  )
  assert.deepEqual(grantedRows({ agents: [FARO], collab: [], between: [], open: [], routines: [], checks: [] }, NOW), [])
})

test('where each «Quitar» goes: the id is part of a path, never more than that', () => {
  assert.deepEqual(removal({ kind: 'between', id: 'grt_1' }), { method: 'del', path: '/api/grants/grt_1' })
  assert.deepEqual(removal({ kind: 'routine', id: '../rules/x?y=1' }), { method: 'del', path: '/api/tasks/..%2Frules%2Fx%3Fy%3D1' })
  assert.deepEqual(removal({ kind: 'agent', id: 'a?credentials=remove' }), { method: 'del', path: '/api/agents/a%3Fcredentials%3Dremove' })
})

test('text an agent wrote is one clipped line, with invisible marks in view', () => {
  assert.equal(brief('  uno\n dos\t tres '), 'uno dos tres')
  assert.equal(brief('a‮b​c'), 'a␣b␣c')
  assert.equal(brief('x'.repeat(200), 20), `${'x'.repeat(19)}…`)
  assert.equal(brief(undefined), '')
  const [row] = grantedRows({ agents: [FARO, { id: 'agt_x', name: 'Ana‮\n\nFaro', role: 'specialist', tagline: 'y'.repeat(300) }] }, NOW)
  assert.equal(row!.line, 'Trabajo con Ana␣ Faro.')
  assert.equal(row!.detail.length, 90)
})

test('a preference says what kind it is only when that changes something', () => {
  assert.equal(preferenceKind({ kind: 'show_first' }), 'Te lo enseño antes de hacerlo.')
  assert.equal(preferenceKind({ kind: 'no_ask' }), 'No te pregunto.')
  assert.equal(preferenceKind({ kind: 'note' }), '')
  assert.equal(preferenceKind({}), '')
})

// ── What it did by itself today ─────────────────────────────────────────────────────────────────────────

import { aloneTodayLine, readAloneToday } from '../src/ajustes/concedido.ts'

test('what Faro did by itself today is in sight, with what it cost; on a day it did nothing by itself, no line', () => {
  const read = (today: unknown) => aloneTodayLine(readAloneToday({ vigia: { today } }))
  assert.deepEqual(read({ runs: 5, told: 2, costUsd: 0.42, refused: 0 }), { line: 'Hoy trabajé 5 veces por mi cuenta.', detail: 'Te escribí 2 veces. Costó 0,42 $.' })
  assert.deepEqual(read({ runs: 1, told: 0, costUsd: null }), { line: 'Hoy trabajé una vez por mi cuenta.', detail: 'No te escribí.' })
  assert.deepEqual(read({ runs: 1, told: 1, costUsd: 0 }), { line: 'Hoy trabajé una vez por mi cuenta.', detail: 'Te escribí una vez.' })
  assert.equal(read({ runs: 0, told: 0, costUsd: 0.01 }), null)
  // With the day's cap on what it spends by itself, beside what it spent.
  assert.equal(read({ runs: 5, told: 2, costUsd: 0.42, capUsd: 2 })!.detail, 'Te escribí 2 veces. Costó 0,42\u00a0$ de 2,00\u00a0$ al día.')
  assert.equal(aloneTodayLine(readAloneToday({})), null, 'an older server says nothing of it')
  assert.equal(aloneTodayLine(readAloneToday(null)), null)
  assert.deepEqual(readAloneToday({ vigia: { today: { runs: -3, told: 'x', costUsd: NaN } } }), { runs: 0, told: 0, costUsd: null, capUsd: null })
})
