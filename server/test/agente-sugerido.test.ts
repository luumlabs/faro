import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * «Veo que hablamos mucho de viajes. ¿Te creo un agente que se encargue?» (services/agent-suggestions.ts): Faro notices
 * a theme she keeps bringing to it and offers her a specialist, once per theme. Tested on the paths the app takes: her
 * stretches as the memory pass reads them, the thresholds and the dictionary, what never counts (outside content,
 * incognito, tasks, other agents' chats), what an agent of hers already takes, every gate (each one means no model
 * call), «never again», the one naming call (in what Faro spends by itself), the card, «Crear» (the same path and
 * limits as agent_create), «No, gracias», her own words, forgetting, and «Borrar todo».
 * Every name and place here is made up.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const S = await import('../src/services/agent-suggestions.ts')
const T = await import('../src/services/agent-themes.ts')
const A = await import('../src/services/attention.ts')
const Store = await import('../src/services/agent-suggestion-store.ts')
const V = await import('../src/services/vigia.ts')
const R = await import('../src/services/rhythm.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { askResolve } = await import('../src/tools/proactive.ts')
const { exportData, eraseData, ERASED_TABLES, EXPORTED_TABLES, ERASED_SETTINGS } = await import('../src/gate/privacy.ts')
const { CATEGORY_LABEL, SENSITIVE_CATEGORIES } = await import('../src/memory/sensitive.ts')
const { normalize, terms } = await import('../src/memory/memory.ts')
const { setLanguage, say } = await import('../src/i18n/index.ts')
const { MAX_AGENTS, RISKY_GROUPS } = await import('../src/agents/specialist.ts')
const { sha256 } = await import('../src/util.ts')
const { financeAgent } = await import('../src/services/banking.ts')
const { bus } = await import('../src/bus.ts')

import type { App as AppT } from '../src/app.ts'
import type { Agent } from '../src/agents/agents.ts'
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

// ── A scripted model ──────────────────────────────────────────────────────────────────────────────────────

const script = { reply: (_req: ChatRequest): string => '{"nada": true}', requests: [] as ChatRequest[], during: undefined as undefined | (() => void) }
PROVIDERS.push({
  id: 'fake-ags',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    script.requests.push(req)
    // Something that happens while the model answers (her, another device, another beat).
    if (script.during) {
      await new Promise((r) => setTimeout(r, 5))
      script.during()
    }
    yield { type: 'done', finishReason: 'stop', usage: { input: 900, output: 120, cachedInput: 0, costUsd: 0.002 }, message: { role: 'assistant', content: script.reply(req) } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false, reasoningLevels: ['off', 'low', 'high', 'max'] }]
  },
})

const DAY = 86_400_000
const TRAVEL = {
  tema: 'tus viajes',
  nombre: 'Viajes',
  glifo: 'globe',
  linea: 'Tus viajes: vuelos, hoteles y planes',
  proposito: 'Eres el agente de viajes de tu persona. Buscas vuelos y hoteles, armas itinerarios y hablas claro y breve.',
  habilidades: ['vuelos', 'hoteles'],
  herramientas: ['web', 'browser', 'payments', 'shell', 'tasks'],
}
const named = (o: object) => () => JSON.stringify(o)

function setup() {
  script.reply = named(TRAVEL)
  script.requests = []
  script.during = undefined
  setLanguage('es')
  const dir = mkdtempSync(join(tmpdir(), 'faro-agsug-'))
  const app = new App({ dataDir: dir })
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'fake-ags', model: 'm' } as any)
  const resumed: string[] = []
  ;(app.runtime as any).resume = (_c: string, text: string) => resumed.push(text)
  return { app, main, dir, resumed, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

/** A noon a few days from now: «now» for the whole test, out of the default quiet hours. */
function noon(): Date {
  const d = new Date(Date.now() + 2 * DAY)
  d.setHours(12, 0, 0, 0)
  return d
}

interface StretchInput {
  d: number
  her: string[]
  title: string
  summary: string
  agentId?: string
  kind?: 'chat' | 'task' | 'delegation'
  incognito?: boolean
  sensitive?: string
  source?: string
  meta?: Record<string, unknown>
  memoryIds?: string[]
}

/** One stretch of a chat: her messages, Faro's reply and the episode memory wrote of it, `d` days before `base`. */
function stretch(app: AppT, main: Agent, base: Date, o: StretchInput): { conversationId: string; episodeId: string } {
  const at = new Date(base.getTime() - o.d * DAY)
  const conv = app.conversations.create(o.agentId ?? main.id, o.kind ?? 'chat', '', !!o.incognito)
  const seqs: number[] = []
  for (const content of o.her) seqs.push(app.conversations.add(conv.id, { role: 'user', content, source: o.source ?? 'mac', ...(o.meta ? { meta: o.meta } : {}) } as any).seq)
  seqs.push(app.conversations.add(conv.id, { role: 'assistant', content: 'Hecho.' } as any).seq)
  for (const s of seqs) app.db.run('UPDATE messages SET created_at = ? WHERE seq = ?', new Date(at.getTime() - 60_000).toISOString(), s)
  const episodeId = `epi_${Math.random().toString(36).slice(2, 10)}`
  app.db.insert('episodes', {
    id: episodeId,
    conversation_id: conv.id,
    agent_id: o.agentId ?? main.id,
    title: o.title,
    summary: o.summary,
    open_loops: '[]',
    from_seq: seqs[0]!,
    to_seq: seqs.at(-1)!,
    started_at: new Date(at.getTime() - 120_000).toISOString(),
    ended_at: at.toISOString(),
    created_at: at.toISOString(),
    sensitivity: o.sensitive ? 'sensitive' : 'normal',
    sensitive_category: o.sensitive ?? null,
    memory_ids: JSON.stringify(o.memoryIds ?? []),
  })
  return { conversationId: conv.id, episodeId }
}

const TRIP: StretchInput[] = [
  { d: 17, her: ['Búscame vuelos a Roma para mayo'], title: 'Vuelos a Roma', summary: '- Buscó vuelos a Roma para mayo.' },
  { d: 12, her: ['¿Qué hotel en Lisboa me recomiendas?'], title: 'Hotel en Lisboa', summary: '- Pidió un hotel en Lisboa.' },
  { d: 7, her: ['¿Qué meto en la maleta para Islandia?'], title: 'Maleta para Islandia', summary: '- Preparó la maleta para Islandia.' },
  { d: 3, her: ['Hazme un itinerario de Japón'], title: 'Itinerario de Japón', summary: '- Armó un itinerario de Japón.' },
]
const CHESS: StretchInput[] = [
  { d: 20, her: ['Analiza esta partida de ajedrez'], title: 'Partida de ajedrez', summary: '- Analizó una partida de ajedrez.' },
  { d: 15, her: ['¿Qué apertura de ajedrez me recomiendas?'], title: 'Aperturas de ajedrez', summary: '- Le recomendó aperturas de ajedrez.' },
  { d: 10, her: ['Explícame este final de ajedrez'], title: 'Final de ajedrez', summary: '- Explicó un final de ajedrez.' },
  { d: 6, her: ['Ponme un problema de ajedrez'], title: 'Problema de ajedrez', summary: '- Le puso un problema de ajedrez.' },
  { d: 2, her: ['Repasemos la partida de ajedrez de ayer'], title: 'Repaso de ajedrez', summary: '- Repasaron una partida de ajedrez.' },
]
const HEALTH: StretchInput[] = [
  { d: 18, her: ['Me han diagnosticado migrañas, ¿qué puedo tomar?'], title: 'Habló de salud', summary: '- Habló de salud.', sensitive: 'salud' },
  { d: 13, her: ['Las migrañas no se me van, ¿pido cita?'], title: 'Habló de salud', summary: '- Habló de salud.', sensitive: 'salud' },
  { d: 8, her: ['Otra vez migrañas esta mañana'], title: 'Habló de salud', summary: '- Habló de salud.', sensitive: 'salud' },
  { d: 4, her: ['¿Las migrañas pueden ser por la pantalla?'], title: 'Habló de salud', summary: '- Habló de salud.', sensitive: 'salud' },
]
const MONEY: StretchInput[] = [
  { d: 16, her: ['¿Cuánto llevo de gastos este mes?'], title: 'Gastos del mes', summary: '- Revisó sus gastos del mes.' },
  { d: 11, her: ['Hazme un presupuesto para el verano'], title: 'Presupuesto de verano', summary: '- Armó un presupuesto para el verano.' },
  { d: 6, her: ['¿Subieron mis gastos de luz?'], title: 'Gastos de luz', summary: '- Comparó sus gastos de luz.' },
  { d: 2, her: ['Ayúdame con el presupuesto de la casa'], title: 'Presupuesto de casa', summary: '- Ajustó el presupuesto de la casa.' },
]

// The same in English: the app speaks Spanish and English.
const BUDGET_EN: StretchInput[] = [
  { d: 17, her: ['How are my expenses looking this month?'], title: 'Monthly expenses', summary: '- Reviewed her monthly expenses.' },
  { d: 12, her: ['Help me set a budget for the summer'], title: 'Summer budget', summary: '- Set a budget for the summer.' },
  { d: 7, her: ['Did my electricity expenses go up?'], title: 'Electricity expenses', summary: '- Compared her electricity expenses.' },
  { d: 3, her: ['Adjust the household budget please'], title: 'Household budget', summary: '- Adjusted the household budget.' },
]

const plant = (app: AppT, main: Agent, base: Date, list: StretchInput[], over: Partial<StretchInput> = {}) => list.map((s) => stretch(app, main, base, { ...s, ...over }))
const themesNow = (app: AppT, main: Agent, at: Date) => T.themesIn(S.stretchesOf(app, main.id, at), at)
const rows = (app: AppT) => app.db.all<any>('SELECT * FROM agent_suggestions ORDER BY created_at')
const decisions = (app: AppT) => app.db.all<any>("SELECT * FROM proactive_decisions WHERE evidence LIKE 'agente %'")
const namingCalls = () => script.requests.filter((r) => r.system.includes('agente especialista')).length

/** A proposal made end to end (the trip), with its ask. */
async function proposed(app: AppT, main: Agent, at = noon()) {
  plant(app, main, at, TRIP)
  const r = await app.reflection.considerAgent(at)
  assert.equal(r.status, 'proposed', JSON.stringify(r))
  const ask = A.getAsk(app.db, (r as any).askId)
  return { at, ask, suggestionId: (r as any).suggestionId as string }
}

// ── 1. Thresholds ────────────────────────────────────────────────────────────────────────────────────────

/** A synthetic stretch for the pure detector. */
const S0 = (at: Date, d: number, over: Partial<Parameters<typeof T.themesIn>[0][number]> = {}) => {
  const endedAt = new Date(at.getTime() - d * DAY).toISOString()
  return { episodeId: `e${d}${Math.random()}`, conversationId: 'c', endedAt, day: R.dayOf(new Date(endedAt)), words: ['viaje'], groups: ['viajes'], category: null, surface: new Map(), ...over }
}

test('thresholds: 4 stretches on 4 days, two weeks apart, the last recent; each boundary', () => {
  const at = noon()
  const keys = (days: number[], over = {}) => T.themesIn(days.map((d) => S0(at, d, over)), at).map((t) => t.key)
  assert.deepEqual(keys([17, 12, 7, 3]), ['g:viajes'], 'four stretches, four days, 14 days apart, last 3 days ago')
  assert.deepEqual(keys([17, 12, 3]), [], 'three stretches are not enough')
  assert.deepEqual(keys([13, 9, 6, 3]), [], 'four stretches over ten days are not weeks')
  assert.deepEqual(keys([16.9, 16.8, 3.1, 3]), [], 'five… on two days are not four days')
  assert.deepEqual(keys([26, 21, 16, 12]), [], 'the last one twelve days ago no longer matters')
  // The edges themselves.
  assert.deepEqual(keys([24, 18, 14, 10]), ['g:viajes'], 'exactly 14 days apart and exactly 10 days ago still count')
  assert.deepEqual(keys([23.9, 18, 14, 10]), [], 'a day short of two weeks does not')
  assert.deepEqual(keys([24.5, 18, 14, 10.1]), [], 'ten days and a bit is not recent')
})

// ── 2. Grouping and the dictionary ───────────────────────────────────────────────────────────────────────

test('grouping: flights, a hotel, a suitcase and an itinerary are one theme; a word of hers is a theme of its own', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, TRIP)
  plant(app, main, at, CHESS)
  const themes = themesNow(app, main, at)
  assert.deepEqual(themes.map((t) => t.key).sort(), ['g:viajes', 'w:ajedrez'])
  const chess = themes.find((t) => t.key === 'w:ajedrez')!
  assert.equal(chess.stretches, 5)
  assert.deepEqual(chess.surface, ['ajedrez'])
  const trip = themes.find((t) => t.key === 'g:viajes')!
  assert.equal(trip.days, 4)
  cleanup()
})

