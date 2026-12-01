import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * A provider that answers «no balance» (HTTP 402) or refuses the key (401, 403) is left alone as a whole: it is not asked
 * again for each memory every ten minutes for ever. The first run of the 22 Nov build sent ~800 failed requests an hour
 * to a Venice key with no credit (the batch failed, then one request per memory, then the heartbeat took the next 64).
 * Now the batch that fails that way pauses the provider (1 h, doubling up to a day; cleared when it answers or when her key
 * or settings for it change), the one-by-one fallback is skipped for it, resolveEmbedder moves on to the next provider
 * she has, and she is told once that search by meaning is paused. Invented memories only.
 */

process.env.FARO_SECRETS = 'file'

const { Db } = await import('../src/db.ts')
const { App } = await import('../src/app.ts')
const { MemoryService } = await import('../src/memory/memory.ts')
const { resolveEmbedder } = await import('../src/memory/embeddings.ts')
const { ProviderError } = await import('../src/providers/types.ts')
const { embedPause } = await import('../src/providers/embed-pause.ts')
const { health } = await import('../src/services/health.ts')
const { log } = await import('../src/util.ts')

const HOUR = 3_600_000
/** The provider her main agent thinks with in these tests (twoProviders): the only one that may embed her memories. */
const MAIN = 'venice'
const out = () => new ProviderError('Insufficient USD or Diem balance to complete request. Visit https://venice.ai/settings/api to add credits.', 402, false)

/** A clock the test moves by hand: Date.now is what the pause and the heartbeat read. */
function clock() {
  const real = Date.now
  let t = real()
  Date.now = () => t
  return { advance: (ms: number) => (t += ms), restore: () => (Date.now = real) }
}

