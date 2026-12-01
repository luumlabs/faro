import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * When the model she chose runs out, Faro goes on with another she has connected (agents/relief.ts).
 *
 * The case: a provider runs out of balance, or reaches its plan's limit. The turn used to end in an error; she had to
 * open Ajustes, choose another model and ask for the answer again. It should feel fluid.
 *   - the turn goes on, in the same step, with the model that last answered her from another provider;
 *   - she reads one line about it, once, in her own chat (the next time she writes, if a routine found out first),
 *     and the model never reads that line;
 *   - her own model is asked again later (an hour; ten minutes when it was only saturated), without telling her
 *     twice if it is still out, and at once if the stand-in is no longer connected;
 *   - a model she picks herself ends the stand-in, and a turn that started before she picked it follows her pick
 *     instead of moving the team again; her own spending caps are never a reason to change model;
 *   - a stand-in that fails its first call was no relief: the next one is tried, or the team goes back to hers;
 *     but only the turn that put it in place takes it back — one that merely followed the team moves nothing, and
 *     once a stand-in has answered, what fails later is said as what it is;
 *   - a private chat thinks with her own model even while another stands in, and never starts a relief;
 *   - with nothing else connected, the turn ends as before, saying what happened to her model;
 *   - a plan's limit is said as a limit on the health board, not as «I could not reach it».
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { ProviderError, outOfQuota, runsOut } = await import('../src/providers/types.ts')
const { BudgetError } = await import('../src/services/budget.ts')
const { health, noteProviderCall } = await import('../src/services/health.ts')
const { COOL_OFF_MS, RETURN_BUSY_MS, RETURN_MS, reliefFor, standIn } = await import('../src/agents/relief.ts')
const { applySetting } = await import('../src/settings/registry.ts')
const { IMAGE_BYTES_BUDGET, IMAGE_BYTES_BUDGETS } = await import('../src/agents/conversations.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

interface Fake {
  /** What its calls throw instead of answering. */
  fails?: () => Error
  /** What its next calls do, one each: fail with this, or ask for a tool before answering. */
  next: (Error | 'tool')[]
  /** A call waits for this before it answers or fails. */
  gate?: Promise<void>
  calls: number
  sawNote: boolean
  /** The picture bytes each of its calls carried (a provider that sees pictures). */
  bytes?: number[]
}
const hers: Fake = { next: [], calls: 0, sawNote: false }
const other: Fake = { next: [], calls: 0, sawNote: false }
const third: Fake = { next: [], calls: 0, sawNote: false }
const NOTE = /se quedó sin cupo por ahora|está saturado ahora mismo/
const noBalance = () => new ProviderError('Insufficient USD or Diem balance to complete request.', 402)

function fake(id: string, label: string, state: Fake, answer: string, vision = false) {
  PROVIDERS.push({
    id,
    label,
    auth: 'none',
    defaultBaseUrl: 'http://fake.invalid',
    description: '',
    cacheStrategy: '',
    async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
      state.calls++
      state.bytes?.push(req.messages.reduce((n, m) => n + (m.images ?? []).reduce((k, img) => k + Buffer.from(img.data, 'base64').length, 0), 0))
      if (req.messages.some((m) => NOTE.test(m.content))) state.sawNote = true
      await state.gate
      if (state.fails) throw state.fails()
      const now = state.next.shift()
      if (now instanceof Error) throw now
      if (now === 'tool') yield { type: 'done', finishReason: 'tool_calls', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: '', toolCalls: [{ id: `t${state.calls}`, name: 'memory_search', arguments: '{"query":"recibo"}' }] } }
      else yield { type: 'done', finishReason: 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: answer } }
    },
    async models() {
      return [{ id: 'm', tools: true, vision }]
    },
  })
}
fake('fake-suyo', 'El Suyo', hers, 'hola desde el suyo')
fake('fake-relevo', 'El Relevo', other, 'hola desde el relevo')
fake('fake-tercero', 'El Tercero', third, 'hola desde el tercero')
// Two that see pictures: one whose provider takes many in a request, one that takes the cautious amount.
const wide: Fake = { next: [], calls: 0, sawNote: false, bytes: [] }
const narrow: Fake = { next: [], calls: 0, sawNote: false, bytes: [] }
fake('fake-ojo-ancho', 'El Ojo Ancho', wide, 'hola desde el ojo ancho', true)
fake('fake-ojo', 'El Ojo', narrow, 'hola desde el ojo', true)
IMAGE_BYTES_BUDGETS['fake-ojo-ancho'] = 22_000_000