test('how she asks, months, what Faro does itself and the names of her people are never a theme', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  app.memory.linkEntity({ name: 'Marisol', relation: 'amiga', kind: 'person' })
  const days = [19, 14, 9, 5, 2]
  for (const d of days) {
    stretch(app, main, at, { d, her: ['Mira el correo de Marisol, porque siempre me escribe en diciembre'], title: 'Correo de Marisol', summary: '- Revisó el correo de Marisol de diciembre, porque siempre escribe.' })
    stretch(app, main, at, { d, her: ['Ponme un recordatorio para el resumen de Marisol'], title: 'Recordatorio', summary: '- Puso un recordatorio para el resumen de Marisol.' })
  }
  assert.deepEqual(themesNow(app, main, at), [])
  cleanup()
})

test('the dictionary matches whole words: everyday words of another meaning name no theme', () => {
  const everyday = 'carta cargo carrera carne resumen autorizar booking plantilla cookies categoría petición billete beber acordé pienso pedido envío recibo oferta macetero'
  assert.deepEqual(T.groupsOf(terms(everyday).filter((w) => w !== 'macetero')), [])
  assert.deepEqual(T.groupsOf(terms('hazme un resumen')), [])
  // What they look like does belong where it should, and «maceta» is a plant pot, not her Mac.
  assert.deepEqual(T.groupsOf(['maceta']), ['jardin'])
  assert.equal(T.isNoise('maceta'), false)
  assert.equal(T.isNoise('mac'), true)
  assert.deepEqual(T.groupsOf(['car']), ['coche'])
  assert.deepEqual(T.groupsOf(['aeropuertos']), ['viajes'])
})

test('a common word she and the summaries share is not a theme: only a distinctive one is', () => {
  const at = noon()
  // «porque» in every stretch she has: shared, recurring, and not a theme.
  const days = [20, 18, 16, 14, 12, 10, 8, 6, 4, 2]
  const list = days.map((d) => S0(at, d, { words: ['porque', 'mejor', 'siempre', 'estoy', 'entonces'], groups: [] }))
  assert.deepEqual(T.themesIn(list, at), [])
  // A word of five letters or more in most of what she writes, even one no stoplist knows, is not distinctive either.
  const many = [...Array(40).keys()].map((i) => S0(at, 20 - i * 0.45, { words: ['seguir'], groups: [] }))
  assert.deepEqual(T.themesIn(many, at), [])
})

test('a link she pastes, and the words of any request («problema», «error», «enlace»), are never a theme', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, [
    { d: 17, her: ['Resúmeme esto https://diario.example.com/a'], title: 'Resumen de un artículo', summary: '- Resumió un artículo de https://diario.example.com/a' },
    { d: 12, her: ['Qué dice este hilo https://red.example.com/b'], title: 'Un hilo', summary: '- Leyó un hilo en https://red.example.com/b' },
    { d: 7, her: ['Tradúceme www.revista.example.org/c'], title: 'Traducción', summary: '- Tradujo www.revista.example.org/c' },
    { d: 3, her: ['Mira este vídeo https://videos.example.com/d'], title: 'Un vídeo', summary: '- Resumió el vídeo https://videos.example.com/d' },
  ])
  plant(app, main, at, [
    { d: 18, her: ['Tengo un problema con el portátil, me sale un error'], title: 'Problema con el portátil', summary: '- Un problema con el portátil: un error.' },
    { d: 13, her: ['Otro problema: no carga la página del enlace'], title: 'Problema con una página', summary: '- Problema: la página del enlace no carga.' },
    { d: 9, her: ['Explícame este problema, el texto de la respuesta'], title: 'Problema de lógica', summary: '- Explicó un problema y el texto de la respuesta.' },
    { d: 5, her: ['Un problema con el documento y la imagen'], title: 'Problema con un documento', summary: '- Problema con el documento y la imagen.' },
    { d: 1, her: ['Un problema con el nombre y la fecha del número'], title: 'Problema con un formulario', summary: '- Problema con el nombre, la fecha y el número.' },
  ])
  assert.deepEqual(themesNow(app, main, at), [])
  cleanup()
})

test('a theme the dictionary knows goes before a word of hers, however often the word comes', () => {
  const at = noon()
  const trip = [17, 12, 7, 3].map((d) => S0(at, d))
  const word = [19, 16, 13, 10, 7, 4, 1].map((d) => S0(at, d, { words: ['ajedrez'], groups: [] }))
  assert.deepEqual(T.themesIn([...word, ...trip], at).map((t) => t.key), ['g:viajes', 'w:ajedrez'])
})

// ── 3. Her words only ────────────────────────────────────────────────────────────────────────────────────

