import { test, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * Search by meaning on her Mac (services/local-embeddings.ts, services/embed-worker.mjs, memory/embeddings.ts): when
 * none of her models can embed her memories, she can turn on a free model that runs on the Mac. Pinned here, without
 * the network and without the model (a small file stands in for it, a fetch that never leaves the process for Hugging
 * Face, and a script that speaks the worker's protocol for llama.cpp):
 *
 *  - who embeds: her main agent's provider when it can and is not paused; otherwise the Mac's model, when she turned it
 *    on and it is ready; otherwise nobody (words). Never any other provider. A model server on this Mac that already
 *    has bge-m3 embeds as her provider does when her main agent thinks with it;
 *  - the download: nothing without her yes; only the pinned file, over https, with its exact size and SHA-256; its
 *    progress is heard; a partial or wrong file is never used, and stopping it leaves nothing;
 *  - the worker: one at a time, boxed, no environment, JSON lines; each request has its limit; a crash or a hang ends
 *    that request with a clear error and the next one starts a fresh worker; it is let go when idle; none is left;
 *  - the rules that keep text on the Mac let the Mac's model see it all; a remote embedder gets nothing more than before;
 *    when the model changes her memories are embedded again, and a search never mixes models;
 *  - the setting she (or the agent, with her yes) changes, the health board's fact, and the routes.
 * Invented people only (Marta, Lucía, Leo), and *.example addresses.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { bus } = await import('../src/bus.ts')
const { Db } = await import('../src/db.ts')
const { say, setLanguage } = await import('../src/i18n/index.ts')
const { resolveEmbedder } = await import('../src/memory/embeddings.ts')
const { MemoryService } = await import('../src/memory/memory.ts')
const { BGE_M3, MAC_EMBED_MODEL, LOCAL_EMBEDDINGS_SETTING, localEmbeddings, modelSize } = await import('../src/services/local-embeddings.ts')
const { health, refreshHealth } = await import('../src/services/health.ts')
const { embedPolicy } = await import('../src/services/side-providers.ts')
const { SettingRefused, applySetting, describeSettings, settingEntry, settingsHistory } = await import('../src/settings/registry.ts')
const { sandboxAvailable } = await import('../src/tools/seatbelt.ts')
const { log } = await import('../src/util.ts')

import type { App as AppType } from '../src/app.ts'
import type { FaroEvent } from '../src/bus.ts'
import type { Embedder } from '../src/memory/embeddings.ts'
import type { LocalEmbeddingsOptions, LocalEmbeddingsStatus } from '../src/services/local-embeddings.ts'
import type { ModelFile } from '../src/services/local-stt.ts'

const dirs: string[] = []
after(() => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
  setLanguage('auto')
})

const folder = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `faro-significado-${name}-`))
  dirs.push(dir)
  return dir
}
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const alive = (pid: number | undefined) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const fromMac = { by: 'api', who: { kind: 'desktop' } } as any

// ── Stand-ins: the model, where it is «published», and the worker ──

/** A small file in the model's place: its content can tell the stand-in worker how to behave («FATAL», «NEVER READY»). */
function fakeModel(content = 'modelo de prueba para Marta') {
  const data = Buffer.from(content.padEnd(4096, '.'))
  const file: ModelFile = { name: 'bge-m3-Q8_0.gguf', url: 'https://models.example/pinned/bge-m3-Q8_0.gguf', bytes: data.length, sha256: sha256(data) }
  return { data, file }
}

/** The model «downloaded» without the network: in its place, as the download leaves it. */
function place(dataDir: string, data: Buffer) {
  const dir = join(dataDir, 'models', 'bge-m3')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'bge-m3-Q8_0.gguf'), data)
}

/** A Response as fetch gives it after following redirects: with the address it ended at. */
function answer(body: BodyInit | null, url: string, status = 200): Response {
  const res = new Response(body, { status })
  Object.defineProperty(res, 'url', { value: url })
  return res
}

/** What stands in for Hugging Face: the pinned address answers with the model's bytes, or with what a test puts instead. */
function network(model: { data: Buffer; file: ModelFile }, over?: (init: RequestInit) => Response) {
  const calls: string[] = []
  const fetcher = (async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    calls.push(url)
    if (url !== model.file.url) throw new Error(`nothing is published at ${url}`)
    return over ? over(init) : answer(new Uint8Array(model.data), url)
  }) as typeof fetch
  return { calls, fetch: fetcher }
}

/** A download that sends its first bytes and then waits: it only ends when it is stopped. */
function stalled(init: RequestInit, url: string): Response {
  const signal = init.signal!
  return answer(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1000))
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      },
    }),
    url,
  )
}

/*
 * The worker's protocol without llama.cpp: «ready», then one answer per request, in order. A text decides what it does:
 * «crash» ends the process, «hang» is never answered, «boom» is answered with an error, «slow» takes 400 ms, «net:PORT»
 * tries to reach this Mac's PORT and says whether it could. Each vector has a 1 at a place the text decides and, at 1000,
 * how many texts its request carried. The model file can say «FATAL» (it cannot start) or «NEVER READY».
 */
const FAKE_WORKER = `
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
const args = {}
for (let i = 2; i + 1 < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1]
const say = (m, then) => process.stdout.write(JSON.stringify(m) + '\\n', then)
const model = readFileSync(args.model, 'utf8')
const unit = (at, n) => {
  const v = new Float32Array(1024)
  v[at] = 1
  v[1000] = n
  return Buffer.from(v.buffer).toString('base64')
}
const place = (text) => [...text].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 997, 7)
if (model.includes('FATAL')) say({ fatal: 'no Metal device' }, () => process.exit(1))
else {
  let idle
  const rest = () => {
    clearTimeout(idle)
    idle = setTimeout(() => process.exit(0), Number(args['idle-ms']))
  }
  const reply = async ({ id, texts }) => {
    if (texts.includes('crash')) process.exit(3)
    if (texts.includes('hang')) return
    if (texts.includes('boom')) return say({ id, error: 'boom' })
    if (texts.includes('slow')) await new Promise((r) => setTimeout(r, 400))
    const net = texts.find((t) => t.startsWith('net:'))
    if (net) {
      const reached = await new Promise((r) => {
        const s = connect(Number(net.slice(4)), '127.0.0.1')
        s.on('connect', () => (s.destroy(), r(true)))
        s.on('error', () => r(false))
      })
      return say({ id, vectors: [unit(reached ? 1 : 2, 1)] })
    }
    say({ id, vectors: texts.map((t) => (t ? unit(place(t), texts.length) : null)) })
  }
  if (!model.includes('NEVER READY')) setTimeout(() => say({ ready: { dimensions: 1024, context: Number(args.context) } }), 20)
  let turn = Promise.resolve()
  createInterface({ input: process.stdin })
    .on('line', (line) => {
      rest()
      turn = turn.then(() => reply(JSON.parse(line)))
    })
    .on('close', () => turn.then(() => process.exit(0)))
  rest()
}
`
/** The stand-in worker, in a folder of its own outside her data (the box reads it as it reads Faro's own code). */
function fakeWorker(): string {
  const path = join(folder('worker'), 'embed-worker.mjs')
  writeFileSync(path, FAKE_WORKER)
  return path
}