const A = { provider: 'fake-suyo', model: 'm' }
const B = { provider: 'fake-relevo', model: 'm' }
const C = { provider: 'fake-tercero', model: 'm' }

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

async function until(cond: () => boolean, ms = 8000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function fresh(connected: string[] = ['fake-suyo', 'fake-relevo']) {
  for (const f of [hers, other, third]) Object.assign(f, { fails: undefined, gate: undefined, next: [], calls: 0, sawNote: false })
  const dir = mkdtempSync(join(tmpdir(), 'faro-relevo-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  for (const id of connected) await app.providers.configure(id, { enabled: true })
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-relevo', model: 'm', reasoning: 'off' } as any)
  const use = (provider: string) => app.agents.update(main.id, { provider, model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(main.id)
  const said = (id = c.id) => app.conversations.messages(id).filter((m) => m.role === 'assistant' && m.content.trim())
  /** One turn of hers, to its end: an answer or an error. */
  const say = async (text: string, id = c.id) => {
    const before = said(id).filter((m) => m.source !== 'relief').length
    app.runtime.send(id, { text, source: 'mac' })
    await until(() => !app.runtime.isRunning(id) && said(id).filter((m) => m.source !== 'relief').length > before)
    return said(id).at(-1)!
  }
  const now = () => app.agents.get(main.id).provider
  const relief = () => app.db.setting<any>('model.relief', null)
  const timeUp = () => app.db.setSetting('model.relief', { ...relief(), backAt: new Date(Date.now() - 1000).toISOString() })
  const lines = (id = c.id) => said(id).filter((m) => m.source === 'relief').map((m) => m.content)
  /** Each connected provider answers her once, the last named being the latest: what a stand-in is chosen from. */
  const warm = async (...providers: string[]) => {
    for (const p of providers) {
      use(p)
      await say('hola')
    }
  }
  return { app, c, main, use, say, said, now, relief, timeUp, lines, warm }
}

test('what counts as «no more for now»: no balance, the plan’s limit, still saturated; never a wrong key, a cut, or her own cap', () => {
  assert.equal(runsOut(noBalance()), 'out')
  assert.equal(runsOut(Object.assign(new ProviderError('The ChatGPT user has reached their Subscription Sharing usage limit.'), { code: 'subscription_sharing_usage_limit_exceeded' })), 'out')
  assert.equal(runsOut(new ProviderError('You exceeded your current quota, please check your plan and billing details.', 400)), 'out')
  assert.equal(runsOut(new ProviderError('Your credit balance is too low to access the API.', 400)), 'out')
  // Said inside a stream, with a word where the status goes (providers/openai-compat.ts).
  assert.equal(runsOut(new ProviderError('You have no quota left', 'insufficient_quota' as any)), 'out')
  assert.equal(runsOut(new ProviderError('Too many requests', 429)), 'busy')
  for (const no of [new ProviderError('Incorrect API key provided', 401), new ProviderError('fetch failed'), new ProviderError('overloaded', 503), Object.assign(new ProviderError('usage is not available now'), { code: 'subscription_sharing_usage_unavailable' }), undefined]) {
    assert.equal(runsOut(no), undefined)
    assert.equal(outOfQuota(no), false)
  }
  assert.equal(runsOut(new BudgetError('Llegaste a tu tope de 5 USD de hoy.')), undefined, 'her own cap is hers')
})

test('her model runs out: the turn goes on with the one that last answered her, and she reads one line', async () => {
  const { app, c, say, said, now, lines, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    const reply = await say('sigue')
    assert.equal(reply.content, 'hola desde el relevo')
    assert.equal(reply.provider, 'fake-relevo')
    assert.equal(now(), 'fake-relevo', 'the team thinks with it from now on')
    assert.deepEqual(lines(), ['El Suyo se quedó sin cupo por ahora. Sigo con El Relevo (m).'])
    assert.equal(said().filter((m) => m.source === 'error').length, 0, 'no error is left in the chat')
    // The line is for her: the model never reads it (two assistant messages in a row would break some providers).
    assert.ok(!app.conversations.history(app.conversations.get(c.id), false).some((m) => NOTE.test(m.content)))
    // The health board still says what happened to hers, as a quota.
    assert.match(health(app.db).failing().find((p) => p.id === 'provider:fake-suyo')!.detail, /se acabó el cupo o el saldo \(HTTP 402\)/)

    // Within the hour hers is not asked again, and she is not told again.
    const asked = hers.calls
    assert.equal((await say('otra cosa')).content, 'hola desde el relevo')
    assert.equal(hers.calls, asked)
    assert.equal(lines().length, 1)
    assert.equal(other.sawNote, false)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('later her own model is asked again: still out, the stand-in goes on without telling her twice; back, it stays, and next time she is told', async () => {
  const { app, say, now, relief, timeUp, lines, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    const before = Date.now()
    await say('sigue')
    assert.equal(now(), 'fake-relevo')
    const due = Date.parse(relief().backAt) - before
    assert.ok(due >= RETURN_MS - 50 && due <= RETURN_MS + 5000, `an hour (${due})`)

    timeUp()
    const asked = hers.calls
    assert.equal((await say('¿y ahora?')).content, 'hola desde el relevo')
    assert.equal(hers.calls, asked + 1, 'hers was asked once')
    assert.equal(now(), 'fake-relevo')
    assert.equal(lines().length, 1, 'she already knew')

    hers.fails = undefined
    timeUp()
    assert.equal((await say('¿y ahora?')).content, 'hola desde el suyo')
    assert.equal(now(), 'fake-suyo')
    assert.equal(relief(), null)
    assert.equal((await say('bien')).content, 'hola desde el suyo')

    // It answered since: the next time it runs out is news again.
    hers.fails = noBalance
    app.db.setSetting('health.parts', {})
    await say('sigue')
    assert.equal(lines().length, 2)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('only saturated: she reads that, and her own model is asked again in ten minutes', async () => {
  const { app, say, relief, lines, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    hers.fails = () => new ProviderError('Too many requests', 429)
    const before = Date.now()
    assert.equal((await say('sigue')).content, 'hola desde el relevo')
    assert.deepEqual(lines(), ['El Suyo está saturado ahora mismo. Sigo con El Relevo (m).'])
    const due = Date.parse(relief().backAt) - before
    assert.ok(due >= RETURN_BUSY_MS - 50 && due <= RETURN_BUSY_MS + 5000, `ten minutes (${due})`)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a model she picks herself ends the stand-in, and a turn that began before her pick follows it instead of moving the team again', async () => {
  const { app, c, say, now, relief, timeUp, warm, use } = await fresh(['fake-suyo', 'fake-relevo', 'fake-tercero'])
  try {
    await warm('fake-tercero', 'fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    await say('sigue')
    assert.deepEqual(relief().to, B)
    // She chooses another as her model (Ajustes › Modelo de IA).
    applySetting(app, 'model', 'fake-tercero/m', { by: 'api', who: { kind: 'desktop', strong: true } })
    assert.equal(relief(), null)
    const asked = hers.calls
    assert.equal((await say('sigue')).content, 'hola desde el tercero')
    assert.equal(hers.calls, asked)

    // A turn still running on her old model finds out it ran out only now: it follows her pick, and writes nothing.
    use('fake-suyo')
    let open!: () => void
    hers.gate = new Promise<void>((r) => (open = r))
    const before = app.conversations.messages(c.id).length
    app.runtime.send(c.id, { text: 'una larga', source: 'mac' })
    await until(() => hers.calls === asked + 1)
    applySetting(app, 'model', 'fake-tercero/m', { by: 'api', who: { kind: 'desktop', strong: true } })
    open()
    await until(() => !app.runtime.isRunning(c.id) && app.conversations.messages(c.id).length > before + 1)
    assert.equal(app.conversations.messages(c.id).at(-1)!.content, 'hola desde el tercero')
    assert.equal(now(), 'fake-tercero', 'her pick stands')
    assert.equal(relief(), null, 'and nothing will put her old model back')
    // Said directly: a stand-in is only written while the team still thinks with what ran out.
    assert.equal(standIn(app, A, B, 'out'), false)
    assert.equal(now(), 'fake-tercero')

    // One remembered while she changed the model some other way is dropped, not followed.
    app.db.setSetting('model.relief', { from: A, to: B, at: new Date().toISOString(), backAt: new Date().toISOString(), why: 'out', told: true })
    timeUp()
    await say('sigue')
    assert.equal(now(), 'fake-tercero')
    assert.equal(relief(), null)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a routine finds out first: nobody is told then, and she reads the line the next time she writes', async () => {
  const { app, say, lines, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    // What a background turn does when her model runs out: the team moves, and there is nobody to tell.
    assert.equal(standIn(app, A, B, 'out'), true)
    assert.equal(app.db.setting<any>('model.relief', null).told, false)
    assert.equal(lines().length, 0)
    const reply = await say('hola')
    assert.equal(reply.content, 'hola desde el relevo')
    assert.deepEqual(lines(), ['El Suyo se quedó sin cupo por ahora. Sigo con El Relevo (m).'])
    await say('gracias')
    assert.equal(lines().length, 1)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a stand-in that fails its first call was no relief: the next one is tried, or the team goes back to her own model', async () => {
  const { app, say, now, relief, lines, warm, use } = await fresh(['fake-suyo', 'fake-relevo', 'fake-tercero'])
  try {
    await warm('fake-tercero', 'fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    other.fails = () => new ProviderError('Incorrect API key provided', 401)
    // The latest to answer her is tried first, fails, and the one before it takes over.
    assert.equal((await say('sigue')).content, 'hola desde el tercero')
    assert.equal(now(), 'fake-tercero')
    assert.deepEqual([relief().from, relief().to], [A, C], 'her own model is still the one remembered')
    assert.equal(lines().length, 1)

    // With no other left, she reads what happened to her own model, and the team is not left on a broken stand-in.
    third.fails = () => new ProviderError('Incorrect API key provided', 401)
    app.db.run("DELETE FROM settings WHERE key IN ('model.relief', 'health.parts')")
    use('fake-suyo')
    const reply = await say('sigue')
    assert.equal(reply.source, 'error')
    assert.equal(reply.content, 'Tu cuenta de El Suyo no tiene saldo. Añade crédito o elige otro modelo en Ajustes › Modelo de IA.')
    assert.equal(reply.provider, 'fake-suyo')
    assert.equal(now(), 'fake-suyo')
    assert.equal(relief(), null)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a turn that only followed the team moves nothing: another chat’s working stand-in stays, and so does her own pick', async () => {
  const { app, c, main, say, said, now, relief, lines, warm, use } = await fresh(['fake-suyo', 'fake-relevo', 'fake-tercero'])
  try {
    await warm('fake-tercero', 'fake-relevo')
    use('fake-suyo')
    const ended = async (id: string, before: number) => until(() => !app.runtime.isRunning(id) && app.conversations.messages(id).length > before + 1)
    const down = () => new ProviderError('upstream error', 500)

    // A turn of this chat is in flight on her model when another chat finds out it ran out, and gets its answer.
    let open!: () => void
    hers.gate = new Promise<void>((r) => (open = r))
    const before = app.conversations.messages(c.id).length
    app.runtime.send(c.id, { text: 'una larga', source: 'mac' })
    await until(() => hers.calls === 1)
    hers.fails = noBalance
    const second = app.conversations.create(main.id)
    hers.gate = undefined
    assert.equal((await say('hola', second.id)).content, 'hola desde el relevo')
    assert.deepEqual(relief().to, B)
    // The first turn finds out now, follows the team, and the stand-in fails it once for a reason of its own.
    other.next = [down()]
    open()
    await ended(c.id, before)
    const reply = said().at(-1)!
    assert.equal(reply.source, 'error')
    assert.equal(reply.provider, 'fake-relevo')
    assert.equal(reply.content, 'El Relevo tuvo un problema y no respondió.', 'what failed is what she reads')
    assert.equal(now(), 'fake-relevo', 'the stand-in another turn put in place stays')
    assert.deepEqual([relief().from, relief().to], [A, B])
    assert.equal((await say('¿sigues?', second.id)).content, 'hola desde el relevo')

    // The same with a model she picked while a turn was in flight: it follows her pick and moves nothing.
    app.db.run("DELETE FROM settings WHERE key IN ('model.relief', 'health.parts')")
    use('fake-suyo')
    hers.gate = new Promise<void>((r) => (open = r))
    const again = app.conversations.messages(c.id).length
    const asked = hers.calls
    app.runtime.send(c.id, { text: 'otra larga', source: 'mac' })
    await until(() => hers.calls === asked + 1)
    applySetting(app, 'model', 'fake-tercero/m', { by: 'api', who: { kind: 'desktop', strong: true } })
    third.next = [down()]
    hers.gate = undefined
    open()
    await ended(c.id, again)
    assert.equal(said().at(-1)!.content, 'El Tercero tuvo un problema y no respondió.')
    assert.equal(now(), 'fake-tercero', 'her pick stands')
    assert.equal(relief(), null)
    assert.equal(lines().length, 0, 'and she is told nothing false about it')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a turn takes back only the stand-in it put in place, and only while the team is still on it', async () => {
  for (const meanwhile of ['another turn chained to a third', 'she picked a third'] as const) {
    const { app, c, main, say, said, now, relief, warm, use } = await fresh(['fake-suyo', 'fake-relevo', 'fake-tercero'])
    try {
      await warm('fake-tercero', 'fake-relevo')
      use('fake-suyo')
      hers.fails = noBalance
      // This turn puts El Relevo in place, and waits on its first call.
      let open!: () => void
      other.gate = new Promise<void>((r) => (open = r))
      const asked = other.calls
      const before = app.conversations.messages(c.id).length
      app.runtime.send(c.id, { text: 'una larga', source: 'mac' })
      await until(() => other.calls === asked + 1)
      assert.deepEqual([relief().from, relief().to], [A, B], meanwhile)
      if (meanwhile === 'she picked a third') {
        applySetting(app, 'model', 'fake-tercero/m', { by: 'api', who: { kind: 'desktop', strong: true } })
        assert.equal(relief(), null)
      } else {
        // Another turn found El Relevo out too and went on with El Tercero, which answers it.
        assert.equal(standIn(app, B, C, 'out'), true)
        assert.equal((await say('hola', app.conversations.create(main.id).id)).content, 'hola desde el tercero')
        assert.deepEqual([relief().from, relief().to], [A, C])
      }
      // El Relevo fails this turn; it follows the team, and El Tercero fails it once for a reason of its own.
      other.fails = noBalance
      third.next = [new ProviderError('upstream error', 500)]
      other.gate = undefined
      open()
      await until(() => !app.runtime.isRunning(c.id) && app.conversations.messages(c.id).length > before + 1)
      const reply = said().filter((m) => m.source !== 'relief').at(-1)!
      assert.equal(reply.content, 'El Tercero tuvo un problema y no respondió.', meanwhile)
      assert.equal(reply.provider, 'fake-tercero')
      assert.equal(now(), 'fake-tercero', `${meanwhile}: the team stays where it is`)
      if (meanwhile === 'she picked a third') assert.equal(relief(), null)
      else assert.deepEqual([relief().from, relief().to], [A, C])
    } finally {
      await app.stop().catch(() => undefined)
    }
  }
})

test('once the stand-in has answered it is in use for good: what fails later is said as what it is, and nothing is taken back', async () => {
  const { app, say, now, relief, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    // The stand-in answers with a step of work, and its key is refused at the next one.
    other.next = ['tool', new ProviderError('Incorrect API key provided', 401)]
    const reply = await say('busca lo del viaje')
    assert.equal(reply.source, 'error')
    assert.equal(reply.provider, 'fake-relevo')
    assert.equal(reply.content, 'El Relevo no aceptó la clave. Vuelve a conectarlo en Ajustes › Modelo de IA.')
    assert.equal(now(), 'fake-relevo')
    assert.deepEqual([relief().from, relief().to], [A, B])
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('the stand-in is disconnected: her own model is back at once, not when the hour is up', async () => {
  const { app, say, now, relief, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    await say('sigue')
    assert.equal(now(), 'fake-relevo')
    hers.fails = undefined
    await app.providers.configure('fake-relevo', { enabled: false })
    assert.equal((await say('hola')).content, 'hola desde el suyo')
    assert.equal(now(), 'fake-suyo')
    assert.equal(relief(), null)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('which model stands in: one she is connected to, that may be used now, and that is not in trouble itself', async (t) => {
  const { app, warm, use } = await fresh(['fake-suyo', 'fake-relevo', 'fake-tercero'])
  try {
    assert.equal(await reliefFor(app, A, new Set(), { background: false }), undefined, 'none has answered her yet')
    await warm('fake-tercero', 'fake-relevo')
    use('fake-suyo')
    const pick = (o: { tried?: string[]; background?: boolean } = {}) => reliefFor(app, A, new Set(o.tried ?? []), { background: !!o.background })
    assert.deepEqual(await pick(), B, 'the latest to answer')
    assert.deepEqual(await pick({ tried: ['fake-relevo'] }), C)
    // A routine does not use a plan she has not allowed routines to use.
    const blocked = app.providers.backgroundUseBlocked.bind(app.providers)
    app.providers.backgroundUseBlocked = (id: string) => id === 'fake-relevo' || blocked(id)
    assert.deepEqual(await pick({ background: true }), C)
    assert.deepEqual(await pick(), B)
    app.providers.backgroundUseBlocked = blocked
    // Out of balance a moment ago: not asked for half an hour. A refused key: not until it works again.
    noteProviderCall(app.db, { id: 'fake-relevo', label: 'El Relevo' }, noBalance())
    assert.deepEqual(await pick(), C)
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + COOL_OFF_MS + 1000 })
    assert.deepEqual(await pick(), B, 'rested')
    noteProviderCall(app.db, { id: 'fake-relevo', label: 'El Relevo' }, new ProviderError('Incorrect API key provided', 401))
    t.mock.timers.setTime(Date.now() + 10 * COOL_OFF_MS)
    assert.deepEqual(await pick(), C, 'a refused key does not heal by waiting')
    noteProviderCall(app.db, { id: 'fake-relevo', label: 'El Relevo' })
    assert.deepEqual(await pick(), B, 'it answered again')
    t.mock.timers.reset()
    // Disconnected: never.
    await app.providers.configure('fake-relevo', { enabled: false })
    assert.deepEqual(await pick(), C)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('nothing else connected, or nothing else that ever answered her: the turn ends as before, saying what to do', async () => {
  for (const connected of [['fake-suyo'], ['fake-suyo', 'fake-relevo']]) {
    const { app, use, say, now, lines } = await fresh(connected)
    try {
      use('fake-suyo')
      hers.fails = noBalance
      const reply = await say('hola')
      assert.equal(reply.source, 'error')
      assert.match(reply.content, /no tiene saldo/)
      assert.equal(now(), 'fake-suyo')
      assert.equal(other.calls, 0)
      assert.equal(lines().length, 0)
    } finally {
      await app.stop().catch(() => undefined)
    }
  }
})

test('a private chat never starts a relief, and thinks with her own model even while another stands in', async () => {
  const { app, main, say, now, relief, warm, use } = await fresh()
  try {
    await warm('fake-relevo')
    use('fake-suyo')
    hers.fails = noBalance
    const secret = app.conversations.create(main.id)
    app.conversations.update(secret.id, { incognito: true })
    const asked = other.calls
    assert.equal((await say('esto no sale de aquí', secret.id)).source, 'error')
    assert.equal(other.calls, asked)
    assert.equal(now(), 'fake-suyo')
    assert.equal(relief(), null)

    // Another chat moves the team to the stand-in. The private one still goes to hers, and to nothing else.
    await say('sigue')
    assert.equal(now(), 'fake-relevo')
    const seen = { hers: hers.calls, other: other.calls }
    assert.equal((await say('y esto tampoco', secret.id)).source, 'error')
    assert.deepEqual([hers.calls, other.calls], [seen.hers + 1, seen.other])
    hers.fails = undefined
    assert.equal((await say('¿ya?', secret.id)).content, 'hola desde el suyo')
    assert.equal(other.calls, seen.other)
    assert.equal(now(), 'fake-relevo', 'the team stays where it was')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a plan’s limit said in the stream is a limit on the health board, not «I could not reach it»', async () => {
  const { app } = await fresh()
  try {
    noteProviderCall(app.db, { id: 'chatgpt', label: 'ChatGPT' }, Object.assign(new ProviderError('subscription_sharing_usage_limit_exceeded: The ChatGPT user has reached their Subscription Sharing usage limit.'), { code: 'subscription_sharing_usage_limit_exceeded' }))
    const part = health(app.db).failing().find((p) => p.id === 'provider:chatgpt')!
    assert.equal(part.detail, 'ChatGPT dice que llegaste al límite de uso por ahora.')
    assert.match(part.fix, /espera a que se renueve el cupo o elige otro modelo/)
    assert.deepEqual(health(app.db).trouble('provider:chatgpt')?.key, 'health.providerLimit')
    // A cut is still a cut.
    noteProviderCall(app.db, { id: 'venice', label: 'Venice.ai' }, new ProviderError('fetch failed'))
    assert.equal(health(app.db).failing().find((p) => p.id === 'provider:venice')!.detail, 'No pude llegar a Venice.ai.')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('a stand-in whose provider takes fewer pictures in a request gets a history built for it, not the pictures of the one that ran out', async () => {
  for (const f of [wide, narrow]) Object.assign(f, { fails: undefined, next: [], calls: 0, sawNote: false, bytes: [] })
  const { app, c, say, now, warm, use } = await fresh(['fake-ojo-ancho', 'fake-ojo'])
  try {
    await warm('fake-ojo')
    // Sixteen screenshots of 1,2 MB: 19,2 MB, which the first provider takes whole and the stand-in does not.
    const shot = (i: number) => {
      const bytes = Buffer.alloc(1_200_000, 7)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
      app.conversations.add(c.id, { role: 'user', content: `captura ${i}`, source: 'tool-image', hidden: true, images: [app.conversations.saveImage(bytes, 'image/png')] } as any)
    }
    for (let i = 1; i <= 16; i++) shot(i)
    use('fake-ojo-ancho')
    wide.fails = () => new ProviderError('Your credit balance is too low to access the API.', 400)
    const reply = await say('sigue')
    assert.equal(reply.content, 'hola desde el ojo')
    assert.equal(now(), 'fake-ojo')
    assert.equal(wide.bytes!.at(-1), 19_200_000, 'the one that ran out was sent them all')
    assert.ok(narrow.bytes!.at(-1)! > 0 && narrow.bytes!.at(-1)! <= IMAGE_BYTES_BUDGET, `the stand-in got ${narrow.bytes!.at(-1)} bytes of pictures`)
  } finally {
    await app.stop().catch(() => undefined)
  }
})