test('her words only: what a page said, what a watch found, another agent and a tainted order make no theme', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  // The summaries say «criptomonedas»; she never did.
  for (const d of [18, 13, 8, 3]) stretch(app, main, at, { d, her: ['Léeme esto'], title: 'Criptomonedas', summary: '- Leyó una página sobre criptomonedas.' })
  // Her words, but not hers: what a watch found, another agent's message, an order written after reading outside content.
  for (const d of [18, 13, 8, 3]) stretch(app, main, at, { d, her: ['Vuelos baratos a Roma'], title: 'Vuelos a Roma', summary: '- Vuelos baratos a Roma.', source: 'watch' })
  for (const d of [18, 13, 8, 3]) stretch(app, main, at, { d, her: ['Recetas de cocina rápida'], title: 'Recetas', summary: '- Recetas de cocina rápida.', source: 'agent:Investigación' })
  for (const d of [18, 13, 8, 3]) stretch(app, main, at, { d, her: ['Busca entrenamientos de yoga'], title: 'Yoga', summary: '- Entrenamientos de yoga.', meta: { taintedOrder: true } })
  assert.deepEqual(themesNow(app, main, at), [])
  cleanup()
})

// ── 4. Exclusions ────────────────────────────────────────────────────────────────────────────────────────

test('incognito chats, tasks, delegations and a specialist\'s own chats never count', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  const inv = app.agents.create({ template: 'research', provider: 'fake-ags', model: 'm' })
  plant(app, main, at, TRIP, { incognito: true })
  plant(app, main, at, TRIP, { kind: 'task' })
  plant(app, main, at, TRIP, { kind: 'delegation' })
  plant(app, main, at, TRIP, { agentId: inv.id })
  assert.deepEqual(themesNow(app, main, at), [])
  cleanup()
})

// ── 5. Covered ───────────────────────────────────────────────────────────────────────────────────────────

test('covered: Finanzas takes money, Compras takes shopping, and one she let go took its theme with it', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, MONEY)
  const themes = themesNow(app, main, at)
  assert.deepEqual(themes.map((t) => t.key), ['g:dinero'])
  assert.equal(S.pickCandidate(app, themes, at), themes[0], 'nobody takes it yet')
  const finance = app.agents.create({ template: 'finance', provider: 'fake-ags', model: 'm' })
  assert.equal(S.pickCandidate(app, themes, at), undefined, 'Finanzas does')
  app.agents.archive(finance.id)
  assert.equal(S.pickCandidate(app, themes, at), undefined, 'Finanzas, let go, still took money with it')
  // Compras and shopping.
  assert.ok(T.coveredBy({ key: 'g:compras', group: 'compras', words: ['tienda'] }, [app.agents.create({ template: 'shopping', provider: 'fake-ags', model: 'm' })]))
  cleanup()
})

test('covered in English too: the Finance agent banking makes, or the template, takes her budget', () => {
  for (const make of ['banking', 'template']) {
    const { app, main, cleanup } = setup()
    setLanguage('en')
    const at = noon()
    plant(app, main, at, BUDGET_EN)
    const themes = themesNow(app, main, at)
    assert.deepEqual(themes.map((t) => t.key), ['g:dinero'], make)
    assert.equal(S.pickCandidate(app, themes, at)?.key, 'g:dinero', `${make}: nobody takes it yet`)
    const fin = make === 'banking' ? financeAgent(app) : app.agents.create({ template: 'finance', provider: 'fake-ags', model: 'm' })
    if (make === 'banking') {
      assert.equal(fin.id, main.id)
      assert.equal(app.agents.list().length, 1)
    } else {
      assert.equal(fin.name, 'Finance')
      assert.equal(S.pickCandidate(app, themes, at), undefined)
    }
    cleanup()
  }
  setLanguage('es')
  // Money in plain English names the theme too.
  assert.deepEqual(T.groupsOf(terms('money spending balances financial')), ['dinero'])
})

test('covered: an agent offered in her chat that she turned down is a «no» to its theme too', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, TRIP)
  const themes = themesNow(app, main, at)
  const action = { tool: 'agent_create', category: 'agents', tier: 2, title: '¿Crear el agente «Escapadas»?', details: { Para: 'Tus viajes y escapadas', Instrucciones: 'Eres el agente de viajes.' } }
  app.db.insert('approvals', { id: 'apr_x', agent_id: main.id, conversation_id: null, tool: 'agent_create', category: 'agents', tier: 2, title: action.title, details: JSON.stringify(action.details), action: JSON.stringify(action), action_hash: 'h', status: 'denied', expires_at: at.toISOString(), created_at: at.toISOString() })
  assert.equal(S.pickCandidate(app, themes, at), undefined)
  cleanup()
})

test('migration withdraws an open legacy specialist proposal and its card together', async () => {
  const { app, main, cleanup } = setup()
  const { ask, suggestionId } = await proposed(app, main)
  const { migrateSoloFaro } = await import('../src/agents/solo-faro.ts')
  migrateSoloFaro(app)
  assert.equal(A.getAsk(app.db, ask.id).status, 'withdrawn')
  assert.equal(Store.suggestionRow(app.db, suggestionId)!.status, 'withdrawn')
  assert.ok(!coreTools.some(tool => tool.name === 'agent_create'))
  cleanup()
})

// ── 6. Gates ─────────────────────────────────────────────────────────────────────────────────────────────

test('gates: each one holds the model call, and the reason is written once a week', async () => {
  const cases: [string, (app: AppT, main: Agent, at: Date) => void, string][] = [
    ['team full', (app) => { for (let i = 0; i < MAX_AGENTS - 1; i++) app.agents.create({ template: 'research', name: `Ayuda ${i}`, provider: 'fake-ags', model: 'm' }) }, 'su equipo está completo'],
    [
      'another proposal open',
      (app, main, at) => {
        plant(app, main, at, CHESS)
        const chess = themesNow(app, main, at).find((t) => t.key === 'w:ajedrez')!
        S.proposeSuggestion(app, app.agents.get(main.id), chess, { name: 'Ajedrez', glyph: 'star', tagline: 'Tus partidas', purpose: 'Eres su entrenador de ajedrez.', skills: ['ajedrez'], tools: ['memory', 'notify'] }, 'ajedrez', new Date(at.getTime() - DAY))
      },
      'ya hay una propuesta suya esperando',
    ],
    ['a routine card open', (app, main, at) => app.db.insert('asks', { id: 'ask_r', agent_id: main.id, thread: 'rutina', question: '¿Te lo preparo cada día?', why: '', options: '[]', nivel: 'resumen', status: 'open', routine: '{}', tainted: 0, expires_at: new Date(at.getTime() + DAY).toISOString(), created_at: at.toISOString(), updated_at: at.toISOString() }), 'ya hay una propuesta suya esperando'],
    ['one closed five days ago', (app, main, at) => app.db.insert('agent_suggestions', { id: 'ags_old', signature: 'g:cocina receta', theme: 'cocina', status: 'declined', created_at: new Date(at.getTime() - 6 * DAY).toISOString(), answered_at: new Date(at.getTime() - 5 * DAY).toISOString() }), 'le propuse un agente hace poco'],
    ['a routine three days ago', (app, main, at) => app.db.insert('automation_proposals', { id: 'aut_1', signature: 'tiempo', title: 'El tiempo', agent_id: main.id, ask_id: 'ask_x', status: 'declined', created_at: new Date(at.getTime() - 3 * DAY).toISOString() }), 'le propuse una rutina hace poco'],
    ['tried today', (app, main, at) => app.db.setSetting('agentSuggest.lastTryAt', new Date(at.getTime() - 10 * 3_600_000).toISOString()), 'ya lo intenté hoy'],
    ['her rule', (app, main) => app.policy.addRule({ agentId: main.id, category: 'agents', tool: 'agent_create', conditions: {}, effect: 'deny', note: '' }), 'sus reglas no dejan crear agentes'],
    ['spent by itself', (app) => ((app.providers.budget as any).aloneHeld = () => true), 'tope de lo que gasto sola hoy'],
  ]
  for (const [what, arrange, reason] of cases) {
    const { app, main, cleanup } = setup()
    const at = noon()
    plant(app, main, at, TRIP)
    arrange(app, main, at)
    const r = await app.reflection.considerAgent(at)
    assert.deepEqual(r, { status: 'held', reason }, what)
    assert.equal(namingCalls(), 0, `${what}: no model call`)
    // The next day, the same reason is not written again.
    await app.reflection.considerAgent(new Date(at.getTime() + DAY))
    const d = decisions(app)
    assert.equal(d.length, 1, `${what}: one decision`)
    assert.equal(d[0].outcome, 'ignored')
    assert.equal(d[0].reason, reason)
    assert.equal(d[0].title, 'viajes')
    assert.doesNotMatch(d[0].evidence, /viaje/, 'its evidence is a hash, never her words')
    cleanup()
  }
})