/** A Faro whose search by meaning on the Mac is the stand-ins'. `on`: she said yes; `installed`: the model is here. */
function faro(t: TestContext, o: { on?: boolean; installed?: boolean; model?: { data: Buffer; file: ModelFile }; opts?: LocalEmbeddingsOptions; over?: (init: RequestInit) => Response } = {}) {
  const dataDir = folder('app')
  const app: AppType = new App({ dataDir, realMac: false })
  const model = o.model ?? fakeModel()
  const net = network(model, o.over)
  const local = localEmbeddings(app, { file: model.file, fetch: net.fetch, worker: fakeWorker(), supported: true, startMs: 5000, requestMs: 5000, idleMs: 60_000, ...o.opts })
  if (o.installed) place(dataDir, model.data)
  if (o.on) app.db.setSetting(LOCAL_EMBEDDINGS_SETTING, true)
  t.after(() => app.db.raw.isOpen && app.stop())
  return { app, dataDir, local, net, model }
}

/** The real fetch, put back after every test that stands in for her providers (however many stand-ins it stacked). */
const REAL_FETCH = globalThis.fetch

/** Her providers' answers: Venice and OpenAI embed (Venice without credit, when asked); a model server on this Mac lists and embeds. */
function providersNet(t: TestContext, o: { veniceOut?: boolean; localModels?: string[] } = {}) {
  const real = REAL_FETCH
  const asked: string[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    asked.push(u)
    if (u.endsWith('/models')) return new Response(JSON.stringify({ data: (o.localModels ?? []).map((id) => ({ id })) }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (u.includes('venice') && o.veniceOut) return new Response(JSON.stringify({ error: { message: 'Insufficient USD or Diem balance to complete request.' } }), { status: 402 })
    const texts = JSON.parse(String(init?.body ?? '{}')).input ?? []
    return new Response(JSON.stringify({ data: texts.map((_: string, index: number) => ({ index, embedding: [3, 4] })), usage: { total_tokens: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const restore = () => void (globalThis.fetch = real)
  t.after(restore)
  return { asked, restore }
}

/** Her main agent, thinking with `provider` (set up with a test key when it takes one). */
async function mainOn(app: AppType, provider: string, o: { baseUrl?: string } = {}) {
  if (provider === 'local') await app.providers.configure('local', { baseUrl: o.baseUrl ?? 'http://127.0.0.1:11434/v1', enabled: true })
  else await app.providers.configure(provider, { apiKey: `clave-de-prueba-${provider}`, enabled: true })
  const main = app.agents.list().find((a) => a.role === 'main')
  if (main) app.db.run('UPDATE agents SET provider = ? WHERE id = ?', provider, main.id)
  else app.agents.create({ template: 'main', role: 'main', provider, model: 'm' } as any)
}

/** Forgets the embedder the app keeps for five minutes: the next search chooses again. */
const chooseAgain = (app: AppType) => void ((app as any).embedder = undefined)

const statusEvents = (t: TestContext) => {
  const seen: LocalEmbeddingsStatus[] = []
  t.after(bus.subscribe((e: FaroEvent) => void (e.type === 'embeddings.local' && seen.push(e.status as LocalEmbeddingsStatus))))
  return seen
}

/** What log.warn said while `work` ran. */
async function warnings(work: () => Promise<unknown>): Promise<string[]> {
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

const remembered = (m: InstanceType<typeof MemoryService>) => clearTimeout((m as any).embedTimer)

// ── The model ──

test('the model: bge-m3 Q8_0 by its pinned revision, exact size and SHA-256; its vectors have a name of their own; 635 MB said', () => {
  assert.deepEqual(BGE_M3, {
    name: 'bge-m3-Q8_0.gguf',
    url: 'https://huggingface.co/gpustack/bge-m3-GGUF/resolve/2d48f1737679ad900d5c26c5aad5410e9c70fdca/bge-m3-Q8_0.gguf',
    bytes: 634553760,
    sha256: '950f4a8e5e19477a6d3c26d2f162233c20002c601f75e4b002e3239997821167',
  })
  // A revision is a commit, never a branch that could move under the hash.
  assert.match(BGE_M3.url, /^https:\/\/huggingface\.co\/gpustack\/bge-m3-GGUF\/resolve\/[0-9a-f]{40}\/bge-m3-Q8_0\.gguf$/)
  assert.equal(MAC_EMBED_MODEL, 'mac/bge-m3-q8_0')
  assert.notEqual(MAC_EMBED_MODEL, 'venice/text-embedding-bge-m3', 'never mixed with Venice’s vectors')
  assert.equal(modelSize(), '635 MB')
})

// ── Nothing without her yes ──

test('nothing is downloaded without her yes: reading, choosing an embedder, the health board and the heartbeat fetch nothing', async (t) => {
  const { app, local, net } = faro(t)
  providersNet(t)
  await mainOn(app, 'anthropic')
  app.memory.remember({ content: 'Marta es alérgica a los frutos secos.' })
  remembered(app.memory)
  assert.equal(app.db.setting(LOCAL_EMBEDDINGS_SETTING, false), false, 'off until she turns it on')
  assert.equal(local.status().state, 'off')
  assert.equal(await app.memoryEmbedder(), undefined)
  await refreshHealth(app)
  assert.equal(await app.memory.embedPending(), 0)
  local.resume()
  assert.deepEqual(net.calls, [])
  assert.equal(local.status().installed, false)
  assert.equal(existsSync(join(app.options.dataDir, 'models', 'bge-m3')), false)
})

// ── The download ──

test('turning it on: only the pinned file comes down, its progress is heard, and it is ready to use', async (t) => {
  const model = fakeModel()
  const { app, local, net, dataDir } = faro(t, { model })
  const seen = statusEvents(t)
  const applied = applySetting(app, 'localEmbeddings', true, fromMac)
  assert.deepEqual([applied.old, applied.value, applied.changed], [false, true, true])
  assert.equal(local.status().state, 'downloading')
  await until(() => local.status().state === 'ready')
  assert.deepEqual(net.calls, [model.file.url])
  const dir = join(dataDir, 'models', 'bge-m3')
  assert.deepEqual(readdirSync(dir), ['bge-m3-Q8_0.gguf'], 'no temporary file is left')
  assert.ok(readFileSync(join(dir, 'bge-m3-Q8_0.gguf')).equals(model.data))
  assert.equal(statSync(join(dir, 'bge-m3-Q8_0.gguf')).mode & 0o777, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  // Her apps heard it begin, move and end; the Bitácora says it is ready.
  await until(() => seen.at(-1)?.state === 'ready')
  assert.equal(seen[0]!.state, 'downloading')
  assert.ok(seen.some((s) => s.installing && s.installing.total === model.file.bytes))
  assert.ok(seen.every((s) => !s.installing || s.installing.received <= s.installing.total))
  await until(() => app.activity.list().some((a) => a.title === say('memory.busquedaLocalLista')))
  // Turned on again with the model here: nothing more comes down.
  applySetting(app, 'localEmbeddings', true, fromMac)
  assert.deepEqual(net.calls, [model.file.url])
})

test('a file of another size or another SHA-256 is refused and deleted; a cut download and an http address leave nothing', async (t) => {
  const model = fakeModel()
  providersNet(t)
  const cases: [string, (init: RequestInit) => Response, string][] = [
    ['bigger', () => answer(new Uint8Array(Buffer.concat([model.data, Buffer.from('x')])), model.file.url), say('memory.busquedaLocalNoCuadra')],
    ['smaller', () => answer(new Uint8Array(model.data.subarray(1)), model.file.url), say('memory.busquedaLocalNoCuadra')],
    ['same size, other bytes', () => answer(new Uint8Array(Buffer.alloc(model.data.length, 1)), model.file.url), say('memory.busquedaLocalNoCuadra')],
    [
      'cut',
      () =>
        answer(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(model.data.subarray(0, 1000)))
              c.error(new Error('connection reset'))
            },
          }),
          model.file.url,
        ),
      say('memory.busquedaLocalDescarga'),
    ],
    ['http', () => answer(new Uint8Array(model.data), 'http://models.example/bge-m3-Q8_0.gguf'), say('memory.busquedaLocalDescarga')],
    ['404', () => answer(null, model.file.url, 404), say('memory.busquedaLocalDescarga')],
  ]
  for (const [how, over, error] of cases) {
    const { app, local, dataDir } = faro(t, { model, over })
    const said = await warnings(async () => {
      applySetting(app, 'localEmbeddings', true, fromMac)
      await until(() => local.status().state === 'failed', 5000, how)
    })
    const s = local.status()
    assert.equal(s.error, error, how)
    assert.equal(s.installed, false, how)
    assert.equal(local.ready(), false, how)
    assert.equal(existsSync(join(dataDir, 'models', 'bge-m3')), false, `${how}: nothing half-downloaded stays`)
    assert.equal(local.choice().embedder, undefined, `${how}: a failed download is never used`)
    assert.ok(said.length >= 1 && said.every((l) => l.length < 200), how)
    // The health board says why, calmly, and where to try again; the agent reads the same.
    await mainOn(app, 'anthropic')
    await app.memoryEmbedder()
    const part = health(app.db).failing('es').find((p) => p.id === 'embeddings')!
    assert.equal(part.state, 'degraded', how)
    assert.ok(part.detail.includes(error), how)
    assert.match(part.fix, /Ajustes › Modelo de IA/)
  }
})

test('turning it off stops a download under way and leaves nothing; on again tries anew', async (t) => {
  const model = fakeModel()
  let slow = true
  const { app, local, dataDir, net } = faro(t, { model, over: (init) => (slow ? stalled(init, model.file.url) : answer(new Uint8Array(model.data), model.file.url)) })
  applySetting(app, 'localEmbeddings', true, fromMac)
  await until(() => (local.status().installing?.received ?? 0) > 0)
  applySetting(app, 'localEmbeddings', false, fromMac)
  await until(() => !existsSync(join(dataDir, 'models', 'bge-m3')))
  assert.equal(local.status().state, 'off')
  assert.equal(local.status().error, undefined, 'stopped is not an error')
  slow = false
  applySetting(app, 'localEmbeddings', true, fromMac)
  await until(() => local.status().state === 'ready')
  assert.equal(net.calls.length, 2)
  // Newest first: on, off, on.
  assert.deepEqual(
    settingsHistory(app, { name: 'localEmbeddings' }).map((c) => [c.old, c.value]),
    [
      [false, true],
      [true, false],
      [false, true],
    ],
  )
})

test('her yes stands across a restart: a model that did not finish coming down comes down again', async (t) => {
  const { local, net } = faro(t, { on: true })
  assert.equal(local.status().state, 'downloading', 'on and not here yet: it is coming')
  local.resume()
  await until(() => local.status().state === 'ready')
  assert.equal(net.calls.length, 1)
  local.resume()
  assert.equal(net.calls.length, 1, 'here already: nothing again')
  // app.start() resumes it (the same call).
  assert.match(readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8'), /localEmbeddings\(this\)\.resume\(\)/)
})

// ── The worker ──

test('the worker: started when needed, JSON lines in order, a few texts per request, one process for all of it', async (t) => {
  const { local } = faro(t, { on: true, installed: true })
  assert.equal(local.workerPid(), undefined, 'nothing runs before it is needed')
  const texts = Array.from({ length: 40 }, (_, i) => `recuerdo ${i} de Lucía`)
  const vectors = await local.embed(texts)
  assert.equal(vectors.length, 40)
  assert.ok(vectors.every((v) => v instanceof Float32Array && v.length === 1024))
  // Requests of 16 at most: a question asked meanwhile waits for one small request, not for the whole batch.
  assert.deepEqual(vectors.map((v) => v[1000]), [...Array(32).fill(16), ...Array(8).fill(8)])
  // The same text, the same vector; another text, another.
  const [a, b, c] = await local.embed(['Leo juega al fútbol', 'Leo juega al fútbol', 'Lucía toma café'])
  assert.deepEqual([...a!.slice(0, 1000)], [...b!.slice(0, 1000)])
  assert.notDeepEqual([...a!.slice(0, 1000)], [...c!.slice(0, 1000)])
  // A text with nothing to embed is all zeros (cosine 0 with everything: never found by meaning).
  const [empty] = await local.embed([''])
  assert.ok(empty!.slice(0, 1000).every((x) => x === 0))
  assert.ok(alive(local.workerPid()))
})

test('the worker runs in Faro’s box: it cannot reach the network, not even this Mac', async (t) => {
  if (!sandboxAvailable()) return t.skip('macOS only (sandbox-exec)')
  const server = createTcpServer((s) => s.end())
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  t.after(() => server.close())
  const { local } = faro(t, { on: true, installed: true })
  const [v] = await local.embed([`net:${port}`])
  assert.equal(v![2], 1, 'the connection was refused inside the box')
  assert.equal(v![1], 0)
})

test('a worker that dies ends its request with a clear error, and the next request starts a fresh one', async (t) => {
  const { local } = faro(t, { on: true, installed: true })
  await local.embed(['Marta'])
  const first = local.workerPid()!
  const said = await warnings(() => assert.rejects(local.embed(['crash']), (e: any) => e.message === say('memory.busquedaLocalFallo') && e.status === 502))
  await until(() => !alive(first), 2000, 'the dead worker to be gone')
  assert.ok(said.some((l) => /worker ended: exited \(3\)/.test(l)), said.join('\n'))
  assert.ok(said.every((l) => !l.includes('crash')), 'the log never quotes what it was given')
  const [v] = await local.embed(['Marta'])
  assert.ok(v)
  assert.notEqual(local.workerPid(), first)
  // An error it answers ends that request only.
  const still = local.workerPid()
  await warnings(() => assert.rejects(local.embed(['boom']), (e: any) => e.message === say('memory.busquedaLocalFallo')))
  assert.equal(local.workerPid(), still)
})

test('a worker that does not answer is stopped at its limit: that request fails, the process is gone, the next one is fresh', async (t) => {
  const { local } = faro(t, { on: true, installed: true, opts: { requestMs: 300 } })
  await local.embed(['Leo'])
  const first = local.workerPid()!
  await warnings(() => assert.rejects(local.embed(['hang']), (e: any) => e.message === say('memory.busquedaLocalTardo')))
  await until(() => !alive(first), 2000, 'the stuck worker to be gone')
  const [v] = await local.embed(['Leo'])
  assert.ok(v)
  assert.notEqual(local.workerPid(), first)
})

test('one who stops waiting (a question has 1.2 s) does not stop the worker: it stays for the next one', async (t) => {
  const { local } = faro(t, { on: true, installed: true })
  await local.embed(['Lucía'])
  const pid = local.workerPid()
  await assert.rejects(local.embed(['slow'], { timeoutMs: 50 }))
  const [v] = await local.embed(['Lucía'])
  assert.ok(v)
  assert.equal(local.workerPid(), pid)
})

test('a worker that cannot start, or never gets ready, fails with «no arrancó», and memory does not try it text by text', async (t) => {
  const fatal = faro(t, { on: true, installed: true, model: fakeModel('FATAL modelo') })
  const said = await warnings(() => assert.rejects(fatal.local.embed(['Marta']), (e: any) => e.message === say('memory.busquedaLocalNoArranca') && e.whole === true))
  assert.ok(said.some((l) => /could not start: no Metal device/.test(l)), said.join('\n'))
  assert.equal(fatal.local.status().state, 'ready', 'once can be a passing hiccup')
  // Three in a row: a failure of its own, said with its reason, and not started again with every question.
  await warnings(async () => {
    for (let i = 0; i < 2; i++) await assert.rejects(fatal.local.embed(['Marta']))
  })
  assert.deepEqual([fatal.local.status().state, fatal.local.status().error], ['failed', say('memory.busquedaLocalNoArranca')])
  assert.equal(fatal.local.choice().embedder, undefined)
  assert.equal(fatal.local.choice().failed, say('memory.busquedaLocalNoArranca'))
  await assert.rejects(fatal.local.embed(['Marta']), (e: any) => e.whole === true)
  assert.equal(fatal.local.workerPid(), undefined, 'no worker was started for it')
  // «Reintentar» (on again): it is tried anew.
  applySetting(fatal.app, 'localEmbeddings', true, fromMac)
  assert.equal(fatal.local.status().state, 'ready')
  assert.ok(fatal.local.choice().embedder)
  const never = faro(t, { on: true, installed: true, model: fakeModel('NEVER READY'), opts: { startMs: 300 } })
  await warnings(() => assert.rejects(never.local.embed(['Marta']), (e: any) => e.message === say('memory.busquedaLocalNoArranca')))
  // memory.ts: the whole batch failed the same way, so no memory is tried alone (each would start a worker).
  let calls = 0
  const db = new Db(folder('whole'))
  t.after(() => db.close())
  const m = new MemoryService(db, async () => ({ model: MAC_EMBED_MODEL, onDevice: true, embed: async () => (calls++, Promise.reject(Object.assign(new Error('x'), { whole: true }))) }))
  for (const who of ['Marta', 'Lucía', 'Leo']) m.remember({ content: `${who} vive en una calle inventada de una ciudad de prueba` })
  remembered(m)
  await warnings(() => m.embedPending())
  assert.equal(calls, 1)
})

test('let go when idle: its input closes, it ends, and the next request starts it again', async (t) => {
  const { local } = faro(t, { on: true, installed: true, opts: { idleMs: 200 } })
  await local.embed(['Leo'])
  const pid = local.workerPid()!
  assert.ok(alive(pid))
  await until(() => !alive(pid), 3000, 'the idle worker to end')
  assert.equal(local.workerPid(), undefined)
  await local.embed(['Leo'])
  assert.ok(alive(local.workerPid()))
})

test('no process is left: Faro closing ends the worker; turning it off lets it go; removing the model kills it', async (t) => {
  const a = faro(t, { on: true, installed: true })
  await a.local.embed(['Marta'])
  const pid = a.local.workerPid()!
  await a.app.stop()
  await until(() => !alive(pid), 3000, 'the worker to end with Faro')
  const b = faro(t, { on: true, installed: true })
  await b.local.embed(['Marta'])
  const second = b.local.workerPid()!
  applySetting(b.app, 'localEmbeddings', false, fromMac)
  await until(() => !alive(second), 3000, 'the worker to end when turned off')
  await assert.rejects(b.local.embed(['Marta']), (e: any) => e.message === say('memory.busquedaLocalApagada') && e.whole === true)
  applySetting(b.app, 'localEmbeddings', true, fromMac)
  await b.local.embed(['Marta'])
  const third = b.local.workerPid()!
  b.local.remove()
  await until(() => !alive(third), 3000, 'the worker to end with its model')
})

test('a model changed on disk is checked before it is used: it goes, and she is told to try again', async (t) => {
  const model = fakeModel()
  const { local, dataDir } = faro(t, { on: true, installed: true, model })
  const seen = statusEvents(t)
  await local.embed(['Lucía'])
  assert.ok(seen.some((s) => s.state === 'checking'), 'its check was heard')
  // Another file of the same size in its place.
  writeFileSync(join(dataDir, 'models', 'bge-m3', 'bge-m3-Q8_0.gguf'), Buffer.alloc(model.data.length, 9))
  await assert.rejects(local.embed(['Lucía']), (e: any) => e.message === say('memory.busquedaLocalCambiado') && e.whole === true)
  assert.equal(existsSync(join(dataDir, 'models', 'bge-m3')), false)
  assert.equal(local.status().state, 'failed')
  assert.equal(local.status().error, say('memory.busquedaLocalCambiado'))
})

// ── Who embeds ──

test('her main agent’s provider embeds when it can, even with the Mac’s model ready', async (t) => {
  const { app, local } = faro(t, { on: true, installed: true })
  const net = providersNet(t)
  await mainOn(app, 'venice')
  const e = (await app.memoryEmbedder())!
  assert.equal(e.model, 'venice/text-embedding-bge-m3')
  assert.notEqual(e.onDevice, true)
  await e.embed(['Marta'])
  assert.ok(net.asked.length > 0 && net.asked.every((u) => u.includes('venice')))
  assert.equal(local.workerPid(), undefined, 'the Mac’s model is not started')
  assert.equal(local.status().inUse, false)
})

test('her ChatGPT plan, Anthropic… (no embeddings): the Mac’s model when she turned it on and it is ready, else words', async (t) => {
  const net = providersNet(t)
  // On and ready: the Mac's model, on the Mac.
  const ready = faro(t, { on: true, installed: true })
  await mainOn(ready.app, 'anthropic')
  await ready.app.providers.configure('openai', { apiKey: 'clave-de-prueba-openai', enabled: true })
  const e = (await ready.app.memoryEmbedder())!
  assert.equal(e.model, MAC_EMBED_MODEL)
  assert.equal(e.onDevice, true)
  ready.app.memory.remember({ content: 'Leo quiere aprender a tocar la guitarra eléctrica.' })
  remembered(ready.app.memory)
  assert.equal(await ready.app.memory.embedPending(), 1)
  assert.equal(ready.app.db.get<{ m: string }>('SELECT embedding_model AS m FROM memories')!.m, MAC_EMBED_MODEL)
  assert.deepEqual(net.asked, [], 'and never another provider she has set up (OpenAI)')
  assert.equal(ready.local.status().inUse, true)
  // On, not ready yet (coming down): words meanwhile, and nothing to tell her.
  const coming = faro(t, { on: true, over: (init) => stalled(init, 'https://models.example/pinned/bge-m3-Q8_0.gguf') })
  await mainOn(coming.app, 'anthropic')
  coming.local.resume()
  assert.equal(await coming.app.memoryEmbedder(), undefined)
  assert.equal(health(coming.app.db).state('embeddings'), undefined)
  // Off: words, and the fact that her Mac can do it.
  const off = faro(t, { installed: true })
  await mainOn(off.app, 'anthropic')
  assert.equal(await off.app.memoryEmbedder(), undefined)
  assert.equal(health(off.app.db).state('embeddings'), 'degraded')
  assert.equal(off.local.workerPid(), undefined)
  assert.deepEqual(net.asked, [])
})

test('a paused provider is not replaced by another one; the Mac’s model, if she turned it on, searches meanwhile', async (t) => {
  const { app } = faro(t, { on: true, installed: true })
  const net = providersNet(t, { veniceOut: true })
  await mainOn(app, 'venice')
  await app.providers.configure('openai', { apiKey: 'clave-de-prueba-openai', enabled: true })
  const venice = (await app.memoryEmbedder())!
  await warnings(() => assert.rejects(venice.embed(['Marta']), (e: any) => e.status === 402))
  chooseAgain(app)
  const e = (await app.memoryEmbedder())!
  assert.equal(e.model, MAC_EMBED_MODEL)
  assert.ok(net.asked.every((u) => u.includes('venice')), 'OpenAI never takes Venice’s place')
  assert.equal(health(app.db).state('embeddings'), undefined, 'search by meaning works: no notice of a pause')
})

test('resolveEmbedder alone: never another provider; the Mac only when on and ready; nothing weighed without it', async (t) => {
  const { app, local } = faro(t, { on: true, installed: true })
  providersNet(t)
  await app.providers.configure('openai', { apiKey: 'clave-de-prueba-openai', enabled: true })
  await app.providers.configure('anthropic', { apiKey: 'clave-de-prueba-anthropic', enabled: true })
  assert.equal((await resolveEmbedder(app.providers, 'openai', local.choice()))!.model, 'openai/text-embedding-3-small')
  assert.equal((await resolveEmbedder(app.providers, 'anthropic', local.choice()))!.model, MAC_EMBED_MODEL)
  assert.equal(await resolveEmbedder(app.providers, 'anthropic'), undefined, 'without the Mac weighed, words')
  assert.equal(await resolveEmbedder(app.providers, 'anthropic', { supported: true, on: false, embedder: local.embedder() }), undefined, 'off: not used')
  assert.equal(await resolveEmbedder(app.providers, 'anthropic', { supported: true, on: true }), undefined, 'on and not ready: words')
  assert.equal(await resolveEmbedder(app.providers, undefined, { supported: true, on: false }), undefined)
})

test('her main agent on her own model server on this Mac, with bge-m3: it embeds there, on the Mac; elsewhere it does not count', async (t) => {
  // With bge-m3 among its models: that one, by its name there.
  const withIt = faro(t)
  const net = providersNet(t, { localModels: ['qwen3:8b', 'bge-m3:latest', 'bge-m3-reranker'] })
  await mainOn(withIt.app, 'local')
  const e = (await withIt.app.memoryEmbedder())!
  assert.equal(e.model, 'local/bge-m3:latest')
  assert.equal(e.onDevice, true)
  const [v] = await e.embed(['Marta'])
  assert.ok(v)
  assert.deepEqual(net.asked.filter((u) => u.endsWith('/embeddings')), ['http://127.0.0.1:11434/v1/embeddings'])
  assert.equal(withIt.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM model_spend WHERE provider = 'local'")!.n, 0, 'it costs her nothing')
  net.restore()
  // Without it: the Mac's own model, if she turned it on (here she did not: words, and the fact).
  providersNet(t, { localModels: ['qwen3:8b'] })
  const without = faro(t)
  await mainOn(without.app, 'local')
  assert.equal(await without.app.memoryEmbedder(), undefined)
  assert.equal(health(without.app.db).state('embeddings'), 'degraded')
  // Pointed at another machine: not this Mac, so not used for her memories.
  providersNet(t, { localModels: ['bge-m3:latest'] })
  const away = faro(t)
  await mainOn(away.app, 'local', { baseUrl: 'http://192.168.1.20:11434/v1' })
  assert.equal(await away.app.memoryEmbedder(), undefined)
})

// ── What it may see ──

test('the rules that keep text on the Mac let the Mac’s model see it all; a remote embedder gets nothing more than before', async (t) => {
  const { app } = faro(t)
  app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm' } as any)
  const main = app.agents.list().find((a) => a.role === 'main')!
  // The main agent thinks on the Mac: a remote embedder gets nothing; the Mac's own model, everything.
  assert.deepEqual(embedPolicy(app, 'venice/text-embedding-bge-m3'), { none: true, sensitive: false, onDeviceAgents: [main.id] })
  assert.deepEqual(embedPolicy(app, MAC_EMBED_MODEL, true), { none: false, sensitive: true, onDeviceAgents: [] })
  // A question from an incognito chat (remote: false) is searched by meaning only with an embedder on the Mac.
  const db = new Db(folder('incognito'))
  t.after(() => db.close())
  const sent: string[] = []
  const embedder = (onDevice: boolean): Embedder => ({ model: onDevice ? MAC_EMBED_MODEL : 'venice/x', ...(onDevice ? { onDevice } : {}), embed: async (texts) => (sent.push(...texts), texts.map(() => Float32Array.from([1, 0]))) })
  let current = embedder(false)
  const m = new MemoryService(db, async () => current)
  m.remoteFor = () => false
  await m.recall('¿Qué le pasa a Marta con los frutos secos?', 'main', { remote: false })
  await m.find('frutos secos de Marta', undefined, 5, undefined, { remote: false })
  assert.deepEqual(sent, [], 'a remote embedder never sees it')
  current = embedder(true)
  await m.recall('¿Qué le pasa a Marta con los frutos secos?', 'main', { remote: false })
  await m.find('frutos secos de Marta', undefined, 5, undefined, { remote: false })
  assert.equal(sent.length, 2, 'the Mac’s model does')
})

test('with the Mac’s model, sensitive memories and what agents on the Mac learned are embedded too; her bank data never', async (t) => {
  const db = new Db(folder('sensitive'))
  t.after(() => db.close())
  const sent: string[] = []
  const m = new MemoryService(db, async () => ({ model: MAC_EMBED_MODEL, onDevice: true, embed: async (texts) => (sent.push(...texts), texts.map(() => Float32Array.from([1, 0]))) }))
  m.embedPolicy = (_model, onDevice) => (onDevice ? { none: false, sensitive: true, onDeviceAgents: [] } : { none: false, sensitive: false, onDeviceAgents: ['agente-local'] })
  m.remember({ content: 'Lucía tiene asma y lleva siempre el inhalador.', kind: 'health' })
  m.remember({ content: 'Leo prefiere las tareas por la tarde.', learnedBy: 'agente-local' })
  m.remember({ content: 'Marta cobra el día 1 de cada mes.', bank: 2 })
  remembered(m)
  await m.embedPending()
  assert.ok(sent.some((x) => x.includes('asma')))
  assert.ok(sent.some((x) => x.includes('Leo prefiere')))
  assert.ok(!sent.some((x) => x.includes('cobra')), 'bank data stays out of every embedder')
})

test('when the model in use changes, her memories are embedded again (on the Mac, batch after batch), and a search never mixes models', async (t) => {
  const db = new Db(folder('change'))
  t.after(() => db.close())
  let model = 'venice/text-embedding-bge-m3'
  let onDevice = false
  const batches: number[] = []
  const vector = (x: string) => (/guitarra|instrumento/.test(x) ? Float32Array.from([1, 0]) : Float32Array.from([0, 1]))
  const m = new MemoryService(db, async () => ({ model, ...(onDevice ? { onDevice } : {}), embed: async (texts) => (batches.push(texts.length), texts.map(vector)) }))
  for (let i = 0; i < 70; i++) m.remember({ content: `Dato inventado ${i} de Lucía sobre su jardín de prueba número ${i}` })
  m.remember({ content: 'Leo quiere aprender a tocar la guitarra eléctrica.' })
  remembered(m)
  await m.embedPending()
  await m.embedPending()
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE embedding_model = 'venice/text-embedding-bge-m3'")!.n, 71)
  // Now the Mac's model: everything is embedded again, without waiting five minutes between batches.
  model = MAC_EMBED_MODEL
  onDevice = true
  batches.length = 0
  await m.embedPending()
  await until(() => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories WHERE embedding_model = ?', MAC_EMBED_MODEL)!.n === 71, 5000, 'all of them with the Mac’s model')
  assert.deepEqual(batches, [64, 7])
  // A search with the Mac's model compares only the Mac's vectors.
  const found = await m.find('instrumento musical', undefined, 3)
  assert.match(found[0]!.content, /guitarra/)
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE embedding_model = 'venice/text-embedding-bge-m3'")!.n, 0)
})

// ── What she is told ──

test('the health board: once, calmly, that her Mac can search by meaning with a free model of 635 MB, and where', async (t) => {
  setLanguage('es')
  // The real model's size, and a download that never ends (nothing is fetched for real).
  const { app } = faro(t, { model: { data: Buffer.alloc(0), file: BGE_M3 }, over: (init) => stalled(init, BGE_M3.url) })
  providersNet(t)
  await mainOn(app, 'anthropic')
  await refreshHealth(app)
  const board = health(app.db)
  const es = board.failing('es').find((p) => p.id === 'embeddings')!
  assert.equal(es.state, 'degraded', 'a standing fact, never an alarm')
  assert.equal(es.optionalSetup, true)
  assert.equal(es.label, 'Memoria (búsqueda por significado)')
  assert.equal(es.detail, 'Ninguno de tus modelos busca por significado: Faro busca en tu memoria por palabras.')
  assert.equal(es.fix, 'Tu Mac puede, gratis y sin sacar nada de ella (un modelo de 635 MB): se activa en Ajustes › Modelo de IA.')
  const en = board.failing('en').find((p) => p.id === 'embeddings')!
  assert.equal(en.detail, 'None of your models searches by meaning: Faro searches your memory by words.')
  assert.equal(en.fix, 'Your Mac can, for free and keeping everything on it (a model of 635 MB): it is turned on in Settings › AI model.')
  // Said again, it is the same notice; put aside, it stays aside, even when she changes another provider's key.
  const since = es.since
  await refreshHealth(app)
  await refreshHealth(app)
  assert.equal(board.failing('es').filter((p) => p.id === 'embeddings')[0]!.since, since)
  assert.equal(board.putAside('embeddings'), true)
  await app.providers.configure('deepseek', { apiKey: 'clave-de-prueba-deepseek', enabled: true })
  chooseAgain(app)
  await refreshHealth(app)
  assert.equal(board.parts().find((p) => p.id === 'embeddings')?.aside, true)
  // She turns it on: the notice goes while it comes down.
  applySetting(app, 'localEmbeddings', true, fromMac)
  await refreshHealth(app)
  assert.equal(board.state('embeddings'), undefined)
})

test('nothing to tell: no model of hers works yet, or this Mac cannot run it; a paused provider’s fix names the Mac when it can', async (t) => {
  setLanguage('es')
  // No main agent, or a provider she has not connected.
  const none = faro(t)
  await refreshHealth(none.app)
  assert.equal(health(none.app.db).state('embeddings'), undefined)
  none.app.agents.create({ template: 'main', role: 'main', provider: 'anthropic', model: 'm' } as any)
  chooseAgain(none.app)
  await refreshHealth(none.app)
  assert.equal(health(none.app.db).state('embeddings'), undefined, 'her model is not connected: the board says that already')
  // A Mac that cannot run it.
  const old = faro(t, { opts: { supported: false } })
  const net = providersNet(t)
  await mainOn(old.app, 'anthropic')
  await refreshHealth(old.app)
  assert.equal(health(old.app.db).state('embeddings'), undefined)
  assert.throws(() => applySetting(old.app, 'localEmbeddings', true, fromMac), (e: any) => e instanceof SettingRefused && e.reason === 'invalid')
  assert.equal(old.local.status().state, 'unsupported')
  net.restore()
  // Venice out of credit, and the Mac could: the pause's fix says so.
  const paused = faro(t)
  providersNet(t, { veniceOut: true })
  await mainOn(paused.app, 'venice')
  await warnings(() => assert.rejects((async () => (await paused.app.memoryEmbedder())!.embed(['Leo']))()))
  chooseAgain(paused.app)
  await refreshHealth(paused.app)
  const part = health(paused.app.db).failing('es').find((p) => p.id === 'embeddings')!
  assert.match(part.detail, /en pausa: Venice/)
  assert.match(part.fix, /o activa ahí la búsqueda por significado en tu Mac/)
})

// ── The setting ──

test('the setting: declared in the registry, off by default, the chat’s to change with her yes, with its size said and how it stands', async (t) => {
  setLanguage('es')
  const e = settingEntry('localEmbeddings')!
  assert.deepEqual([e.keys, e.type, e.default, e.who], [['memory.localEmbeddings'], 'boolean', false, 'chat'])
  assert.match(e.description, /en la Mac si tu modelo no puede \(gratis, 635 MB, nada sale\)/)
  assert.doesNotMatch(e.description, /\b(dile|pregúntale|debes|siempre que)\b/i, 'facts for the model, not rules')
  const { app, local } = faro(t)
  const view = () => describeSettings(app).find((s) => s.name === 'localEmbeddings')!
  assert.equal(view().value, false)
  assert.equal(view().now, '', 'off with nothing on the Mac: the value says it all')
  // The agent, in a chat where she asked for it (faro_configure goes through the same applySetting).
  const origin = { by: 'agent' as const, agentId: 'a', conversationId: 'c', messageId: 'm' }
  assert.equal(applySetting(app, 'localEmbeddings', true, origin).changed, true)
  assert.match(view().now!, /descargándose/)
  await until(() => local.status().state === 'ready')
  assert.match(view().now!, /lista/)
  assert.deepEqual(settingsHistory(app, { name: 'localEmbeddings' })[0]!.origin, { by: 'agent', agentId: 'a', conversationId: 'c', messageId: 'm' })
  assert.equal(applySetting(app, 'localEmbeddings', false, origin).changed, true)
  assert.match(view().now!, /apagada; el modelo sigue en la Mac/)
})

// ── The routes ──

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lucia@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })
const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

test('the routes: her apps read how it stands and remove it (which turns it off); nobody else does', async (t) => {
  const s = faro(t, { on: true, installed: true })
  const auth = new Auth(s.app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY })
  const handle = createApi(s.app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  t.after(() => (server.closeAllConnections(), server.close()))
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers }, body: o.body !== undefined ? JSON.stringify(o.body) : undefined })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  for (const method of ['GET', 'DELETE']) assert.equal((await call(method, '/api/embeddings/local')).status, 401)
  assert.equal(existsSync(join(s.dataDir, 'models', 'bge-m3')), true, 'still there')
  const start = await call('POST', '/api/pair/start', { token: ADMIN, body: { mode: 'tailscale' } })
  const paired = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lucía', platform: 'ios' } })
  assert.equal(paired.status, 200)
  const phone = (method: string, path: string, body?: unknown) => call(method, path, { token: paired.json.token as string, headers: viaTsnet(), body })
  assert.deepEqual((await phone('GET', '/api/embeddings/local')).json, { supported: true, on: true, installed: true, state: 'ready', bytes: s.model.file.bytes, inUse: false })
  // On and off from her phone, through the settings like everything else.
  assert.equal((await phone('PATCH', '/api/settings', { localEmbeddings: false })).json.localEmbeddings, false)
  assert.equal((await phone('PATCH', '/api/settings', { localEmbeddings: true })).json.localEmbeddings, true)
  const removed = await phone('DELETE', '/api/embeddings/local')
  assert.equal(removed.status, 200)
  assert.deepEqual([removed.json.on, removed.json.installed, removed.json.state], [false, false, 'off'])
  assert.equal(existsSync(join(s.dataDir, 'models', 'bge-m3')), false)
  assert.ok(s.app.activity.list().some((a) => a.title === say('memory.busquedaLocalQuitada')))
  assert.deepEqual(s.net.calls, [], 'nothing was downloaded by any of it')
})

// ── The worker and its runtime ──

test('the worker asks for node-llama-cpp and nothing that reaches the network; the server and the lockfile carry it', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const worker = read('src/services/embed-worker.mjs')
  assert.deepEqual([...worker.matchAll(/(?:import\(|from )\s*'([^']+)'/g)].map((m) => m[1]).sort(), ['node-llama-cpp', 'node:readline'])
  assert.doesNotMatch(worker, /\bfetch\(|https?:\/\/|node:(net|http|https|dgram|tls|child_process)|process\.env/)
  // Only the prebuilt binaries: never a build from source nor a download.
  assert.match(worker, /build: 'never',\s+usePrebuiltBinaries: true,\s+skipDownload: true,\s+progressLogs: false/)
  // bge-m3's own special tokens around each text (node-llama-cpp leaves <s> out for its vocabulary), pooled by the model, unit length.
  assert.match(worker, /shouldPrependBosToken && bos != null \? \[bos\]/)
  assert.match(worker, /x \/ norm/)
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.dependencies['node-llama-cpp'], '3.22.3')
  assert.match(pkg.scripts.build, /&& cp src\/services\/embed-worker\.mjs dist\/ &&/)
  // Its install script (which would download or build llama.cpp) never runs.
  assert.equal(JSON.parse(read('../package.json')).allowScripts['node-llama-cpp'], false)
  const lock = JSON.parse(read('../package-lock.json'))
  assert.equal(lock.packages['node_modules/node-llama-cpp'].version, '3.22.3')
  assert.equal(lock.packages['node_modules/@node-llama-cpp/mac-arm64-metal'].version, '3.22.3')
})

// ── Review hardening (cold start, races, transient read errors, repeated ask failures, faro_configure retry) ──

test('cold start & warm: a cold Mac worker gets starting headroom in recall(), and warm() prestarts or keeps it', async (t) => {
  const { local } = faro(t, { on: true, installed: true })
  const db = new Db(folder('cold'))
  t.after(() => db.close())
  const emb = local.embedder()
  assert.equal(emb.starting?.(), 0, 'cold before first start: starting() is 0 so queryVector grants startup headroom')
  // Wrap embed so the first cold call takes 1.35 s (> 1.2 s query ceiling, within 1.2 + 3.0 s startup budget).
  let first = true
  const slowCold: Embedder = {
    model: emb.model,
    onDevice: true,
    starting: () => emb.starting?.(),
    warm: () => emb.warm?.(),
    async embed(texts, opts) {
      if (first) {
        first = false
        await new Promise((r) => setTimeout(r, 1350))
      }
      return emb.embed(texts, opts)
    },
  }
  const m = new MemoryService(db, async () => slowCold)
  m.remember({ content: 'Lucía guarda las llaves de repuesto debajo de la maceta azul.' })
  remembered(m)
  await m.embedPending()
  // Stop the worker so it is cold again, reset `first` so the recall query itself experiences the 1.35 s cold boot.
  ;(local as any).process?.close()
  await until(() => local.workerPid() === undefined)
  first = true
  assert.equal(emb.starting?.(), 0)
  const recalled = await m.recall('¿Dónde están las llaves extra de Lucía?', 'main')
  assert.equal(recalled.length, 1, 'cold recall waited for the worker start instead of dropping to words at 1.2 s')
  assert.equal(emb.starting?.(), undefined, 'once ready and answering, starting() is undefined')
  // warm() on a cold local embedder starts the worker in the background without blocking.
  ;(local as any).process?.close()
  await until(() => local.workerPid() === undefined)
  await m.warm()
  await until(() => alive(local.workerPid()), 3000, 'warm() boots the worker in the background')
})

test('races: embed() right after close() starts a fresh worker; rapid off→on while aborting starts the second download cleanly', async (t) => {
  const { local } = faro(t, { on: true, installed: true })
  await local.embed(['Marta'])
  const firstPid = local.workerPid()!
  ;(local as any).process.close()
  assert.equal(local.workerPid(), undefined, 'a closing worker is no longer offered as alive')
  const [v] = await local.embed(['Lucía'])
  assert.ok(v)
  assert.notEqual(local.workerPid(), firstPid, 'embed() immediately started a fresh worker instead of writing to closed stdin')

  // Rapid toggle off -> on while the first download takes 80 ms to finish aborting.
  const model = fakeModel()
  let call = 0
  const dl = faro(t, {
    model,
    over: (init) => {
      const n = ++call
      if (n === 1) {
        return answer(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(256))
              init.signal!.addEventListener('abort', () => setTimeout(() => c.error(init.signal!.reason), 80), { once: true })
            },
          }),
          model.file.url,
        )
      }
      return answer(new Uint8Array(model.data), model.file.url)
    },
  })
  applySetting(dl.app, 'localEmbeddings', true, fromMac)
  await until(() => (dl.local.status().installing?.received ?? 0) > 0)
  applySetting(dl.app, 'localEmbeddings', false, fromMac)
  // Turn right back on BEFORE the 80 ms delayed abort settles.
  applySetting(dl.app, 'localEmbeddings', true, fromMac)
  await until(() => dl.local.status().state === 'ready', 5000, 'second download completes cleanly after delayed abort of first')
  assert.equal(call, 2)
  assert.equal(dl.local.ready(), true)
})

