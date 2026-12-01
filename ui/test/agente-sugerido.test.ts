import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as policy from '../src/api/ask-policy.ts'
import * as vaultChat from '../../shared/vault-chat.ts'
import * as vaultReview from '../../shared/vault-edit-review.ts'
import * as glyphs from '../../shared/agent-glyphs.ts'
import * as words from '../src/words.ts'
import { suggestedAgentView } from '../src/components/suggested-agent.ts'
import { grantedRows, removal, type Known } from '../src/ajustes/concedido.ts'

/*
 * The card of an agent Faro proposes, on this side: what the server sends is read safely, the card says what the agent
 * will be able to use and what it will not know, «Crear» sends back the seal of the card she saw (never one read
 * later), and Ajustes lists the proposal with its «No, gracias». In Spanish, the source language.
 */

/** What came out of the other realm (asks.ts runs in its own context), as plain data. */
const plain = (x: unknown) => JSON.parse(JSON.stringify(x))

/** asks.ts with its neighbours replaced: the server is a fake that answers what it is told and keeps what it got. */
function asksModule(server: { ask: any; answered?: any; posted: { path: string; body: any }[] }) {
  let state: any = { asks: [], agents: [] }
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/api/asks.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code
  class ApiError extends Error {
    status = 0
  }
  const deps: Record<string, unknown> = {
    './client': { ApiError },
    './store': {
      api: () => ({
        get: async () => server.ask,
        post: async (path: string, body: any) => {
          server.posted.push({ path, body })
          return server.answered ?? { ...server.ask, status: 'answered', answer: { option: body.option ?? null, label: 'Crear', text: null, at: new Date().toISOString() } }
        },
      }),
      bump: () => {},
      getState: () => state,
      hasClient: () => true,
      setState: (f: any) => (state = { ...state, ...(typeof f === 'function' ? f(state) : f) }),
    },
    '../i18n/index.ts': { t: (k: string) => k },
    '../fmt': { weekday: () => 'lun' },
    './ask-policy': policy,
    './drafts': { blockedConversations: () => [], setBlockedConversations: () => {} },
    '../../../shared/vault-chat.ts': vaultChat,
    '../../../shared/vault-edit-review.ts': vaultReview,
    '../../../shared/agent-glyphs.ts': glyphs,
    '../words': words,
  }
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => deps[name] ?? {}, URLSearchParams, Date, JSON, console })
  return { asks: module.exports, state: () => state }
}

const SEAL = '0123456789abcdef'
const suggestion = (over: Record<string, unknown> = {}) => ({
  id: 'ags_1',
  name: 'Viajes',
  glyph: 'globe',
  tagline: 'Tus viajes: vuelos, hoteles y planes',
  purpose: 'Eres el agente de viajes de tu persona.',
  skills: ['viajes', 'vuelos'],
  tools: ['memory', 'notify', 'web', 'browser', 'tasks'],
  theme: 'viajes',
  delicate: null,
  token: SEAL,
  status: 'proposed',
  agentId: null,
  conversationId: null,
  ...over,
})
const rawAsk = (over: Record<string, unknown> = {}) => ({
  id: 'ask_1',
  agentId: 'agt_faro',
  conversationId: 'cnv_1',
  question: 'Veo que hablamos mucho de viajes. ¿Te creo un agente que se encargue?',
  why: 'Viajes: Tus viajes: vuelos, hoteles y planes',
  options: [
    { id: 'agent-create', label: 'Crear', then: 'x', recommended: true },
    { id: 'agent-no', label: 'No, gracias', then: 'y', recommended: false },
  ],
  status: 'open',
  nivel: 'resumen',
  createdAt: '2026-11-16T09:00:00.000Z',
  updatedAt: '2026-11-16T09:00:00.000Z',
  expiresAt: '2026-11-17T21:00:00.000Z',
  agentSuggestion: suggestion(),
  ...over,
})