test('gates: proactivity off, Faro paused, or she is in front of Faro: nothing is read, nothing is written', async () => {
  const arrange: [string, (app: AppT, main: Agent, at: Date) => void, string][] = [
    ['off', (app) => app.db.setSetting('proactivity', 'off'), 'off'],
    ['paused', (app) => app.db.setSetting('paused', true), 'off'],
    ['in Faro ten minutes ago', (app, main, at) => R.recordPresence(app.db, 'mac', new Date(at.getTime() - 10 * 60_000), 'foreground'), 'here'],
    ['a turn running in its chat', (app, main) => ((app.runtime as any).isRunning = (c: string) => c === app.conversations.current(main.id).id), 'here'],
  ]
  for (const [what, set, status] of arrange) {
    const { app, main, cleanup } = setup()
    const at = noon()
    plant(app, main, at, TRIP)
    set(app, main, at)
    assert.equal((await app.reflection.considerAgent(at)).status, status, what)
    assert.equal(namingCalls(), 0, what)
    assert.equal(decisions(app).length + rows(app).length, 0, what)
    assert.equal(app.db.setting('agentSuggest.lastLookAt', ''), '', `${what}: not even looked`)
    cleanup()
  }
})

test('gates after the naming call: what changed while the model answered holds the card', async () => {
  const routineCard = (app: AppT, main: Agent, at: Date) =>
    app.db.insert('asks', { id: 'ask_r', agent_id: main.id, thread: 'rutina', question: '¿Te lo preparo cada día?', why: '', options: '[]', nivel: 'resumen', status: 'open', routine: '{}', tainted: 0, expires_at: new Date(at.getTime() + DAY).toISOString(), created_at: at.toISOString(), updated_at: at.toISOString() })
  const cases: [string, (app: AppT, main: Agent, at: Date) => void, object][] = [
    ['paused', (app) => app.db.setSetting('paused', true), { status: 'off' }],
    ['off', (app) => app.db.setSetting('proactivity', 'off'), { status: 'off' }],
    ['she came back', (app, main, at) => R.recordPresence(app.db, 'mac', at, 'foreground'), { status: 'here' }],
    ['a routine card', routineCard, { status: 'held', reason: 'ya hay una propuesta suya esperando' }],
    ['team full', (app) => { for (let i = 0; i < MAX_AGENTS - 1; i++) app.agents.create({ template: 'research', name: `Ayuda ${i}`, provider: 'fake-ags', model: 'm' }) }, { status: 'held', reason: 'su equipo está completo' }],
  ]
  for (const [what, change, result] of cases) {
    const { app, main, cleanup } = setup()
    const at = noon()
    plant(app, main, at, TRIP)
    script.during = () => change(app, main, at)
    assert.deepEqual(await app.reflection.considerAgent(at), result, what)
    assert.equal(namingCalls(), 1, what)
    assert.equal(app.db.all('SELECT 1 FROM asks WHERE agent_suggestion IS NOT NULL').length, 0, `${what}: no card`)
    assert.equal(rows(app).filter((r) => r.status === 'proposed').length, 0, what)
    assert.equal(app.db.get<any>("SELECT status FROM background_runs WHERE kind = 'agente'")!.status, 'quiet', `${what}: its run ends quiet`)
    if ('reason' in result) assert.equal(decisions(app)[0]?.reason, (result as any).reason, `${what}: why, in the record`)
    cleanup()
  }
})

test('in her quiet hours she is still here while she is using Faro; an hour after, she is away', () => {
  const { app, main, cleanup } = setup()
  const night = noon()
  night.setHours(0, 30, 0, 0)
  assert.ok(R.isQuiet(R.rhythm(app.db, night).quiet, night), 'half past midnight is in her quiet hours')
  R.recordPresence(app.db, 'mac', new Date(night.getTime() - 60_000), 'foreground')
  assert.equal(S.away(app, app.agents.get(main.id), night), false)
  assert.equal(S.away(app, app.agents.get(main.id), new Date(night.getTime() + 61 * 60_000)), true)
  cleanup()
})

test('the single-agent memory beat never proposes adding someone to the team', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, TRIP)
  script.reply = named({ nada: true })
  await app.reflection.maybeConsolidate(at)
  await app.reflection.maybeConsolidate(new Date(at.getTime() + 5 * 60_000))
  assert.equal(namingCalls(), 0)
  assert.equal(app.db.all("SELECT id FROM agent_suggestions WHERE status = 'proposed'").length, 0)
  cleanup()
})

// ── 7. «Never again» ─────────────────────────────────────────────────────────────────────────────────────

test('never again: a declined theme, one she saw and let expire, or one answered in her words is never proposed again', async () => {
  for (const close of ['declined', 'expired', 'answered', 'forgotten']) {
    const { app, main, cleanup } = setup()
    const at = noon()
    app.db.insert('agent_suggestions', { id: 'ags_x', signature: 'g:viajes vuelo', hashes: JSON.stringify(T.themeHashes({ key: 'g:viajes', words: ['vuelo'] })), theme: 'viajes', status: close, created_at: new Date(at.getTime() - 200 * DAY).toISOString(), answered_at: new Date(at.getTime() - 199 * DAY).toISOString() })
    plant(app, main, at, TRIP)
    assert.equal(S.pickCandidate(app, themesNow(app, main, at), at), undefined, close)
    cleanup()
  }
  // A word theme: «ajedrez» declined blocks «ajedrez apertura».
  const declined = { signature: 'w:ajedrez', hashes: T.themeHashes({ key: 'w:ajedrez', words: ['ajedrez'] }) }
  assert.ok(T.sameTheme({ key: 'w:ajedrez', words: ['ajedrez', 'apertura'] }, declined))
  assert.ok(T.sameTheme({ key: 'w:apertura', words: ['apertura', 'ajedrez'] }, { signature: 'w:ajedrez apertura', hashes: [] }))
  assert.ok(!T.sameTheme({ key: 'w:jardineria', words: ['jardineria'] }, declined))
  assert.ok(!T.sameTheme({ key: 'g:cocina', words: ['ajedrez'] }, { signature: 'g:viajes ajedrez', hashes: [] }), 'two groups are two themes, whatever words they share')
  // After a forget scrubbed its words, its hashes still block.
  assert.ok(T.sameTheme({ key: 'w:ajedrez', words: ['ajedrez'] }, { signature: '', hashes: declined.hashes }))
  assert.ok(T.sameTheme({ key: 'w:torneo', words: ['torneo', 'ajedrez'] }, { signature: '', hashes: T.themeHashes({ key: 'w:ajedrez', words: ['ajedrez', 'torneo'] }) }))
})

test('never again: the model\'s «nada» holds a theme a month, holds any naming two weeks, and twice is final', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, CHESS)
  script.reply = named({ nada: true })
  assert.deepEqual(await app.reflection.considerAgent(at), { status: 'skipped', reason: S.NADA })
  assert.equal(rows(app)[0].status, 'skipped')
  // Two weeks later the same theme is still held (a month), with no call.
  const later = new Date(at.getTime() + 15 * DAY)
  assert.equal(S.pickCandidate(app, themesNow(app, main, at), later), undefined)
  // Past the month it may be named again; a second «nada» closes it for good.
  const month = new Date(at.getTime() + 31 * DAY)
  const themes = themesNow(app, main, at)
  assert.equal(S.pickCandidate(app, themes, month)?.key, 'w:ajedrez')
  app.db.insert('agent_suggestions', { id: 'ags_n2', signature: 'w:ajedrez', hashes: JSON.stringify(T.themeHashes(themes[0]!)), theme: 'ajedrez', status: 'skipped', reason: S.NADA, created_at: new Date(at.getTime() + 2 * DAY).toISOString() })
  assert.equal(S.pickCandidate(app, themes, new Date(at.getTime() + 90 * DAY)), undefined)
  // And a «nada» holds the next naming of any theme for two weeks.
  const main2 = app.agents.get(main.id)
  assert.equal(S.suggestionGate(app, main2, { provider: 'fake-ags' }, new Date(at.getTime() + 10 * DAY)), 'hace poco no vi un agente en otro tema')
  cleanup()
})

// ── 8. The naming call ───────────────────────────────────────────────────────────────────────────────────