test('a worker that gets ready yet fails three requests in a row enters failed state (whole), and a transient read error never deletes the model', async (t) => {
  const { app, local, dataDir, model } = faro(t, { on: true, installed: true })
  await warnings(async () => {
    await assert.rejects(local.embed(['boom']), (e: any) => !e.whole)
    await assert.rejects(local.embed(['boom']), (e: any) => !e.whole)
    await assert.rejects(local.embed(['boom']), (e: any) => e.whole === true)
  })
  assert.equal(local.status().state, 'failed')
  assert.equal(local.status().error, say('memory.busquedaLocalFallo'))

  // faro_configure('localEmbeddings', true) while failed retries and reports the retry instead of «no cambió nada».
  const { selfTools } = await import('../src/tools/self.ts')
  const configure = selfTools.find((x) => x.name === 'faro_configure')!
  const main = app.agents.create({ template: 'main', role: 'main', provider: 'anthropic', model: 'm' } as any)
  const conv = app.conversations.create(main.id)
  const msg = app.conversations.add(conv.id, { role: 'user', content: 'Reintenta la búsqueda local', source: 'mac' })
  const res = await configure.run(
    { name: 'localEmbeddings', value: 'true' },
    { app, agent: main, conversationId: conv.id, runId: 'run_1', depth: 0, tainted: false, humanMessageId: msg.id, signal: new AbortController().signal } as any,
  )
  assert.match(res.content, /Hecho: se volvió a intentar «localEmbeddings»/)
  assert.equal(local.status().state, 'ready')

  // Transient permission error reading the model file must NOT delete the model or mark it changed on disk.
  const filePath = join(dataDir, 'models', 'bge-m3', 'bge-m3-Q8_0.gguf')
  ;(local as any).checked = undefined
  const { chmodSync } = await import('node:fs')
  chmodSync(filePath, 0o000)
  try {
    await assert.rejects(local.embed(['Marta']), (e: any) => e.message === say('memory.busquedaLocalFallo'))
    assert.equal(existsSync(filePath), true, 'transient read failure never deletes the downloaded model')
    assert.notEqual(local.status().error, say('memory.busquedaLocalCambiado'))
  } finally {
    chmodSync(filePath, 0o600)
  }
  assert.equal(readFileSync(filePath).equals(model.data), true)
  const [ok] = await local.embed(['Marta'])
  assert.ok(ok)
})