/** What log.warn said while `work` ran. */
async function warnings(work: () => Promise<void>): Promise<string[]> {
  const said: string[] = []
  const real = log.warn
  log.warn = (...args: unknown[]) => void said.push(args.map(String).join(' '))
  try {
    await work()
  } finally {
    log.warn = real
  }
  return said
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-emb-'))
  const db = new Db(dir)
  return { db, dir, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const remember = (m: InstanceType<typeof MemoryService>, n: number, from = 0) => {
  for (let i = from; i < from + n; i++) m.remember({ content: `Dato inventado ${i}: la planta ${i} del jardín de prueba florece en el mes ${(i % 12) + 1}`, kind: 'fact', importance: 3 })
  // remember() schedules its own embedSoon() timer: the heartbeat the test simulates is the only caller measured.
  clearTimeout((m as any).embedTimer)
}

test('no-balance provider: requests per day do not grow with the number of pending memories (the 22 Nov storm)', async () => {
  const { db, cleanup } = fresh()
  const time = clock()
  try {
    let requests = 0
    let batches = 0
    const m = new MemoryService(db, async () => ({
      model: 'venice/text-embedding-bge-m3',
      embed: async (texts: string[]) => {
        requests++
        if (texts.length > 1) batches++
        throw out()
      },
    }))
    remember(m, 130)
    // The app's heartbeat calls embedPending() every 5 minutes: 24 h of it.
    const said = await warnings(async () => {
      for (let tick = 0; tick < 24 * 12; tick++) {
        time.advance(5 * 60_000)
        await m.embedPending()
      }
    })
    // 1 h, 2 h, 4 h, 8 h, 16 h: five asks in a day, each one a single batch, never one request per memory.
    assert.equal(requests, 5, `the provider answered «no balance» and was still asked ${requests} times in 24 h`)
    assert.equal(batches, requests, 'no one-by-one fallback for a provider that is out of credit')
    assert.equal(said.length, 5, `one log line per pause, not one per memory: ${said.join(' | ')}`)
    assert.ok(said.every((line) => !/not embedded now/.test(line)))
    assert.ok(said.every((line) => /HTTP 402/.test(line) && !/Insufficient/.test(line)), `the status is logged, not the provider's text: ${said[0]}`)
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE embedding IS NOT NULL OR embedding_model IS NOT NULL')!.n, 0, 'a refused batch marks nothing: the memories stay pending')
  } finally {
    time.restore()
    cleanup()
  }
})

test('a key that is refused (401, 403) pauses the provider the same way; a failure that may pass does not', async () => {
  for (const status of [401, 403]) {
    const { db, cleanup } = fresh()
    const time = clock()
    try {
      let requests = 0
      const m = new MemoryService(db, async () => ({ model: 'venice/e', embed: async () => (requests++, Promise.reject(new ProviderError('Invalid API key', status, false))) }))
      remember(m, 3)
      await m.embedPending()
      time.advance(10 * 60_000)
      await m.embedPending()
      assert.equal(requests, 1, `HTTP ${status}: asked once, then left alone`)
    } finally {
      time.restore()
      cleanup()
    }
  }
  // A 5xx (or a network cut) may pass: no pause, and the one-by-one fallback still tells a bad item from a good one.
  const { db, cleanup } = fresh()
  try {
    const sent: number[] = []
    const m = new MemoryService(db, async () => ({
      model: 'venice/e',
      embed: async (texts: string[]) => {
        sent.push(texts.length)
        if (texts.length > 1 || /MALO/.test(texts[0]!)) throw new ProviderError('Bad input', 400, false)
        return texts.map(() => new Float32Array([1, 0]))
      },
    }))
    m.remember({ content: 'Dato bueno de prueba número uno', kind: 'fact' })
    m.remember({ content: 'Dato MALO de prueba', kind: 'fact' })
    m.remember({ content: 'Dato bueno de prueba número dos', kind: 'fact' })
    clearTimeout((m as any).embedTimer)
    await m.embedPending()
    assert.deepEqual(sent, [3, 1, 1, 1], 'the batch failed for one bad item: each memory is tried alone')
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE embedding_model = 'venice/e'")!.n, 2)
    assert.equal(embedPause(db).active('venice'), false, 'a bad item is not a reason to leave the provider')
  } finally {
    cleanup()
  }
})

test('«exceeded your current quota» (how OpenAI says no credit: HTTP 429) and a bare «insufficient balance» pause too; a plain rate limit does not', async () => {
  const cases = [
    { says: 'You exceeded your current quota, please check your plan and billing details.', status: 429, pauses: true, logged: /HTTP 429/ },
    { says: 'Insufficient balance to complete the request', status: undefined, pauses: true, logged: /no credit/ },
    { says: 'Rate limit reached for requests', status: 429, pauses: false, logged: undefined },
  ]
  for (const c of cases) {
    const { db, cleanup } = fresh()
    try {
      let requests = 0
      const m = new MemoryService(db, async () => ({ model: 'openai/e', embed: async () => (requests++, Promise.reject(new ProviderError(c.says, c.status, true))) }))
      remember(m, 3)
      const said = (await warnings(async () => void (await m.embedPending()))).join('\n')
      assert.equal(embedPause(db).active('openai'), c.pauses, c.says)
      if (c.pauses) {
        assert.equal(requests, 1, `${c.says}: one batch, and no request per memory`)
        assert.match(said, c.logged!)
        assert.ok(!said.includes(c.says.slice(0, 20)), 'what the provider answered is not written to the log')
      } else {
        assert.equal(requests, 4, 'a limit that passes is handled as before: the batch, then each memory alone')
      }
    } finally {
      cleanup()
    }
  }
})

test('the pause doubles each time the provider refuses again, and an answer clears it', async () => {
  const { db, cleanup } = fresh()
  const time = clock()
  try {
    let mode: 'out' | 'ok' = 'out'
    let requests = 0
    const m = new MemoryService(db, async () => ({
      model: 'venice/e',
      embed: async (texts: string[]) => {
        requests++
        if (mode === 'out') throw out()
        return texts.map(() => new Float32Array([1, 0]))
      },
    }))
    remember(m, 2)
    await m.embedPending()
    assert.equal(requests, 1)
    time.advance(30 * 60_000)
    await m.embedPending()
    assert.equal(requests, 1, 'half an hour later it is still left alone')
    time.advance(31 * 60_000)
    await m.embedPending()
    assert.equal(requests, 2, 'after the hour it is asked once more')
    time.advance(HOUR + 30 * 60_000)
    await m.embedPending()
    assert.equal(requests, 2, 'and now it waits two hours')
    mode = 'ok'
    time.advance(31 * 60_000)
    assert.equal(await m.embedPending(), 2, 'it answers: both memories get their vector')
    assert.equal(requests, 3)
    assert.equal(embedPause(db).active('venice'), false)
    // The refusal is forgotten with the answer: the next one starts at an hour again, not at four.
    mode = 'out'
    remember(m, 1, 2)
    await m.embedPending()
    assert.equal(requests, 4)
    time.advance(61 * 60_000)
    await m.embedPending()
    assert.equal(requests, 5, 'an hour, as at the start')
  } finally {
    time.restore()
    cleanup()
  }
})

/** A Faro with Venice and OpenAI as the places that could embed, and a fetch that plays both. */
async function twoProviders(o: { openai: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-emb-app-'))
  const app = new App({ dataDir: dir, realMac: false })
  await app.providers.configure('venice', { apiKey: 'clave-de-prueba-uno', enabled: true })
  if (o.openai) await app.providers.configure('openai', { apiKey: 'clave-de-prueba-dos', enabled: true })
  // Her main agent thinks with Venice: the only provider her memories may be embedded with (memory/embeddings.ts).
  app.agents.create({ template: 'main', role: 'main', provider: 'venice', model: 'm' } as any)
  const realFetch = globalThis.fetch
  const asked: string[] = []
  /** The key each request carried, to tell a stale one from the one she pasted last. */
  const keys: string[] = []
  let veniceHasCredit = false
  let veniceOnlyFor: string | undefined
  let held: { key: string; gate: Promise<void> } | undefined
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    asked.push(u)
    const sent = String((init?.headers as Record<string, string> | undefined)?.authorization)
    keys.push(sent)
    // An answer that is late: the request is out, and what it gets back is decided when it is let go.
    if (held && sent === `Bearer ${held.key}`) await held.gate
    const credit = veniceOnlyFor ? sent === `Bearer ${veniceOnlyFor}` : veniceHasCredit
    if (u.includes('venice') && !credit) return new Response(JSON.stringify({ error: { message: 'Insufficient USD or Diem balance to complete request.' } }), { status: 402, headers: { 'content-type': 'application/json' } })
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }], usage: { total_tokens: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return {
    app,
    asked,
    keys,
    topUp: () => (veniceHasCredit = true),
    /** Credit arrives on another account: only requests with this key are answered. */
    topUpOnlyFor: (key: string) => (veniceOnlyFor = key),
    /** Requests made with this key are not answered until the returned function is called. */
    hold: (key: string) => {
      let release!: () => void
      held = { key, gate: new Promise<void>((resolve) => (release = resolve)) }
      return release
    },
    cleanup: () => {
      globalThis.fetch = realFetch
      app.skills.stop()
      app.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('only her main agent’s provider embeds: a paused one is not replaced by another she has set up', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: true })
  try {
    const first = (await resolveEmbedder(app.providers, 'venice'))!
    assert.equal(first.model, 'venice/text-embedding-bge-m3')
    await assert.rejects(first.embed(['hola']), (e: any) => e.status === 402)
    assert.equal(asked.length, 1)
    // The old embedder object (the app keeps one for five minutes) does not ask again either.
    await assert.rejects(first.embed(['hola']), (e: any) => e.status === 402)
    assert.equal(asked.length, 1, 'a paused provider gets no request, not even from an embedder made before')
    assert.equal(await resolveEmbedder(app.providers, 'venice'), undefined, 'OpenAI is set up, but she did not choose it for Faro: it does not take Venice’s place')
    assert.equal(asked.length, 1)
    assert.equal(health(app.db).state('embeddings'), 'degraded', 'she is told that search by meaning is paused')
    // Her main agent on OpenAI: OpenAI embeds.
    const openai = (await resolveEmbedder(app.providers, 'openai'))!
    assert.equal(openai.model, 'openai/text-embedding-3-small')
    assert.deepEqual((await openai.embed(['hola']))[0]!.length, 2)
    assert.ok(asked[1]!.includes('openai'))
    // A provider with no embeddings (her ChatGPT plan) or no main agent: nothing to embed with, nothing sent.
    assert.equal(await resolveEmbedder(app.providers, 'chatgpt'), undefined)
    assert.equal(await resolveEmbedder(app.providers, undefined), undefined)
    assert.equal(asked.length, 2)
  } finally {
    cleanup()
  }
})

test('her ChatGPT plan as main: no memory goes to Venice or anywhere, and the notice about Venice goes when she changes', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: true })
  try {
    remember(app.memory, 3)
    assert.equal(await app.memory.embedPending(), 0, 'Venice, her main provider then, has no credit')
    assert.equal(asked.length, 1)
    // Chosen again (the app does it at most every five minutes), Venice is paused: she is told.
    assert.equal(await resolveEmbedder(app.providers, MAIN), undefined)
    assert.equal(health(app.db).state('embeddings'), 'degraded')
    // She moves her main agent to her ChatGPT plan: the embedder the app keeps is not reused past that change.
    app.db.run("UPDATE agents SET provider = 'chatgpt' WHERE role = 'main'")
    assert.equal(await app.memory.embedPending(), 0)
    assert.equal(asked.length, 1, `nothing more was sent, not to Venice and not to OpenAI: ${asked.join(' ')}`)
    assert.equal(health(app.db).state('embeddings'), undefined, 'a plan with no embeddings is no fault: Faro searches by words')
  } finally {
    cleanup()
  }
})