test('what the server sends of a proposed agent is read safely, or not at all', () => {
  const { asks } = asksModule({ ask: rawAsk(), posted: [] })
  const g = asks.readAgentSuggestion(suggestion({ glyph: 'rocket', tools: ['web', 'teleport', 'web'], skills: ['a', 1, 'b', 'c', 'd', 'e', 'f'], delicate: 'numerología', name: 'x'.repeat(80) }))
  assert.equal(g.glyph, 'compass', 'an emblem this app does not draw is the compass')
  assert.deepEqual(plain(g.tools), ['web'], 'tools it knows, once')
  assert.deepEqual(plain(g.skills), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(g.delicate, null)
  assert.equal(g.name.length, 40)
  // Without a seal, a name or instructions there is nothing to say yes to.
  for (const bad of [{ token: 'nope' }, { token: undefined }, { name: '' }, { purpose: 42 }]) assert.equal(asks.readAgentSuggestion(suggestion(bad)), undefined, JSON.stringify(bad))
  assert.equal(asks.readAgentSuggestion('Viajes'), undefined)
  const ask = asks.readAsk(rawAsk())
  assert.equal(ask.agentSuggestion.name, 'Viajes')
  assert.equal(ask.agentSuggestion.token, SEAL)
  assert.equal(asks.readAsk(rawAsk({ agentSuggestion: undefined })).agentSuggestion, undefined)
})

test('the card says what the agent will use (not what every agent has), and a delicate topic\'s line', () => {
  const v = suggestedAgentView({ agentSuggestion: suggestion() as any })!
  assert.deepEqual(v.mark, { kind: 'agent', id: 'globe' })
  assert.equal(v.name, 'Viajes')
  assert.equal(v.line, 'Tus viajes: vuelos, hoteles y planes')
  assert.equal(v.can, 'Lo que podrá usar: buscar en internet, usar un navegador, recordatorios y tareas.')
  // A name that already says «y» goes last, after a comma: never «… y recordatorios y tareas».
  assert.equal(suggestedAgentView({ agentSuggestion: suggestion({ tools: ['memory', 'notify', 'tasks', 'web'] }) as any })!.can, 'Lo que podrá usar: buscar en internet, recordatorios y tareas.')
  assert.equal(suggestedAgentView({ agentSuggestion: suggestion({ tools: ['web', 'browser'] }) as any })!.can, 'Lo que podrá usar: buscar en internet y usar un navegador.')
  assert.doesNotMatch(v.can, /recordar cosas de ti|avisarte/i)
  assert.equal(v.delicate, null)
  // Only what every agent has: it says that much.
  assert.equal(suggestedAgentView({ agentSuggestion: suggestion({ tools: ['memory', 'notify', 'agents'] }) as any })!.can, 'Lo que podrá usar: recordar cosas de ti y avisarte.')
  const health = suggestedAgentView({ agentSuggestion: suggestion({ delicate: 'salud', theme: 'salud' }) as any })!
  // What is true: it does not know what she told Faro, and what she tells it in its chat it keeps (memory.ts
  // mayKnowSensitive). No setting is promised that no screen has.
  assert.equal(health.delicate, 'Lo de salud que ya me contaste no lo sabrá; lo que le cuentes en su chat, sí.')
  assert.doesNotMatch(health.delicate!, /Ajustes/)
  assert.equal(suggestedAgentView({ agentSuggestion: undefined }), null)
})

test('«Crear» sends the seal of the card she saw, never one read afterwards, and returns the fresh question', async () => {
  const server: { ask: any; answered?: any; posted: { path: string; body: any }[] } = { ask: rawAsk({ agentSuggestion: suggestion({ token: 'fedcba9876543210' }) }), posted: [] }
  const { asks } = asksModule(server)
  const rendered = asks.readAsk(rawAsk())
  asks.upsertAsk(rendered)
  server.answered = { ...rawAsk(), status: 'answered', agentSuggestion: suggestion({ status: 'accepted', agentId: 'agt_v', conversationId: 'cnv_v' }) }
  const fresh = await asks.answerAsk('ask_1', { option: 'agent-create' }, undefined, rendered.agentSuggestion.token)
  assert.deepEqual(plain(server.posted), [{ path: '/api/asks/ask_1/answer', body: { option: 'agent-create', suggestionToken: SEAL } }])
  assert.equal(fresh.agentSuggestion.agentId, 'agt_v')
  assert.equal(fresh.agentSuggestion.conversationId, 'cnv_v')
  // «No, gracias» sends only the choice.
  server.posted = []
  server.answered = undefined
  await asks.answerAsk('ask_1', { option: 'agent-no' }, undefined, SEAL)
  assert.deepEqual(plain(server.posted[0]!.body), { option: 'agent-no' })
})

test('a new seal is a new card: its answers start again', () => {
  const a = { id: 'ask_1', status: 'open', conversationId: 'c', options: [{ id: 'agent-create' }, { id: 'agent-no' }], agentSuggestion: { token: SEAL } }
  assert.notEqual(policy.askContract(a), policy.askContract({ ...a, agentSuggestion: { token: 'fedcba9876543210' } }))
  assert.equal(policy.askContract(a), policy.askContract({ ...a }))
})

test('the card has no «Más tarde», opens the new agent\'s chat after «Crear», and says «no te lo vuelvo a proponer» after «No, gracias»', () => {
  const card = readFileSync(new URL('../src/ui/AskCard.tsx', import.meta.url), 'utf8')
  assert.match(card, /const noLater = !!ask\.agentSuggestion/)
  assert.match(card, /\{!noLater && \(/)
  assert.match(card, /await answerAsk\(ask\.id, choice, ask\.vaultEdit\?\.token, ask\.agentSuggestion\?\.token\)/)
  assert.match(card, /choice\.option === 'agent-no'\) toast\(t\('choiceCard\.agentNoMore'\)\)/)
  assert.match(card, /openCreatedAgent\(fresh\)/)
  assert.match(card, /<Mark mark=\{view\.mark\} \/>/)
  // What it will be born with is its instructions, addressed to it: the card says so.
  assert.match(card, /t\('choiceCard\.agentInstrucciones'\)/)
  assert.doesNotMatch(card, /agentComoTrabaja/)
  // No lock-screen buttons for it on the iPhone either.
  assert.match(readFileSync(new URL('../src/api/notices/iphone.ts', import.meta.url), 'utf8'), /a\.status === 'open' && !a\.agentSuggestion/)
})

test('Ajustes lists the proposal that waits, with its «No, gracias», and names no delicate topic', () => {
  const FARO: Known = { id: 'agt_faro', name: 'Faro', role: 'main' }
  const rows = grantedRows({ agents: [FARO], suggestions: [{ askId: 'ask_1', name: 'Viajes', theme: 'viajes', delicate: false, glyph: 'globe' }, { askId: 'ask_2', name: 'Bienestar', theme: 'salud', delicate: true, glyph: 'leaf' }] })
  assert.deepEqual(
    rows.map((r) => [r.kind, r.id, r.line, r.detail]),
    [
      ['suggestion', 'ask_1', 'Te propuse a Viajes, un agente para viajes.', 'Espera tu respuesta.'],
      ['suggestion', 'ask_2', 'Te propuse a Bienestar.', 'Espera tu respuesta.'],
    ],
  )
  assert.deepEqual(removal({ kind: 'suggestion', id: 'ask_1' }), { method: 'post', path: '/api/asks/ask_1/answer', body: { option: 'agent-no' } })
  const view = readFileSync(new URL('../src/ajustes/Concedido.tsx', import.meta.url), 'utf8')
  assert.match(view, /api\(\)\.post\(path, body\)/)
  // Its «no» is for good, as on the card: it says so, and once she taps it, Faro tells her it will not ask again.
  assert.match(view, /t\('concedido\.noGracias'\)/)
  assert.match(view, /row\.kind === 'suggestion'\) toast\(t\('choiceCard\.agentNoMore'\)\)/)
  // Each proposal and each agent of hers is drawn beside its name.
  assert.deepEqual(rows.map((r) => r.mark), [{ kind: 'agent', id: 'globe' }, { kind: 'agent', id: 'leaf' }])
})

test('her legacy specialist agents carry their emblem in Ajustes (Concedido)', () => {
  const rows = grantedRows({ agents: [{ id: 'agt_faro', name: 'Faro', role: 'main', glyph: 'lighthouse' }, { id: 'agt_v', name: 'Viajes', role: 'specialist', tagline: 'Tus viajes', glyph: 'globe' }, { id: 'agt_x', name: 'Otro', role: 'specialist' }] })
  assert.deepEqual(rows.map((r) => [r.kind, r.id, r.mark]), [['agent', 'agt_v', { kind: 'agent', id: 'globe' }], ['agent', 'agt_x', { kind: 'agent', id: 'compass' }]])
  const view = readFileSync(new URL('../src/ajustes/Concedido.tsx', import.meta.url), 'utf8')
  assert.match(view, /<Named mark=\{row\.mark\}>/)
})
