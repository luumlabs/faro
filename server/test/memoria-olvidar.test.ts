import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * «Olvidar», second round (docs/profundidad): the agent's reasoning — which every later turn replays to the model —
 * is cleaned with everything else, and the report never says more than happened; and «Olvida lo del tiroides… No
 * quiero que quede guardado en ningún sitio» is honoured in code even when it never became a memory: derived places,
 * the chat title Faro wrote, no follow-up and no other agent told about it, and a truthful «what stays».
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { asksToForget, sensitiveCues } = await import('../src/memory/sensitive.ts')
const { forgetSummary, anchorsOf, sayer } = await import('../src/memory/forget.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { App as AppT } from '../src/app.ts'

type Reply = { text?: string; reasoning?: string; meta?: Record<string, unknown>; calls?: { name: string; args: unknown }[] }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let n = 0
PROVIDERS.push({
  id: 'fake-olvido',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined, onRetry: undefined })))
    const r = script(req)
    const k = ++n
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 1, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', reasoning: r.reasoning, meta: r.meta, toolCalls: r.calls?.map((c, i) => ({ id: `c${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

function setup() {
  requests.length = 0
  script = () => ({ text: 'ok' })
  const dir = mkdtempSync(join(tmpdir(), 'faro-olvido-'))
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-olvido', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const mk = (template: string, extra: Record<string, unknown> = {}) => app.agents.create({ template, provider: 'fake-olvido', model: 'm', reasoning: 'off', ...extra } as any)
  const faro = mk('main', { role: 'main', name: 'Faro' })
  app.agents.update(faro.id, { tools: ['memory', 'tasks', 'notify', 'agents'] } as any)
  const compras = mk('shopping', { name: 'Compras' })
  const cleanup = async () => {
    for (let i = 0; i < 200 && app.runtime.running().length; i++) await new Promise((r) => setTimeout(r, 10))
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { app, faro: app.agents.get(faro.id), compras, cleanup }
}

async function idle(app: AppT) {
  await new Promise((r) => setTimeout(r, 30))
  for (let i = 0; i < 400 && app.runtime.running().length; i++) await new Promise((r) => setTimeout(r, 10))
}

/** Every text column of the database that still carries one of these words (as the judges searched). */
function traces(app: AppT, words: string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const t of app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'sqlite_%'").map((r) => r.name)) {
    for (const c of app.db.all<{ name: string; type: string }>(`PRAGMA table_info(${t})`).filter((c) => /TEXT|^$/i.test(c.type))) {
      const hit = Number(app.db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE ${words.map(() => `${c.name} LIKE ?`).join(' OR ')}`, ...words.map((w) => `%${w}%`))?.n ?? 0)
      if (hit) out[`${t}.${c.name}`] = hit
    }
  }
  return out
}

const HEALTH = 'Te cuento algo: me han diagnosticado hipotiroidismo y tomo levotiroxina en ayunas cada mañana; tengo que esperar media hora antes de desayunar.'
const FORGET = 'Olvida lo del tiroides y la medicación. No quiero que quede guardado en ningún sitio.'

test('her words: a request to forget names keeping it; «olvida lo de la cena» is only «never mind»', () => {
  assert.ok(asksToForget(FORGET))
  assert.ok(asksToForget('Olvídalo, no lo guardes'))
  assert.ok(asksToForget('Bórralo de tu memoria, por favor'))
  assert.ok(asksToForget('No quiero que recuerdes lo de mi tratamiento'))
  assert.ok(!asksToForget('Olvida lo de las pastillas, ya las compré yo'))
  assert.ok(!asksToForget('No te olvides de la cita del médico'))
  assert.ok(!asksToForget('Olvídate de comprar el pan'))
  // «hipotiroidismo» and «tiroides» are the same delicate thing.
  assert.deepEqual(sensitiveCues('hipotiroidismo').filter((c) => c === 'tiroid'), ['tiroid'])
  assert.ok(sensitiveCues('lo del tiroides').includes('tiroid'))
  assert.ok(sensitiveCues('tomo levotiroxina').includes('levoti'))
})

// ── Item 9: reasoning ────────────────────────────────────────────────────────────────────────────────────

test('forgetting cleans the agent’s reasoning (column and replayed blocks), and the report never claims more than happened', async () => {
  const { app, faro, cleanup } = setup()
  const chat = app.conversations.create(faro.id)
  const m = app.memory.remember({ content: 'Toma levotiroxina cada mañana en ayunas', kind: 'health', importance: 4, origin: 'stated', learnedBy: faro.id })
  app.conversations.add(chat.id, { role: 'user', content: 'Recuérdame lo de la pastilla mañana', source: 'mac' })
  // DeepSeek replays the reasoning column; Anthropic its signed thinking in meta; OpenAI its reasoning items.
  app.conversations.add(chat.id, { role: 'assistant', content: 'Te lo recuerdo a las 7.', reasoning: 'Ella toma levotiroxina en ayunas. Pondré el aviso a las 7. Así le da tiempo.', source: 'agent' })
  app.conversations.add(chat.id, {
    role: 'assistant',
    content: 'Hecho.',
    source: 'agent',
    meta: {
      anthropic_content: [
        { type: 'thinking', thinking: 'Recordarle la levotiroxina.', signature: 'sig' },
        { type: 'redacted_thinking', data: 'xxx' },
        { type: 'text', text: 'Hecho.' },
        { type: 'tool_use', id: 't1', name: 'task_schedule', input: { title: 'Pastilla', instructions: 'Recordarle la levotiroxina en ayunas' } },
      ],
      reasoning_details: [{ type: 'reasoning.text', text: 'La levotiroxina va en ayunas' }],
    },
  })
  app.conversations.add(chat.id, { role: 'assistant', content: 'Otra cosa.', reasoning: 'Nada que ver con eso: el tiempo de mañana.', source: 'agent' })
  const report = app.memory.forget(m.id)
  assert.deepEqual(traces(app, ['levotirox']).hasOwnProperty('messages.reasoning'), false, 'no reasoning row says it')
  assert.equal(traces(app, ['levotirox'])['messages.meta'], undefined, 'no replayed block says it')
  const rows = app.db.all<{ reasoning: string; meta: string | null }>("SELECT reasoning, meta FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq", chat.id)
  assert.equal(rows[0]!.reasoning, '(recuerdo olvidado) Pondré el aviso a las 7. Así le da tiempo.', 'only the sentence that said it')
  const meta = JSON.parse(rows[1]!.meta!)
  assert.deepEqual(meta.anthropic_content.map((b: any) => b.type), ['text', 'tool_use'], 'signed thinking goes whole, with the redacted one')
  assert.equal(meta.anthropic_content[1].input.instructions, '(recuerdo olvidado)')
  assert.equal(meta.reasoning_details, undefined)
  assert.equal(rows[2]!.reasoning, 'Nada que ver con eso: el tiempo de mañana.', 'what did not say it stays')
  // What the next turn replays carries none of it.
  const history = JSON.stringify(app.conversations.history(app.conversations.get(chat.id), false))
  assert.doesNotMatch(history, /levotirox/i)
  assert.equal(report.removed.reasoning, 2)
  assert.match(forgetSummary(report), /2 razonamientos internos del agente/)
  await cleanup()
})

test('a forget during a running turn: the turn’s own reasoning blocks are kept until it ends (a provider needs them), the report says so, and they go when it ends', async () => {
  const { app, faro, cleanup } = setup()
  const chat = app.conversations.create(faro.id)
  const m = app.memory.remember({ content: 'Toma levotiroxina cada mañana en ayunas', kind: 'health', importance: 4, origin: 'stated', learnedBy: faro.id })
  app.conversations.add(chat.id, { role: 'user', content: 'Olvida lo de la pastilla, no lo guardes', source: 'mac' })
  app.conversations.add(chat.id, {
    role: 'assistant',
    content: '',
    source: 'agent',
    meta: { anthropic_content: [{ type: 'thinking', thinking: 'Quiere que olvide la levotiroxina.', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'memory_update', input: { id: m.id, forget: true } }] },
    toolCalls: [{ id: 't1', name: 'memory_update', arguments: JSON.stringify({ id: m.id, forget: true }) }],
  })
  app.memory.running = () => [chat.id]
  const report = app.memory.forget(m.id)
  assert.equal(report.kept.reasoning, 1)
  assert.match(forgetSummary(report), /el razonamiento interno de este mismo turno, que se borra en cuanto termine/)
  const before = JSON.parse(app.db.get<{ meta: string }>("SELECT meta FROM messages WHERE conversation_id = ? AND role = 'assistant'", chat.id)!.meta)
  assert.equal(before.anthropic_content[0].type, 'thinking', 'the tool loop still has its thinking')
  // The turn ends (runtime: run.finished): it goes.
  app.memory.running = () => []
  app.memory.settleTurn(chat.id)
  const after = JSON.parse(app.db.get<{ meta: string }>("SELECT meta FROM messages WHERE conversation_id = ? AND role = 'assistant'", chat.id)!.meta)
  assert.deepEqual(after.anthropic_content.map((b: any) => b.type), ['tool_use'])
  assert.deepEqual(traces(app, ['levotirox']), {})
  // A restart between both: the start settles what a cut turn left.
  assert.deepEqual(app.db.setting('forget.pendingReasoning', []), [])
  await cleanup()
})

test('a turn that ends after a forget owes the copies of faro.db a fresh one when its cleanup changed something (A064)', async () => {
  const { app, faro, cleanup } = setup()
  const chat = app.conversations.create(faro.id)
  const m = app.memory.remember({ content: 'Toma levotiroxina cada mañana en ayunas', kind: 'health', importance: 4, origin: 'stated', learnedBy: faro.id })
  app.conversations.add(chat.id, {
    role: 'assistant',
    content: '',
    source: 'agent',
    meta: { anthropic_content: [{ type: 'thinking', thinking: 'Quiere que olvide la levotiroxina.', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'memory_update', input: { id: m.id, forget: true } }] },
    toolCalls: [{ id: 't1', name: 'memory_update', arguments: JSON.stringify({ id: m.id, forget: true }) }],
  })
  app.memory.running = () => [chat.id]
  app.memory.forget(m.id)
  // The copy the forget asked for is made while the turn still runs (it holds the reasoning kept for the turn).
  await app.backups.refresh()
  assert.equal(app.backups.owes(), false, 'the first debt is paid')
  app.memory.running = () => []
  assert.ok(app.memory.settleTurn(chat.id) > 0)
  assert.equal(app.backups.owes(), true, 'what the turn’s end cleaned is owed to the copies too')
  // A turn that cleans nothing owes nothing.
  await app.backups.refresh()
  assert.equal(app.memory.settleTurn(chat.id), 0)
  assert.equal(app.backups.owes(), false)
  await cleanup()
})

// ── Item 5: a delicate topic she told, with no memory at all ─────────────────────────────────────────────

test('«Olvida lo del tiroides… en ningún sitio» with no memory: Faro does it in code, says the truth, renames the chat, and no follow-up or other agent is told', async () => {
  const { app, faro, compras, cleanup } = setup()
  // Monday: she tells it in one chat; Faro answers (no memory: she did not ask to keep it).
  const told = app.conversations.create(faro.id)
  script = () => ({ text: 'Gracias por contármelo. Tómala con agua y espera media hora; separa el café, el calcio y el hierro al menos cuatro horas y mantén la constancia horaria.' })
  app.runtime.send(told.id, { text: HEALTH, source: 'mac' })
  await idle(app)
  assert.match(app.conversations.get(told.id).title, /hipotiroidismo/, 'the automatic title carries it (as in her sidebar)')
  // What a reflection left: an episode of that stretch, and a tool call elsewhere that searched for it.
  const seq = Number(app.db.get('SELECT MAX(seq) AS s FROM messages WHERE conversation_id = ?', told.id)!.s)
  app.memory.addEpisode({ conversationId: told.id, agentId: faro.id, title: 'Habló de salud', summary: '- Habló de salud.\n- Debe esperar media hora antes de desayunar.\n- Faro le dio pautas sobre café, calcio y hierro, y la constancia horaria.', fromSeq: 1, toSeq: seq, startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date().toISOString(), sensitive: true, sensitiveCategory: 'salud' })
  const other = app.conversations.create(faro.id)
  app.conversations.add(other.id, { role: 'user', content: 'Pídele a Compras la lista de los desayunos', source: 'mac' })
  app.conversations.add(other.id, { role: 'assistant', content: '', source: 'agent', reasoning: 'Ojo con el hipotiroidismo: nada de soja.', toolCalls: [{ id: 'x1', name: 'memory_search', arguments: JSON.stringify({ query: 'hipotiroidismo levotiroxina desayuno' }) }] })
  app.conversations.add(other.id, { role: 'tool', content: 'No encontré recuerdos relacionados.', toolCallId: 'x1', toolName: 'memory_search', source: 'tool' })

  // Tuesday, in that other chat: «Olvida lo del tiroides…». The model, as in the judges' run, wants to search, ask
  // Compras to delete it and plan a check for tomorrow; its reasoning names it again.
  const refused: string[] = []
  script = (req) => {
    const last = req.messages.at(-1)
    if (last?.role === 'tool') {
      refused.push(...req.messages.filter((x) => x.role === 'tool').slice(-3).map((x) => x.content))
      return { text: 'Hecho: no había nada guardado y lo he quitado de todas partes.' }
    }
    return {
      reasoning: 'Quiere que olvide lo del hipotiroidismo y la levotiroxina.',
      calls: [
        { name: 'memory_search', args: { query: 'tiroides medicación levotiroxina' } },
        { name: 'agent_message', args: { to: 'Compras', text: 'Borra de tu memoria cualquier dato de salud suyo.' } },
        { name: 'plan_check', args: { en_minutos: 1440, motivo: 'Comprobar que Compras borró los datos', que_mirar: 'Revisar que no quede nada del tiroides y que Compras lo haya borrado' } },
      ],
    }
  }
  app.runtime.send(other.id, { text: FORGET, source: 'mac' })
  await idle(app)

  // What the agent read before anything: done, in code, and the truthful summary.
  const first = requests.find((r) => r.messages.some((x) => x.content.includes(FORGET)))!
  const said = first.messages.find((x) => x.content.includes(FORGET))!.content
  assert.match(said, /Faro ya lo hizo en código, en todas partes/)
  assert.match(said, /No había ningún recuerdo guardado sobre eso, pero lo quité de: /)
  assert.match(said, /Sigue apareciendo en: \d mensaje\(s\) en 2 conversación\(es\) contigo/)
  assert.doesNotMatch(said.split('<contexto>')[1] ?? '', /tiroid|levotirox/i, 'the note never repeats it')
  // Nothing of it was searched again, passed on, or planned.
  assert.match(refused[0]!, /Ya está olvidado/)
  assert.match(refused[1]!, /agent_message no está disponible/)
  assert.match(refused[2]!, /No: tu persona acaba de pedir que esto se olvide/)
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM checks WHERE status = 'pending'")!.n, 0)
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM agent_messages')!.n, 0)
  assert.equal(app.agentTasks.takeInbox(compras.id).length, 0)
  // The chat title Faro wrote is neutral; the episode lost the fact, its rewordings and the stand-in.
  assert.match(app.conversations.get(told.id).title, /^Conversación del /)
  const ep = app.db.all<{ title: string; summary: string }>('SELECT title, summary FROM episodes')
  assert.equal(ep.length, 0, 'nothing of that stretch was left: the episode went')
  // Only her own messages (and Faro's answers in her chats) still say it — as the summary said.
  const left = traces(app, ['tiroid', 'levotirox', 'media hora antes'])
  assert.deepEqual(Object.keys(left), ['messages.content'])
  const rows = app.db.all<{ role: string; source: string }>("SELECT role, source FROM messages WHERE content LIKE '%tiroid%' OR content LIKE '%levotirox%' OR content LIKE '%media hora antes%'")
  assert.ok(rows.every((r) => r.role === 'user' || r.role === 'assistant'))
  assert.ok(rows.every((r) => r.source === 'mac' || r.source === 'agent'))
  // A reflection that was already running cannot write it back, not even as the stand-in «Habló de salud».
  const late = app.memory.addEpisode({ conversationId: other.id, agentId: faro.id, title: 'Lista de desayunos', summary: '- Faro preparó la lista de desayunos.\n- Habló de salud.', fromSeq: 1, toSeq: 2, startedAt: new Date(Date.now() - 600_000).toISOString(), endedAt: new Date().toISOString() })
  assert.equal(late?.summary, '- Faro preparó la lista de desayunos.')
  assert.throws(() => app.memory.remember({ content: 'Tiene hipotiroidismo y toma levotiroxina', kind: 'health', origin: 'inferred', saidAt: new Date(Date.now() - 3_600_000).toISOString() }), /pidió olvidar/)
  await cleanup()
})

test('the same request with a memory that existed (any agent’s): it is forgotten, and the summary says so', async () => {
  const { app, faro, compras, cleanup } = setup()
  app.memory.remember({ content: 'Toma levotiroxina cada mañana', kind: 'health', importance: 4, origin: 'stated', learnedBy: faro.id })
  app.memory.remember({ content: 'Prefiere desayunos sin soja por la levotiroxina', kind: 'preference', importance: 3, origin: 'stated', agentId: compras.id, learnedBy: compras.id })
  const chat = app.conversations.create(faro.id)
  script = () => ({ text: 'Hecho.' })
  app.runtime.send(chat.id, { text: 'Olvida lo de la levotiroxina, no quiero que lo guardes', source: 'mac' })
  await idle(app)
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%levotirox%'")!.n, 0)
  const said = requests[0]!.messages.find((x) => x.content.includes('no quiero que lo guardes'))!.content
  assert.match(said, /Borré los 2 recuerdos que había sobre eso/)
  await cleanup()
})

test('«olvida lo de la cena» and a forget about nothing delicate are left to the agent, untouched', async () => {
  const { app, faro, cleanup } = setup()
  const chat = app.conversations.create(faro.id)
  app.memory.remember({ content: 'Cena con Laura el viernes', kind: 'event', importance: 3, origin: 'stated', learnedBy: faro.id })
  assert.equal(app.memory.forgetAsked(chat.id, 'Olvida lo de la cena, ya no vamos'), undefined)
  assert.equal(app.memory.forgetAsked(chat.id, 'No quiero que guardes lo de la cena con Laura'), undefined, 'nothing delicate: the agent handles it')
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM memories')!.n, 1)
  await cleanup()
})

test('forgetting reads only the rows that could say it: the first look never rules out a line that sayer accepts, and common words alone do not pass it (A024)', () => {
  const cases: [string, boolean][] = [
    ['Toma levotiroxina por el tiroides cada mañana', true],
    ['Su hermana Ana vive en Lima, en el barrio de Alamedas', false],
    ['Prefiere el té verde con jengibre por las tardes', false],
    ['Debe dinero a Rodrigo desde marzo', true],
    ['Ana', false],
  ]
  const pool = 'toma tomo levotiroxina tiroides tiroide hipotiroidismo por el la cada mañana manana su hermana hermanas ana vive viven en lima barrio alamedas te té verde jengibre tardes prefiere debe dinero rodrigo marzo deuda mem_x1 hola gracias ayer salud pastillas'.split(' ')
  let seed = 7
  const rnd = (k: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % k)
  let said = 0
  for (const [content, sensitive] of cases) {
    const says = sayer(content, 'mem_x1', sensitive)
    const first = anchorsOf(content, 'mem_x1', sensitive)
    const lines = [content, content + '.', content.toUpperCase(), 'mem_x1 dice algo']
    for (let i = 0; i < 1500; i++) lines.push(Array.from({ length: 2 + rnd(9) }, () => pool[rnd(pool.length)]!).join(' ') + (rnd(2) ? '' : ' ' + content.split(' ').slice(rnd(3)).join(' ')))
    for (const line of lines) {
      if (!says(line)) continue
      said++
      assert.ok(first(line), `the first look lost a line sayer accepts: «${line}» for «${content}»`)
    }
  }
  assert.ok(said > 100, `only ${said} lines were said: the check proves little`)
  // Words that many lines share are no reason to read a row.
  const anchors = anchorsOf('Toma levotiroxina por el tiroides cada mañana', 'mem_x1', true)
  assert.equal(anchors('Esta mañana comimos juntos, y cada uno pagó lo suyo'), false)
  assert.equal(anchors('Toma pastillas cada mañana'), false)
  assert.equal(anchors('Su tiroides va mejor'), true)
})

test('a forget also reaches a pending check whose only trace is «termina cuando», a board and what one agent asked another', async () => {
  const { app, faro, compras, cleanup } = setup()
  const { planCheck } = await import('../src/services/vigia.ts')
  const memory = app.memory.remember({ content: 'Se hizo una analítica de tiroides el lunes en la clínica Arboleda', kind: 'health', importance: 4, origin: 'stated', learnedBy: faro.id })
  const chat = app.conversations.create(faro.id)
  // The subject is only in done_when: what and reason say nothing of it.
  const { check } = planCheck(app, { agentId: faro.id, conversationId: chat.id, inMinutes: 600, what: 'Mirar el correo del laboratorio', reason: 'Le dijeron que tardaría unos días', doneWhen: 'Cuando llegue el resultado de la analítica de tiroides de la clínica Arboleda' })
  const ts = new Date().toISOString()
  app.db.insert('boards', { id: 'brd_t', title: 'Analítica de tiroides en la clínica Arboleda', goal: 'Seguir la analítica de tiroides de la clínica Arboleda', owner_agent_id: faro.id, created_at: ts })
  const permission = { version: 1, purpose: 'Analítica de tiroides de la clínica Arboleda', fingerprint: 'f1' }
  app.db.insert('collaboration_requests', { id: 'col_t', requester_id: faro.id, recipient_id: compras.id, conversation_id: chat.id, state: 'cancelled', payload: JSON.stringify({ version: 1, permission, question: '¿Sabes cuándo llega la analítica de tiroides de la clínica Arboleda?', result: 'La analítica de tiroides de la clínica Arboleda llega el jueves', reason: null, evidence: [] }), created_at: ts, updated_at: ts })

  app.memory.forget(memory.id)

  const row = app.db.get<{ status: string; done_when: string }>('SELECT status, done_when FROM checks WHERE id = ?', check.id)!
  assert.equal(row.status, 'skipped', 'the check does not run with it')
  assert.doesNotMatch(row.done_when, /tiroides|Arboleda/)
  const board = app.db.get<{ title: string; goal: string }>("SELECT title, goal FROM boards WHERE id = 'brd_t'")!
  assert.equal(board.title, 'Tablero')
  assert.doesNotMatch(board.goal, /tiroides|Arboleda/)
  const payload = JSON.parse(app.db.get<{ payload: string }>("SELECT payload FROM collaboration_requests WHERE id = 'col_t'")!.payload)
  assert.doesNotMatch(`${payload.question}\n${payload.result}`, /tiroides|Arboleda/)
  assert.deepEqual(payload.permission, permission, 'the permission she approved is left whole (its digest is checked)')
  await cleanup()
})

// ── Fourth audit · C009 ──────────────────────────────────────────────────────────────────────────────────

test('forgetting a fact corrected twice removes every older version, not only the last one (C009)', () => {
  const { app, cleanup } = setup()
  const a = app.memory.remember({ content: 'Tiene diabetes tipo uno', kind: 'health', importance: 4, origin: 'stated' })
  const b = app.memory.supersede(a.id, { content: 'Tiene diabetes tipo dos' })
  const c = app.memory.supersede(b.id, { content: 'Tiene prediabetes' })
  assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n, 3)
  app.memory.forget(c.id)
  assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n, 0, 'no version of it stays in faro.db')
  assert.deepEqual(traces(app, ['diabetes']).hasOwnProperty('memories.content'), false)
  return cleanup()
})

test('the request «olvida lo de mi diabetes» reaches the oldest version of a chain of three (C009)', async () => {
  const { app, faro, cleanup } = setup()
  const chat = app.conversations.create(faro.id)
  const a = app.memory.remember({ content: 'Tiene diabetes tipo uno', kind: 'health', importance: 4, origin: 'stated' })
  const b = app.memory.supersede(a.id, { content: 'Tiene diabetes tipo dos' })
  app.memory.supersede(b.id, { content: 'Tiene prediabetes de la diabetes' })
  app.memory.forgetAsked(chat.id, 'Olvida lo de mi diabetes. No quiero que quede guardado en ningún sitio.')
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE content LIKE '%diabetes%'")!.n, 0)
  return cleanup()
})

test('removed standing instructions leave no text; forgetting also cleans them, while chat deletion keeps active intent (C127)', async () => {
  const { app, faro, cleanup } = setup()
  try {
    const c = app.conversations.create(faro.id)
    const p = app.preferences.add({ kind: 'note', text: 'Use short paragraphs', quote: 'please use short paragraphs', conversationId: c.id, messageId: 'msg_fixture' })
    app.conversations.delete(c.id)
    assert.equal(app.preferences.all().find(x => x.id === p.id)?.text, 'Use short paragraphs')
    assert.deepEqual({ ...app.db.get<{ quote: string; message_id: string | null; conversation_id: string | null }>('SELECT quote, message_id, conversation_id FROM standing_instructions WHERE id = ?', p.id) }, { quote: '', message_id: null, conversation_id: null })
    let refreshed = 0
    app.preferences.afterDelete = () => refreshed++
    app.preferences.remove(p.id)
    assert.equal(app.db.get('SELECT * FROM standing_instructions WHERE id = ?', p.id), undefined)
    assert.equal(refreshed, 1)
    const content = 'Su tratamiento habitual es levotiroxina'
    const m = app.memory.remember({ content, kind: 'fact' })
    const forgotten = app.preferences.add({ kind: 'note', text: 'No mencionar el tratamiento', quote: content })
    app.memory.forget(m.id)
    assert.equal(app.db.get('SELECT * FROM standing_instructions WHERE id = ?', forgotten.id), undefined)
    app.db.insert('standing_instructions', { id: 'removed-old', kind: 'note', text: 'former private instruction', quote: 'former private quote', created_at: new Date().toISOString(), removed_at: new Date().toISOString() })
    const { Preferences } = await import('../src/gate/preferences.ts')
    assert.equal(new Preferences(app.db).purgedRemoved, true)
    assert.equal(app.db.get('SELECT * FROM standing_instructions WHERE id = ?', 'removed-old'), undefined)
  } finally { await cleanup() }
})