test('with no other provider, she is told once that search by meaning is paused; her new key, or an answer, clears it', async () => {
  const { app, asked, topUp, cleanup } = await twoProviders({ openai: false })
  try {
    const first = (await resolveEmbedder(app.providers, MAIN))!
    await assert.rejects(first.embed(['hola']))
    assert.equal(await resolveEmbedder(app.providers, MAIN), undefined, 'nothing is left to embed with')
    const board = health(app.db)
    assert.equal(board.state('embeddings'), 'degraded')
    const told = board.failing('en').find((p) => p.id === 'embeddings')!
    assert.match(told.detail, /Venice/)
    assert.match(told.detail, /paused/i)
    // Said again, it is the same notice: not a second one, and it does not count towards an alarm.
    const since = told.since
    await resolveEmbedder(app.providers, MAIN)
    await resolveEmbedder(app.providers, MAIN)
    const again = board.failing('en').filter((p) => p.id === 'embeddings')
    assert.equal(again.length, 1)
    assert.equal(again[0]!.since, since)
    assert.equal(again[0]!.failures, 0)
    assert.equal(asked.length, 1, 'and none of this asked Venice anything')
    // A key she changes for another provider does not end Venice's pause, nor the notice about it.
    await app.providers.configure('deepseek', { apiKey: 'clave-de-prueba-tres', enabled: true })
    assert.equal(embedPause(app.db).active('venice'), true)
    assert.equal(board.state('embeddings'), 'degraded')
    // She pastes another key: the pause is over at once, with no wait for the hour, and so is the notice.
    await app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    assert.equal(embedPause(app.db).active('venice'), false)
    assert.equal(board.state('embeddings'), undefined)
    const back = (await resolveEmbedder(app.providers, MAIN))!
    assert.equal(back.model, 'venice/text-embedding-bge-m3')
    // It is out of credit still: one request refused, and the notice is back (a new one, since it began again).
    await assert.rejects(back.embed(['hola']))
    assert.equal(asked.length, 2)
    assert.equal(await resolveEmbedder(app.providers, MAIN), undefined)
    assert.equal(board.state('embeddings'), 'degraded')
    // Credit arrives, her key is saved again: it answers, and nothing is said any more.
    topUp()
    await app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    await (await resolveEmbedder(app.providers, MAIN))!.embed(['hola'])
    assert.equal(asked.length, 3)
    assert.equal(board.state('embeddings'), undefined)
  } finally {
    cleanup()
  }
})