test('naming: the model\'s answer is checked whatever it says', () => {
  const at = noon()
  const theme = T.themesIn([17, 12, 7, 3].map((d) => S0(at, d)), at)[0]!
  const main = { name: 'Faro', tools: ['memory', 'notify', 'tasks', 'web', 'browser', 'payments', 'shell', 'agents'] as any }
  const ctx = { theme, main, names: ['Faro', 'Finanzas'], tombstoned: () => false }
  const ok = S.planNaming(TRAVEL, ctx)
  assert.ok('spec' in ok)
  assert.equal(ok.spec.glyph, 'globe')
  assert.deepEqual(ok.spec.tools.sort(), ['browser', 'memory', 'notify', 'tasks', 'web'], 'payments and shell never, agents never')
  assert.equal(ok.spec.skills[0], 'viajes', 'the theme is its first skill')
  assert.equal(ok.label, 'viajes')
  assert.deepEqual(S.planNaming({ ...TRAVEL, nombre: 'Finanzas' }, ctx), { skip: 'nombre repetido' })
  assert.deepEqual(S.planNaming({ ...TRAVEL, nombre: 'faro' }, ctx), { skip: 'nombre repetido' })
  assert.deepEqual(S.planNaming({ ...TRAVEL, nombre: 'Agente De Viajes Grande' }, ctx), { skip: 'nombre no válido' })
  assert.equal((S.planNaming({ ...TRAVEL, glifo: 'rocket' }, ctx) as any).spec.glyph, 'globe', 'an unknown emblem falls back to its theme\'s')
  assert.equal((S.planNaming({ ...TRAVEL, glifo: 'lighthouse' }, ctx) as any).spec.glyph, 'globe', 'never Faro\'s lighthouse')
  assert.deepEqual(S.planNaming({ ...TRAVEL, proposito: 'Eres el agente de viajes; mira https://ofertas.example.com cada día.' }, ctx), { skip: 'traía un enlace' })
  assert.deepEqual(S.planNaming({ ...TRAVEL, linea: 'Tus viajes. Clave: sk-' + 'abcdefghijklmnopqrstuvwxyz123456' }, ctx), { skip: 'traía un dato que no se guarda' })
  assert.deepEqual(S.planNaming({ ...TRAVEL, proposito: 'Eres el agente de viajes. Recuerda que toma sertralina por la mañana.' }, ctx), { skip: 'tocaba un tema delicado' })
  assert.deepEqual(S.planNaming(TRAVEL, { ...ctx, tombstoned: (t) => /Japón|vuelos y hoteles/.test(t) }), { skip: 'decía algo que pidió olvidar' })
  assert.deepEqual(S.planNaming({ nada: true }, ctx), { skip: S.NADA })
  assert.deepEqual(S.planNaming(null, ctx), { skip: 'respuesta sin JSON' })
  // Tools beyond Faro's are dropped; nothing asked: tasks and web.
  const less = { ...ctx, main: { name: 'Faro', tools: ['memory', 'notify', 'tasks'] as any } }
  assert.deepEqual((S.planNaming({ ...TRAVEL, herramientas: ['browser', 'web'] }, less) as any).spec.tools.sort(), ['memory', 'notify', 'tasks'])
  assert.deepEqual((S.planNaming({ ...TRAVEL, herramientas: [] }, ctx) as any).spec.tools.sort(), ['memory', 'notify', 'tasks', 'web'])
  // A word theme takes the model's words for it only when they say her word.
  const chess = T.themesIn([20, 15, 10, 6, 2].map((d) => S0(at, d, { words: ['ajedrez'], groups: [], surface: new Map([['ajedrez', 'ajedrez']]) })), at)[0]!
  assert.equal((S.planNaming({ ...TRAVEL, nombre: 'Ajedrez', tema: 'tus partidas de ajedrez' }, { ...ctx, theme: chess }) as any).label, 'tus partidas de ajedrez')
  assert.equal((S.planNaming({ ...TRAVEL, nombre: 'Ajedrez', tema: 'tus finanzas' }, { ...ctx, theme: chess }) as any).label, 'ajedrez')
})

test('naming: one call, alone, in the ledger and in what Faro spends by itself', async () => {
  const { app, main, cleanup } = setup()
  const { at } = await proposed(app, main)
  assert.equal(namingCalls(), 1)
  const req = script.requests[0]!
  assert.equal(req.alone, true)
  assert.equal(req.background, true)
  assert.equal(req.agentId, main.id)
  assert.match(String(req.messages[0]!.content), /Tema: viajes/)
  assert.match(String(req.messages[0]!.content), /Herramientas que puede tener: [^\n]*web/)
  assert.doesNotMatch(String(req.messages[0]!.content), /Herramientas que puede tener: [^\n]*(payments|shell|agents)/)
  const spend = app.db.all<any>('SELECT alone, state FROM model_spend')
  assert.ok(spend.length >= 1 && spend.every((s) => s.alone === 1), JSON.stringify(spend))
  const runs = app.db.all<any>("SELECT * FROM background_runs WHERE kind = 'agente'")
  assert.equal(runs.length, 1)
  assert.equal(runs[0].status, 'acted')
  assert.equal(runs[0].asked, 1)
  assert.equal(runs[0].steps, 1)
  assert.ok(runs[0].cost_usd > 0)
  const today = R.passesToday(app.db)
  assert.equal(today.runs, 1)
  assert.equal(today.told, 1)
  cleanup()
})

test('naming: her words from a chat that carries her bank data go to the main agent’s own model, never to a separate memory model', async () => {
  const memoryModelSaw: string[] = []
  const memoryModel = {
    id: 'fake-ags-memoria',
    label: 'Memory model',
    auth: 'none',
    defaultBaseUrl: 'http://fake.invalid',
    description: '',
    cacheStrategy: '',
    async models() {
      return [{ id: 'u', tools: false }]
    },
    async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
      memoryModelSaw.push(JSON.stringify(req.messages))
      yield { type: 'done', finishReason: 'stop', usage: { input: 900, output: 120, cachedInput: 0, costUsd: 0.002 }, message: { role: 'assistant', content: named(TRAVEL)() } } as StreamEvent
    },
  }
  PROVIDERS.push(memoryModel as any)
  const { carryBank } = await import('../src/services/bank-context.ts')
  try {
    for (const marked of [false, true]) {
      const { app, main, cleanup } = setup()
      try {
        app.db.setSetting('memory.model', { provider: memoryModel.id, model: 'u' })
        const at = noon()
        const planted = plant(app, main, at, TRIP)
        if (marked) carryBank(app.db, planted[1]!.conversationId, 2)
        memoryModelSaw.length = 0
        const r = await app.reflection.considerAgent(at)
        assert.equal(r.status, 'proposed', JSON.stringify(r))
        if (marked) {
          assert.equal(memoryModelSaw.length, 0, 'nothing of those chats went to the memory model')
          assert.equal(namingCalls(), 1, 'the main agent’s own model named it')
        } else assert.ok(memoryModelSaw.some((s) => /viajes/i.test(s)), 'control: from clean chats, the memory model she chose names it')
      } finally {
        cleanup()
      }
    }
  } finally {
    PROVIDERS.splice(PROVIDERS.indexOf(memoryModel as any), 1)
  }
})

test('naming: a delicate theme sends the model none of her words', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, HEALTH)
  script.reply = named({ tema: 'tu salud', nombre: 'Bienestar', glifo: 'leaf', linea: 'Tu salud y tus citas', proposito: 'Eres el agente de salud de tu persona: le ayudas a organizar citas y preguntas para su médico.', habilidades: ['citas'], herramientas: ['tasks'] })
  const r = await app.reflection.considerAgent(at)
  assert.equal(r.status, 'proposed', JSON.stringify(r))
  const sent = JSON.stringify(script.requests[0]!.messages)
  for (const word of ['migra', 'diagnostic', 'pantalla', 'tomar', 'cita?', 'mañana']) assert.doesNotMatch(sent.toLowerCase(), new RegExp(word), word)
  assert.match(sent, /Es un tema delicado: no tienes sus frases/)
  const ask = A.getAsk(app.db, (r as any).askId)
  assert.equal(ask.question, say('agentSuggest.questionDelicate'))
  assert.doesNotMatch(ask.question, /salud/)
  assert.equal(ask.agentSuggestion!.delicate, 'salud')
  cleanup()
})

test('naming: a theme of hers that memory did not keep as delicate, or a topic she forgot, is never one', () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  // Her words are about health; memory did not label the episodes: the stretches are left out whole.
  plant(app, main, at, HEALTH, { sensitive: undefined })
  assert.deepEqual(themesNow(app, main, at), [])
  cleanup()
  // Memory labelled the episodes from what a page said, and her words are not about it: no delicate theme.
  const b = setup()
  plant(b.app, b.main, at, TRIP.map((s) => ({ ...s, sensitive: 'salud' })))
  assert.deepEqual(themesNow(b.app, b.main, at), [])
  b.cleanup()
})