test('a key she pastes for a provider that refused is the one used next, though the app keeps its embedder for five minutes', async () => {
  const { app, asked, keys, topUpOnlyFor, cleanup } = await twoProviders({ openai: false })
  try {
    app.memory.remember({ content: 'Dato inventado: Marta riega las plantas los lunes', kind: 'fact' })
    clearTimeout((app.memory as any).embedTimer)
    assert.equal(await app.memory.embedPending(), 0, 'no credit: nothing is embedded, and Venice is paused')
    assert.equal(asked.length, 1)
    assert.equal(embedPause(app.db).active('venice'), true)
    // She pastes the key of an account that has credit. The embedder the app made a moment ago still holds the old key.
    topUpOnlyFor('otra-clave-de-prueba')
    await app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    assert.equal(embedPause(app.db).active('venice'), false)
    assert.equal(await app.memory.embedPending(), 1, 'the next try carries her new key and gets its vector')
    assert.equal(keys.at(-1), 'Bearer otra-clave-de-prueba', `the request carried ${keys.at(-1)}`)
    assert.equal(embedPause(app.db).active('venice'), false, 'and the old key does not bring the pause back')
  } finally {
    cleanup()
  }
})

test('the whole chain, as the app runs it: a day of heartbeats against a Venice with no credit is a handful of requests', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: false })
  const time = clock()
  try {
    remember(app.memory, 130)
    const said = await warnings(async () => {
      // The heartbeat of app.ts, every 5 minutes: the embedder is chosen again at each one (the app keeps it five minutes).
      for (let tick = 0; tick < 24 * 12; tick++) {
        time.advance(5 * 60_000)
        await app.memory.embedPending()
      }
    })
    // The real request and the real embedder this time, not a stand-in: 1 h, 2 h, 4 h, 8 h, 16 h.
    assert.equal(asked.length, 5, `Venice said «no balance» and was asked ${asked.length} times in 24 h (it was ~800 an hour)`)
    assert.ok(asked.every((u) => u.includes('venice') && u.endsWith('/embeddings')))
    assert.equal(said.filter((line) => /refused/.test(line)).length, 5, said.join(' | '))
    assert.equal(health(app.db).state('embeddings'), 'degraded', 'and she was told that search by meaning is paused')
  } finally {
    time.restore()
    cleanup()
  }
})

test('without a provider that could embed at all, there is nothing to tell her', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-emb-none-'))
  const app = new App({ dataDir: dir, realMac: false })
  try {
    assert.equal(await resolveEmbedder(app.providers, MAIN), undefined)
    assert.equal(health(app.db).state('embeddings'), undefined)
  } finally {
    app.skills.stop()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/*
 * A provider that is set up but whose key is missing (the Keychain lost it, a copy of the database came without it, the
 * secret store does not answer): no request can be made, and every memory would fail the same way, each with its own
 * line in the log (780 an hour, with no request sent). It is paused as a refusal is: one line, the same wait, and the
 * key she pastes ends it.
 */
/** The heartbeat of app.ts, every 5 minutes, for 24 h; what the log said meanwhile. */
const aDayOfHeartbeats = (app: InstanceType<typeof App>, time: ReturnType<typeof clock>) =>
  warnings(async () => {
    for (let tick = 0; tick < 24 * 12; tick++) {
      time.advance(5 * 60_000)
      await app.memory.embedPending()
    }
  })

test('V-C · a provider that is set up but has no key is paused like one that refuses: a day of heartbeats is five lines and no request', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: false })
  const time = clock()
  try {
    await app.secrets.delete('provider:venice')
    remember(app.memory, 130)
    const said = await aDayOfHeartbeats(app, time)
    assert.equal(asked.length, 0, 'there was no key to send: nothing went out')
    // 1 h, 2 h, 4 h, 8 h, 16 h, as for a refusal: one line for each pause, not one for each memory.
    assert.equal(said.length, 5, `${said.length} lines in the log: ${said.slice(0, 3).join(' | ')}`)
    assert.ok(said.every((line) => /venice/.test(line) && /no key/.test(line) && !/not embedded now|\(batch\)/.test(line)), said[0])
    assert.equal(embedPause(app.db).active('venice'), true)
    assert.equal(health(app.db).state('embeddings'), 'degraded', 'and she was told that search by meaning is paused')
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE embedding IS NOT NULL OR embedding_model IS NOT NULL')!.n, 0, 'a failed try marks nothing: the memories stay pending')
  } finally {
    time.restore()
    cleanup()
  }
})