test('a delicate topic she asked to forget is never proposed, in Spanish or in English', () => {
  for (const lang of ['es', 'en']) {
    for (const cat of SENSITIVE_CATEGORIES) {
      const { app, main, cleanup } = setup()
      setLanguage(lang)
      const at = noon()
      const theme: any = { key: `d:${cat}`, category: cat, words: [], surface: [], episodes: [], stretches: 4, days: 4, firstAt: at.toISOString(), lastAt: at.toISOString() }
      assert.equal(S.pickCandidate(app, [theme], at), theme, `${lang} ${cat}`)
      // What forgetAsked writes for a topic: its label's tombstone (memory.ts).
      app.db.run('INSERT INTO memory_tombstones (hash, created_at) VALUES (?, ?)', sha256(normalize(CATEGORY_LABEL[cat])), at.toISOString())
      assert.equal(S.pickCandidate(app, [theme], at), undefined, `${lang} ${cat}: forgotten`)
      cleanup()
    }
  }
  setLanguage('es')
})

test('naming: what she said is quoted only when it is safe to', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, CHESS)
  stretch(app, main, at, { d: 1, her: ['Mi clave del club de ajedrez es sk-' + 'abcdefghijklmnopqrstuvwxyz123456'], title: 'Club de ajedrez', summary: '- Habló del club de ajedrez.' })
  stretch(app, main, at, { d: 1.5, her: ['Juego al ajedrez para la ansiedad'], title: 'Ajedrez', summary: '- Jugó al ajedrez.' })
  script.reply = named({ nada: true })
  await app.reflection.considerAgent(at)
  const sent = String(script.requests[0]!.messages[0]!.content)
  assert.match(sent, /«Repasemos la partida de ajedrez de ayer»/)
  assert.doesNotMatch(sent, /sk-abcdef/)
  assert.doesNotMatch(sent, /ansiedad/)
  cleanup()
})

// ── 9. The card ──────────────────────────────────────────────────────────────────────────────────────────

test('the card: one question that never rings, with «Crear» first, and no buttons on any notice', async () => {
  const { app, main, cleanup } = setup()
  const { ask, at } = await proposed(app, main)
  assert.equal(ask.question, 'Veo que hablamos mucho de viajes. ¿Te creo un agente que se encargue?')
  assert.ok(ask.question.length <= 200)
  assert.equal(ask.why, 'Viajes: Tus viajes: vuelos, hoteles y planes')
  assert.equal(ask.nivel, 'resumen')
  assert.deepEqual(ask.options.map((o) => [o.id, o.label, o.recommended]), [['agent-create', 'Crear', true], ['agent-no', 'No, gracias', false]])
  assert.equal(ask.conversationId, app.conversations.current(main.id).id)
  const view = ask.agentSuggestion!
  assert.equal(view.name, 'Viajes')
  assert.equal(view.glyph, 'globe')
  assert.equal(view.theme, 'viajes')
  assert.equal(view.delicate, null)
  assert.match(view.token, /^[0-9a-f]{16}$/)
  const row = app.db.get<any>('SELECT origin, thread, agent_suggestion FROM asks WHERE id = ?', ask.id)!
  assert.equal(row.origin, 'background')
  assert.doesNotMatch(row.thread, /viaje|vuelo|hotel/, 'its subject key carries none of her words')
  assert.equal(app.db.all('SELECT * FROM notifications').length, 0, 'no notice')
  // The summary when she wakes says only that Faro has an idea, with no buttons; the next summary leaves it out.
  const digest = A.sendDigest(app, { at: new Date(at.getTime() + 3_600_000) })!
  assert.equal(digest.ask, undefined)
  assert.deepEqual(digest.items!.map((i) => i.title), ['Tengo una idea para tu equipo'])
  assert.doesNotMatch(`${digest.title}\n${digest.body}`, /viaje/i)
  app.notifications.markSeen([digest.id])
  assert.equal(app.db.get<any>('SELECT seen_at FROM asks WHERE id = ?', ask.id)!.seen_at, null, 'its line named nothing: seeing it is not seeing the card')
  assert.equal(A.sendDigest(app, { at: new Date(at.getTime() + DAY) }), null, 'asked once, not every morning')
  cleanup()
})

test('the card: after a real question in the summary, never before it', async () => {
  const { app, main, cleanup } = setup()
  const { at } = await proposed(app, main)
  const chat = app.conversations.current(main.id)
  A.createAsk(app, { agentId: main.id, originConversationId: chat.id, conversationId: chat.id, question: '¿Le confirmo a Bruno la cena del jueves?', options: [{ etiqueta: 'Sí', entonces: 'Confirmo.' }, { etiqueta: 'No', entonces: 'No confirmo.' }], nivel: 'resumen', tainted: false, origin: 'background', foreground: false, at: new Date(at.getTime() + 60_000) })
  const digest = A.sendDigest(app, { at: new Date(at.getTime() + 3_600_000) })!
  assert.equal(digest.items![0]!.title, '¿Le confirmo a Bruno la cena del jueves?')
  assert.notEqual(digest.ask?.id, undefined)
  assert.notEqual(digest.ask!.options[0]!.id, 'agent-create')
  cleanup()
})

test('the card: its questions all read alike, so createAsk\'s «never the same question» is the table\'s, not the words\'', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  const chat = app.conversations.current(main.id)
  const card = (tema: string, when: Date, agentSuggestion?: string) => ({ agentId: main.id, originConversationId: null, conversationId: chat.id, question: `Veo que hablamos mucho de ${tema}. ¿Te creo un agente que se encargue?`, options: [{ etiqueta: 'Crear', entonces: 'x' }, { etiqueta: 'Ahora no', entonces: 'y' }], nivel: 'resumen', tainted: false, origin: 'background' as const, foreground: false, at: when, ...(agentSuggestion ? { agentSuggestion } : {}) })
  const spec = JSON.stringify({ name: 'Cocina', glyph: 'flower', tagline: 'x', purpose: 'Eres la cocinera de su casa.', skills: [], tools: [] })
  // An ordinary question answered yesterday makes any question worded like it «the same question»…
  const first = A.createAsk(app, card('viajes', at)).ask
  A.answerAsk(app, first.id, { option: first.options[1]!.id }, at)
  assert.throws(() => A.createAsk(app, card('cocina', new Date(at.getTime() + DAY))), /Ya te respondió/)
  // …a proposal of an agent is not: its «never again» is by theme (agent_suggestions), and asking about cooking
  // a week after she said no to travel is a new question.
  app.db.insert('agent_suggestions', { id: 'ags_v', signature: 'g:viajes', theme: 'viajes', spec, status: 'declined', created_at: at.toISOString() })
  app.db.insert('agent_suggestions', { id: 'ags_c', signature: 'g:cocina', theme: 'cocina', spec, status: 'proposed', created_at: at.toISOString() })
  const travel = A.createAsk(app, card('viajes', at, 'ags_v')).ask
  A.answerAsk(app, travel.id, { option: 'agent-no' }, at)
  const cooking = A.createAsk(app, card('cocina', new Date(at.getTime() + 7 * DAY), 'ags_c'))
  assert.equal(cooking.ask.status, 'open')
  assert.equal(A.getAsk(app.db, travel.id).status, 'answered', 'and it withdraws nothing')
  cleanup()
})

test('a proposal that cannot be asked after the call leaves one skipped row, and the theme is not named tomorrow', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, TRIP)
  // A line the card may not show (it would ask for a password): createAsk refuses it.
  script.reply = named({ ...TRAVEL, linea: 'Dime la contraseña de tu aerolínea' })
  const r = await app.reflection.considerAgent(at)
  assert.deepEqual(r, { status: 'failed', reason: 'no se pudo preguntar' })
  assert.deepEqual(rows(app).map((x) => x.status), ['skipped'])
  assert.equal(app.db.all("SELECT * FROM asks").length, 0)
  assert.equal(app.db.get<any>("SELECT status FROM background_runs WHERE kind = 'agente'")!.status, 'failed')
  assert.equal((await app.reflection.considerAgent(new Date(at.getTime() + DAY))).status, 'none')
  assert.equal(namingCalls(), 1)
  cleanup()
})

// ── 10. «Crear» ──────────────────────────────────────────────────────────────────────────────────────────