test('the key she pastes for a provider that had none ends its pause, and the next try carries it', async () => {
  const { app, asked, keys, topUp, cleanup } = await twoProviders({ openai: false })
  try {
    topUp()
    await app.secrets.delete('provider:venice')
    app.memory.remember({ content: 'Dato inventado: Lucía riega las plantas los martes', kind: 'fact' })
    clearTimeout((app.memory as any).embedTimer)
    assert.equal(await app.memory.embedPending(), 0, 'no key: nothing is embedded')
    assert.equal(embedPause(app.db).active('venice'), true)
    assert.equal(asked.length, 0)
    await app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    assert.equal(embedPause(app.db).active('venice'), false, 'the pause is over at once, with no wait for the hour')
    assert.equal(health(app.db).state('embeddings'), undefined, 'and so is the notice')
    assert.equal(await app.memory.embedPending(), 1)
    assert.equal(keys.at(-1), 'Bearer otra-clave-de-prueba')
  } finally {
    cleanup()
  }
})

test('a key that cannot be read now (the secret store fails) is the same: one pause, one line, no request per memory', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: false })
  const time = clock()
  try {
    app.secrets.get = async () => Promise.reject(new Error('La app de Faro no respondió (secretos)'))
    remember(app.memory, 20)
    const said = await warnings(async () => {
      for (let tick = 0; tick < 6; tick++) {
        time.advance(5 * 60_000)
        await app.memory.embedPending()
      }
    })
    assert.equal(asked.length, 0)
    assert.equal(said.length, 1, `half an hour of heartbeats, ${said.length} lines: ${said.slice(0, 3).join(' | ')}`)
    assert.equal(embedPause(app.db).active('venice'), true)
  } finally {
    time.restore()
    cleanup()
  }
})

test('with another provider set up, her main one with no key is paused, and the other is never asked in its place', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: true })
  const time = clock()
  try {
    await app.secrets.delete('provider:venice')
    remember(app.memory, 1)
    // The first try finds out that Venice has no key; the app keeps the embedder it made for five minutes, then chooses again.
    assert.equal(await app.memory.embedPending(), 0)
    time.advance(6 * 60_000)
    assert.equal(await app.memory.embedPending(), 0, 'OpenAI does not take over: she did not choose it for Faro')
    assert.equal(asked.length, 0, asked.join(' '))
    assert.equal(app.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE embedding_model IS NOT NULL')!.n, 0)
    assert.equal(health(app.db).state('embeddings'), 'degraded', 'she is told that search by meaning is paused')
  } finally {
    time.restore()
    cleanup()
  }
})

test('three heartbeats at once on a provider with no key are one pause of an hour and one line', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: false })
  try {
    await app.secrets.delete('provider:venice')
    remember(app.memory, 10)
    const said = await warnings(async () => void (await Promise.all([app.memory.embedPending(), app.memory.embedPending(), app.memory.embedPending()])))
    assert.equal(asked.length, 0)
    assert.equal(said.length, 1, `${said.length} lines: ${said.slice(0, 3).join(' | ')}`)
    assert.match(said[0]!, /not asked again for 1 h/, 'the other two did not double the wait')
  } finally {
    cleanup()
  }
})

test('her main provider with no key is paused once and named; another with no key is never looked at', async () => {
  const { app, asked, cleanup } = await twoProviders({ openai: true })
  const time = clock()
  try {
    await app.secrets.delete('provider:venice')
    await app.secrets.delete('provider:openai')
    remember(app.memory, 20)
    const said = await warnings(async () => {
      for (let tick = 0; tick < 6; tick++) {
        time.advance(5 * 60_000)
        await app.memory.embedPending()
      }
    })
    assert.equal(asked.length, 0)
    assert.equal(said.length, 1, `one line, for her main provider, not one for each memory: ${said.slice(0, 3).join(' | ')}`)
    assert.match(said[0]!, /venice/)
    const told = health(app.db).failing('en').find((p) => p.id === 'embeddings')!
    assert.match(told.detail, /Venice/)
    assert.doesNotMatch(told.detail, /OpenAI/)
  } finally {
    time.restore()
    cleanup()
  }
})

/*
 * The key she pastes ends the pause once it is saved. A request that went out with the old key and is answered after that
 * is an answer for the old key: it says nothing of the new one, so it cannot pause the provider again for an hour.
 */
test('V-D · a refusal that answers the old key does not pause the key she pasted while the request was out', async () => {
  const { app, keys, hold, topUpOnlyFor, cleanup } = await twoProviders({ openai: false })
  try {
    app.memory.remember({ content: 'Dato inventado: Leo guarda las semillas en el cajón azul', kind: 'fact' })
    clearTimeout((app.memory as any).embedTimer)
    topUpOnlyFor('otra-clave-de-prueba')
    const release = hold('clave-de-prueba-uno')
    const inFlight = app.memory.embedPending()
    await until(() => keys.length === 1, 20_000, 'the request with the old key to go out')
    await app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    release()
    assert.equal(await inFlight, 0, 'the old key was refused: it embedded nothing')
    assert.equal(embedPause(app.db).active('venice'), false, 'its «no credit» is the old key’s, not the new one’s')
    assert.equal(await app.memory.embedPending(), 1, 'the next try carries the new key and gets its vector')
    assert.deepEqual(keys, ['Bearer clave-de-prueba-uno', 'Bearer otra-clave-de-prueba'], 'one request for each key: the old refusal did not send the memories one by one')
  } finally {
    cleanup()
  }
})

test('the old key’s late answer is ignored, but a refusal of the new key itself still pauses', async () => {
  const { app, keys, hold, cleanup } = await twoProviders({ openai: false })
  try {
    app.memory.remember({ content: 'Dato inventado: Marta cambió el riego del jardín', kind: 'fact' })
    clearTimeout((app.memory as any).embedTimer)
    const release = hold('clave-de-prueba-uno')
    const inFlight = app.memory.embedPending()
    await until(() => keys.length === 1, 20_000, 'the request with the old key to go out')
    await app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    release()
    await inFlight
    assert.equal(embedPause(app.db).active('venice'), false)
    // The account of the new key has no credit either: that is its own refusal.
    assert.equal(await app.memory.embedPending(), 0)
    assert.equal(keys.at(-1), 'Bearer otra-clave-de-prueba')
    assert.equal(embedPause(app.db).active('venice'), true, 'now it is the new key that was refused')
  } finally {
    cleanup()
  }
})

test('the pause ends when the new key is saved, not before: a change that is refused leaves it as it was', async () => {
  const { app, cleanup } = await twoProviders({ openai: false })
  try {
    app.memory.remember({ content: 'Dato inventado: Lucía anota el riego en la libreta', kind: 'fact' })
    clearTimeout((app.memory as any).embedTimer)
    assert.equal(await app.memory.embedPending(), 0)
    assert.equal(embedPause(app.db).active('venice'), true, 'no credit: paused')
    // An address that is not accepted saves nothing: nothing changed for the provider.
    await assert.rejects(app.providers.configure('venice', { baseUrl: 'ftp://venice.example' }))
    assert.equal(embedPause(app.db).active('venice'), true, 'a change that did not go through does not end the pause')
    // The store is slow to take the key she pastes: until it has it, the old one is the one that would be sent.
    let saved!: () => void
    const slow = new Promise<void>((resolve) => (saved = resolve))
    const set = app.secrets.set.bind(app.secrets)
    app.secrets.set = async (name, value) => {
      await slow
      await set(name, value)
    }
    const pasting = app.providers.configure('venice', { apiKey: 'otra-clave-de-prueba', enabled: true })
    assert.equal(embedPause(app.db).active('venice'), true, 'her key is not saved yet')
    saved()
    await pasting
    assert.equal(embedPause(app.db).active('venice'), false, 'saved: the provider is asked again at once')
  } finally {
    cleanup()
  }
})

test('a refusal of a request made after she changed the key does pause, in the middle of the one-by-one fallback too', async () => {
  const { db, cleanup } = fresh()
  try {
    let calls = 0
    const m = new MemoryService(db, async () => ({
      model: 'venice/e',
      embed: async (texts: string[]) => {
        calls++
        // The batch fails for one bad item, so each memory is tried alone.
        if (texts.length > 1) throw new ProviderError('Bad input', 400, false)
        if (calls === 2) {
          // She pastes another key while the first memory is being embedded; that request still gets its vector.
          embedPause(db).clear('venice')
          return [new Float32Array([1, 0])]
        }
        // The second memory is asked with the key she pasted, and that one is refused.
        throw out()
      },
    }))
    remember(m, 3)
    await m.embedPending()
    assert.equal(calls, 3, 'the batch, the first memory, and the second one that was refused: the rest is not tried')
    assert.equal(embedPause(db).active('venice'), true, 'a refusal of the new key pauses it')
  } finally {
    cleanup()
  }
})