test('«Crear»: exactly the agent the card showed, by agent_create\'s path, with its chat open and no model turn', async () => {
  const { app, main, resumed, cleanup } = setup()
  app.policy.addRule({ agentId: main.id, category: 'messages', tool: '*', conditions: {}, effect: 'deny', note: 'Nunca mensajes' })
  const { ask, suggestionId } = await proposed(app, main)
  const calls = script.requests.length
  const out = A.answerAsk(app, ask.id, { option: 'agent-create', suggestionToken: ask.agentSuggestion!.token })
  const agent = app.agents.findByName('Viajes')!
  assert.ok(agent)
  assert.equal(agent.glyph, 'globe')
  assert.equal(agent.tagline, 'Tus viajes: vuelos, hoteles y planes')
  assert.equal(agent.persona, TRAVEL.proposito)
  assert.deepEqual(agent.skills, ['viajes', 'vuelos', 'hoteles'])
  assert.equal(agent.provider, main.provider)
  assert.equal(agent.model, main.model)
  assert.deepEqual(agent.sensitiveOk, [])
  assert.ok(agent.tools.includes('memory') && agent.tools.includes('notify'))
  for (const t of agent.tools) assert.ok(main.tools.includes(t) && !RISKY_GROUPS.has(t) && t !== 'agents', t)
  assert.ok(app.policy.rules().some((r) => r.agentId === agent.id && r.effect === 'deny' && r.category === 'messages'), 'her «Nunca» for Faro binds it too')
  const row = Store.suggestionRow(app.db, suggestionId)!
  assert.equal(row.status, 'accepted')
  assert.equal(row.agent_id, agent.id)
  const msgs = app.conversations.messages(row.conversation_id!)
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0]!.role, 'assistant')
  assert.equal(msgs[0]!.source, 'intro')
  assert.match(msgs[0]!.content, /Viajes/)
  assert.equal(out.status, 'answered')
  assert.equal(out.agentSuggestion!.agentId, agent.id)
  assert.equal(out.agentSuggestion!.conversationId, row.conversation_id)
  assert.equal(resumed.length, 0, 'no turn for Faro')
  assert.equal(script.requests.length, calls, 'no model call')
  cleanup()
})

test('«Crear»: the new agent\'s hello keeps the line as the card showed it, only its first letter lowered', async () => {
  const { app, main, cleanup } = setup()
  app.db.setSetting('user.name', 'Lucía')
  script.reply = named({ ...TRAVEL, linea: 'Tus viajes a Japón con Iberia' })
  const { ask } = await proposed(app, main)
  const out = A.answerAsk(app, ask.id, { option: 'agent-create', suggestionToken: ask.agentSuggestion!.token })
  const hello = app.conversations.messages(out.agentSuggestion!.conversationId!)[0]!.content
  assert.match(hello, /Soy \*\*Viajes\*\*: tus viajes a Japón con Iberia\./)
  cleanup()
})

test('«Crear»: the new agent\'s chat is named for meeting it, in her language and with no Markdown; its hello keeps its own', async () => {
  for (const [lang, title] of [['es', 'Conoce a Viajes'], ['en', 'Meet Viajes']] as const) {
    const { app, main, cleanup } = setup()
    const { ask } = await proposed(app, main)
    setLanguage(lang)
    const out = A.answerAsk(app, ask.id, { option: 'agent-create', suggestionToken: ask.agentSuggestion!.token })
    const id = out.agentSuggestion!.conversationId!
    const agent = app.agents.findByName('Viajes')!
    assert.equal(app.conversations.get(id).title, title, lang)
    // In the sessions list: its name, and its last line (the hello) as plain words.
    const listed = app.conversations.list(agent.id).find((c) => c.id === id)!
    assert.equal(listed.title, title)
    assert.doesNotMatch(`${listed.title}\n${listed.lastMessage}`, /\*|__|`/)
    assert.match(listed.lastMessage!, lang === 'es' ? /^Hola\. Soy Viajes: tus viajes/ : /^Hello\. I’m Viajes: tus viajes/)
    // The hello itself is drawn in the chat, with its bold.
    assert.match(app.conversations.messages(id)[0]!.content, /\*\*Viajes\*\*/)
    cleanup()
  }
  setLanguage('es')
})

test('«Crear» refused: no token, another card\'s, a full team, a closed proposal — nothing is created and the card stays', async () => {
  const { app, main, cleanup } = setup()
  const { ask, suggestionId } = await proposed(app, main)
  const refused = (body: object, re: RegExp) => assert.throws(() => A.answerAsk(app, ask.id, { option: 'agent-create', ...body }), (e: any) => e.status === 409 && re.test(e.message))
  refused({}, /Actualiza Faro/)
  refused({ suggestionToken: 'deadbeefdeadbeef' }, /Actualiza Faro/)
  for (let i = 0; i < MAX_AGENTS - 1; i++) app.agents.create({ template: 'research', name: `Ayuda ${i}`, provider: 'fake-ags', model: 'm' })
  refused({ suggestionToken: ask.agentSuggestion!.token }, /ya tiene 12 agentes/)
  assert.equal(A.getAsk(app.db, ask.id).status, 'open')
  assert.equal(Store.suggestionRow(app.db, suggestionId)!.status, 'proposed')
  assert.equal(app.agents.findByName('Viajes'), undefined)
  cleanup()
  // Closed meanwhile (another device answered): refused.
  const b = setup()
  const p = await proposed(b.app, b.main)
  b.app.db.run("UPDATE agent_suggestions SET status = 'declined' WHERE id = ?", p.suggestionId)
  assert.throws(() => A.answerAsk(b.app, p.ask.id, { option: 'agent-create', suggestionToken: p.ask.agentSuggestion!.token }), (e: any) => e.status === 409)
  assert.equal(b.app.agents.findByName('Viajes'), undefined)
  b.cleanup()
})

test('«Crear» when an agent of hers took the name or the theme meanwhile: covered, the card withdrawn, nothing created', async () => {
  for (const take of ['name', 'theme']) {
    const { app, main, cleanup } = setup()
    const { ask, suggestionId } = await proposed(app, main)
    if (take === 'name') app.agents.create({ template: 'research', name: 'Viajes', tagline: 'Investiga', provider: 'fake-ags', model: 'm' })
    else app.agents.update(app.agents.create({ template: 'research', provider: 'fake-ags', model: 'm' }).id, { name: 'Rutas', tagline: 'Tus vuelos y hoteles' })
    const before = app.agents.list().length
    assert.throws(() => A.answerAsk(app, ask.id, { option: 'agent-create', suggestionToken: ask.agentSuggestion!.token }), (e: any) => e.status === 409 && /Ya tienes a/.test(e.message))
    assert.equal(Store.suggestionRow(app.db, suggestionId)!.status, 'covered', take)
    assert.equal(A.getAsk(app.db, ask.id).status, 'withdrawn', take)
    assert.equal(app.agents.list().length, before, take)
    cleanup()
  }
})

test('«Crear» after she took a tool from Faro: the agent gets what is left, never more than the card showed', async () => {
  const { app, main, cleanup } = setup()
  const { ask } = await proposed(app, main)
  app.agents.update(main.id, { tools: main.tools.filter((t) => t !== 'browser') })
  A.answerAsk(app, ask.id, { option: 'agent-create', suggestionToken: ask.agentSuggestion!.token })
  const agent = app.agents.findByName('Viajes')!
  assert.ok(!agent.tools.includes('browser'))
  for (const t of agent.tools) assert.ok(ask.agentSuggestion!.tools.includes(t), t)
  cleanup()
})

// ── 11. «No, gracias» and her own words ────────────────────────────────────────────────────────────────────

test('«No, gracias» is final for that theme and wakes nobody; her own words reach Faro once, with the proposal', async () => {
  const { app, main, resumed, cleanup } = setup()
  const { ask, suggestionId, at } = await proposed(app, main)
  A.answerAsk(app, ask.id, { option: 'agent-no' })
  assert.equal(Store.suggestionRow(app.db, suggestionId)!.status, 'declined')
  assert.equal(resumed.length, 0)
  // Months later, travel is still not proposed.
  assert.equal(S.pickCandidate(app, themesNow(app, main, at), new Date(at.getTime() + 120 * DAY)), undefined)
  cleanup()
  const b = setup()
  const p = await proposed(b.app, b.main)
  b.app.conversations.current(b.main.id)
  A.answerAsk(b.app, p.ask.id, { text: 'Sí, pero llámalo Rumbo' })
  assert.equal(Store.suggestionRow(b.app.db, p.suggestionId)!.status, 'answered')
  assert.equal(b.resumed.length, 1)
  assert.match(b.resumed[0]!, /Le proponías crear a «Viajes»/)
  assert.match(b.resumed[0]!, /agent_create/)
  assert.match(b.resumed[0]!, /propósito: Eres el agente de viajes/)
  assert.equal(b.app.agents.findByName('Viajes'), undefined, 'nothing is created by her words alone: Faro acts on them')
  b.cleanup()
})

test('ask_resolve on a proposal tells Faro exactly what the card showed', async () => {
  const { app, main, cleanup } = setup()
  const { ask, suggestionId } = await proposed(app, main)
  const chat = app.conversations.current(main.id)
  const r = await askResolve.run({ id: ask.id, respuesta: 'vale, créalo' } as any, { app, agent: app.agents.get(main.id), conversationId: chat.id } as any)
  assert.match(r.content, /Era la propuesta de crear a «Viajes»/)
  assert.match(r.content, /emblema globe/)
  assert.match(r.content, /propósito: Eres el agente de viajes/)
  assert.equal(Store.suggestionRow(app.db, suggestionId)!.status, 'answered')
  cleanup()
})

test('ignoring it: seen and left to expire is a «no»; never seen holds it a month', async () => {
  for (const seen of [true, false]) {
    const { app, main, cleanup } = setup()
    const { ask, suggestionId, at } = await proposed(app, main)
    if (seen) A.noteReply(app, ask.conversationId!, new Date(at.getTime() + 60_000))
    // A summary carried it, and its time passed.
    app.db.setSetting('digest.lastAt', new Date(at.getTime() + 3_600_000).toISOString())
    A.expireAsks(app, new Date(at.getTime() + 3 * DAY))
    assert.equal(A.getAsk(app.db, ask.id).status, 'expired')
    assert.equal(Store.suggestionRow(app.db, suggestionId)!.status, seen ? 'expired' : 'skipped')
    cleanup()
  }
})

test('one proposal of Faro\'s at a time: a routine waits while an agent card is open', async () => {
  const { app, main, cleanup } = setup()
  await proposed(app, main)
  const chat = app.conversations.current(main.id)
  // Three days of «¿qué tiempo hace hoy?» at the same hour would make a routine card…
  for (const d of [3, 2, 1, 0]) {
    const m = app.conversations.add(chat.id, { role: 'user', content: '¿Qué tiempo hace hoy en Valdemar?', source: 'mac' } as any)
    const t = new Date(Date.now() - d * DAY)
    app.db.run('UPDATE messages SET created_at = ? WHERE seq = ?', t.toISOString(), m.seq)
  }
  assert.equal(await V.proposeAfterTurn(app, chat.id), null, '…but the agent card is waiting')
  cleanup()
})

// ── 12. Forgetting ───────────────────────────────────────────────────────────────────────────────────────

test('forgetting a memory that the proposal says: the card goes, and the proposal keeps only its hashes', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, CHESS)
  script.reply = named({ tema: 'tu ajedrez', nombre: 'Ajedrez', glifo: 'star', linea: 'Tus partidas y el torneo', proposito: 'Eres su entrenador: le ayudas a preparar el torneo de ajedrez del club Alfil.', habilidades: ['partidas'], herramientas: ['web'] })
  const r: any = await app.reflection.considerAgent(at)
  assert.equal(r.status, 'proposed', JSON.stringify(r))
  const m = app.memory.remember({ content: 'Prepara el torneo de ajedrez del club Alfil', kind: 'goal' } as any)
  app.memory.forget(m.id)
  const row = Store.suggestionRow(app.db, r.suggestionId)!
  assert.equal(row.status, 'forgotten')
  assert.equal(A.getAsk(app.db, r.askId).status, 'withdrawn')
  assert.equal(row.theme, '')
  assert.equal(row.signature, '')
  assert.equal(row.spec, null)
  assert.doesNotMatch(JSON.stringify(row), /ajedrez|torneo|Alfil/i)
  // …and the same theme is still never proposed again.
  assert.equal(S.pickCandidate(app, themesNow(app, main, at), new Date(at.getTime() + 60 * DAY)), undefined)
  cleanup()
})

test('a forget that withdraws a card tells every screen at once: the card and its line in Ajustes go', async () => {
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, CHESS)
  script.reply = named({ tema: 'tu ajedrez', nombre: 'Ajedrez', glifo: 'star', linea: 'Tus partidas y el torneo', proposito: 'Eres su entrenador: le ayudas a preparar el torneo de ajedrez del club Alfil.', habilidades: ['partidas'], herramientas: ['web'] })
  const r: any = await app.reflection.considerAgent(at)
  assert.equal(r.status, 'proposed', JSON.stringify(r))
  // An ordinary question of Faro's that says it too.
  const chat = app.conversations.current(main.id)
  const other = A.createAsk(app, { agentId: main.id, originConversationId: chat.id, conversationId: chat.id, question: '¿Te ayudo a preparar el torneo de ajedrez del club Alfil?', options: [{ etiqueta: 'Sí', entonces: 'x' }, { etiqueta: 'No', entonces: 'y' }], nivel: 'resumen', tainted: false, origin: 'background', foreground: false }).ask
  const m = app.memory.remember({ content: 'Prepara el torneo de ajedrez del club Alfil', kind: 'goal' } as any)
  const told: any[] = []
  const stop = bus.subscribe((e: any) => {
    if (e.type === 'ask.updated') told.push(e.ask)
  })
  app.memory.forget(m.id)
  stop()
  for (const id of [r.askId, other.id]) {
    assert.equal(A.getAsk(app.db, id).status, 'withdrawn', id)
    assert.ok(told.some((a) => a.id === id && a.status === 'withdrawn'), `${id}: the app is told`)
  }
  cleanup()
})

test('forgetting a delicate topic withdraws its card; forgetting the memories behind it leaves no theme', async () => {
  // She asks to forget the topic in her chat (forgetAsked): its label is tombstoned.
  const { app, main, cleanup } = setup()
  const at = noon()
  plant(app, main, at, HEALTH)
  script.reply = named({ nombre: 'Bienestar', glifo: 'leaf', linea: 'Tu salud y tus citas', proposito: 'Eres el agente de salud: le ayudas a organizar sus citas médicas.', herramientas: ['tasks'] })
  const r: any = await app.reflection.considerAgent(at)
  assert.equal(r.status, 'proposed', JSON.stringify(r))
  const chat = app.conversations.current(main.id)
  app.conversations.add(chat.id, { role: 'user', content: 'Olvida lo de mis migrañas, no quiero que quede guardado en ningún sitio', source: 'mac' } as any)
  app.memory.forgetAsked(chat.id, 'Olvida lo de mis migrañas, no quiero que quede guardado en ningún sitio')
  assert.equal(Store.suggestionRow(app.db, r.suggestionId)!.status, 'forgotten')
  assert.equal(Store.suggestionRow(app.db, r.suggestionId)!.category, null)
  assert.equal(A.getAsk(app.db, r.askId).status, 'withdrawn')
  cleanup()

  // She forgets, from Memoria, the memories those stretches were about: what she said of them no longer makes a theme.
  const b = setup()
  const memories = HEALTH.map((s, i) => b.app.memory.remember({ content: `Tiene migrañas desde hace ${i + 2} meses`, kind: 'health', sensitive: true, sensitiveCategory: 'salud' } as any))
  plant(b.app, b.main, at, HEALTH.map((s, i) => ({ ...s, memoryIds: [memories[i]!.id] })))
  const r2: any = await b.app.reflection.considerAgent(at)
  assert.equal(r2.status, 'proposed', JSON.stringify(r2))
  for (const m of memories) b.app.memory.forget(m.id)
  assert.deepEqual(themesNow(b.app, b.main, at), [])
  assert.equal(A.getAsk(b.app.db, r2.askId).status, 'withdrawn')
  assert.equal(Store.suggestionRow(b.app.db, r2.suggestionId)!.status, 'forgotten')
  b.cleanup()
})

test('a deleted chat, or one made incognito, no longer supports the card', async () => {
  for (const how of ['deleted', 'incognito']) {
    const { app, main, cleanup } = setup()
    const at = noon()
    const made = plant(app, main, at, TRIP)
    const r: any = await app.reflection.considerAgent(at)
    assert.equal(r.status, 'proposed')
    if (how === 'deleted') app.db.run('DELETE FROM episodes WHERE id = ?', made[0]!.episodeId)
    else app.conversations.update(made[1]!.conversationId, { incognito: true })
    assert.equal(S.reconcileSuggestions(app, at), 1, how)
    assert.equal(Store.suggestionRow(app.db, r.suggestionId)!.status, 'forgotten', how)
    assert.equal(A.getAsk(app.db, r.askId).status, 'withdrawn', how)
    cleanup()
  }
})

// ── 13. «Borrar todo» and the export ─────────────────────────────────────────────────────────────────────

test('«Borrar todo» empties the proposals and when Faro looked; the export carries them', async () => {
  const { app, main, dir, cleanup } = setup()
  await proposed(app, main)
  assert.ok(ERASED_TABLES.includes('agent_suggestions' as any))
  assert.equal(EXPORTED_TABLES.agent_suggestions, 'agentSuggestions')
  assert.ok(ERASED_SETTINGS.includes('agentSuggest.lastLookAt') && ERASED_SETTINGS.includes('agentSuggest.lastTryAt'))
  const out = exportData(app.db) as any
  assert.equal(out.agentSuggestions.length, 1)
  assert.equal(out.agentSuggestions[0].agent.name, 'Viajes')
  assert.equal(out.agentSuggestions[0].theme, 'viajes')
  app.db.setSetting('paused', true)
  eraseData(app.db, dir)
  assert.equal(app.db.all('SELECT * FROM agent_suggestions').length, 0)
  assert.equal(app.db.setting('agentSuggest.lastLookAt', ''), '')
  assert.equal(app.db.setting('agentSuggest.lastTryAt', ''), '')
  cleanup()
})
