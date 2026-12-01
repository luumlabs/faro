import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolveObjectURL } from 'node:buffer'
import { registerHooks } from 'node:module'

/*
 * «Exportar todo» of a history of several hundred MB (audit B065). The server streams the file; the window (Mac) and
 * the web view (iPhone, iPad) used to read the whole body as a string, parse it and write it again with indentation,
 * which holds it several times over and stops at the longest string the engine can build. Now the bytes the server
 * streamed go to the file as they are: `signedBlob` (api/client.ts) hands back a Blob and nothing parses it.
 *
 * There is no Electron IPC or Capacitor plugin in this path: the Mac window and the phone's web view both fetch from
 * the server themselves (desktop: its address and token; iPhone: the tunnel and a Face ID proof), so the one place
 * that read the body is `signed`. The real client and the real act run here; only the platform, the store, React and
 * the translations are fakes, and the network is a fetch that streams a synthetic export.
 */

const fake = {
  signed: [] as { message: string; reason: string }[],
  requests: [] as { method: string; url: string; headers: Record<string, string> }[],
  client: undefined as unknown,
  /** What `/api/export` answers, set by each test. */
  exported: (_init?: RequestInit) => new Response('{}'),
}
;(globalThis as any).__exp = fake

const FAKES: Record<string, (host: string) => string> = {
  react: () => `export const useCallback = (f) => f
export const useEffect = () => {}
export const useRef = (current) => ({ current })
export const useState = (v) => [v, () => {}]`,
  platform: (host) => `const f = globalThis.__exp
export const resetTailnetPort = () => {}
export const platform = '${host}'
export const FaroSecure = { sign: async (o) => { f.signed.push(o); return { signature: 'firma' } } }
export const biometricError = (e) => e
export const endpointUrl = (e, p) => e.baseUrl + p
export const openExternal = () => {}
export const autonomySigningMessage = () => ''
export const ruleDeleteSigningMessage = () => ''`,
  drafts: () => `export const clearAllDrafts = () => {}`,
  store: () => `export const api = () => globalThis.__exp.client
export const getState = () => ({})
export const setState = () => {}
export const useStore = () => ({})`,
  i18n: () => `export const t = (k) => k
export const lang = 'es'`,
}
registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? ''
    const host = /\/ui\/src\/(?:ajustes\/acts|api\/client)\.ts\?host=(\w+)$/.exec(parent)?.[1]
    if (!host) return next(specifier, context)
    const name = specifier === 'react' ? 'react' : /(?:^|\/)(platform|drafts|store)(?:\.ts)?$/.exec(specifier)?.[1] ?? (/i18n\/index\.ts$/.test(specifier) ? 'i18n' : undefined)
    if (name) return { url: `faro-fake:${name}:${host}`, shortCircuit: true }
    // client.ts names its neighbours without the extension (Vite adds it).
    if (specifier.startsWith('.') && !/\.\w+$/.test(specifier)) return next(`${specifier}.ts`, { ...context, parentURL: parent.split('?')[0] })
    return next(specifier, { ...context, parentURL: parent.split('?')[0] })
  },
  load(url, context, next) {
    const m = /^faro-fake:(\w+):(\w+)$/.exec(url)
    return m ? { format: 'module', source: FAKES[m[1]!]!(m[2]!), shortCircuit: true } : next(url, context)
  },
})

const realFetch = globalThis.fetch
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input)
  fake.requests.push({ method: init?.method ?? 'GET', url, headers: { ...((init?.headers as Record<string, string>) ?? {}) } })
  if (url.endsWith('/api/rules/nonce')) return Response.json({ nonce: 'n-1' })
  if (url.endsWith('/api/export')) return fake.exported(init)
  return Response.json({ error: 'no' }, { status: 404 })
}) as typeof fetch

/** What parses or writes JSON text during `run`: the length of each string (a small one is a nonce, not the export). */
async function watched<T>(run: () => Promise<T>): Promise<{ result: T; parsed: number[]; written: number[] }> {
  const parsed: number[] = []
  const written: number[] = []
  const { parse, stringify } = JSON
  JSON.parse = ((text: string, reviver?: any) => (parsed.push(String(text).length), parse(text, reviver))) as typeof JSON.parse
  JSON.stringify = ((value: unknown, ...rest: any[]) => {
    const out = (stringify as any)(value, ...rest)
    if (typeof out === 'string') written.push(out.length)
    return out
  }) as typeof JSON.stringify
  try {
    return { result: await run(), parsed, written }
  } finally {
    JSON.parse = parse
    JSON.stringify = stringify
  }
}

/** A body that is a stream of bytes (never one string); returns the bytes' sha-256 and size as it goes by. */
function synthetic(megabytes: number) {
  const hash = createHash('sha256')
  const enc = new TextEncoder()
  // One message of ~64 KB, multi-byte letters included: a chunk cut inside a letter must come out whole.
  const message = enc.encode(`{"role":"tool","content":"${'ñé€'.repeat(10_000)}","createdAt":"2026-11-14"},`)
  const head = enc.encode('{"app":"Faro","format":1,"conversations":[{"id":"c1","messages":[')
  const tail = enc.encode('{"role":"user","content":"fin"}]}]}')
  const count = Math.ceil((megabytes * 1024 * 1024) / message.length)
  let step = -1
  let size = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      step++
      const piece = step === 0 ? head : step <= count ? message : tail
      hash.update(piece)
      size += piece.length
      // Cut every piece in two, in the middle of a letter, so chunk edges do not line up with characters.
      const cut = Math.floor(piece.length / 2) | 1
      controller.enqueue(piece.subarray(0, cut))
      controller.enqueue(piece.subarray(cut))
      if (piece === tail) controller.close()
    },
  })
  return { body, hash, size: () => size }
}

async function sha256(blob: Blob): Promise<{ hash: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  for await (const piece of blob.stream() as unknown as AsyncIterable<Uint8Array>) {
    hash.update(piece)
    size += piece.length
  }
  return { hash: hash.digest('hex'), size }
}

/** The document the act clicks to download, and the Blob it points at. */
function fakeDocument() {
  const taken: { download: string; blob: Blob | undefined }[] = []
  const anchor: any = { click() { taken.push({ download: anchor.download, blob: resolveObjectURL(anchor.href) as unknown as Blob | undefined }) }, remove() {} }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => anchor, body: { appendChild() {} } } })
  return taken
}
const setNavigator = (value: unknown) => Object.defineProperty(globalThis, 'navigator', { configurable: true, value })

// Each host is its own copy of the modules (the query), with its own fake platform.
const load = <T,>(path: string): Promise<T> => import(path)
type Client = typeof import('../src/api/client.ts')
type Acts = typeof import('../src/ajustes/acts.ts')
const { FaroClient } = await load<Client>('../src/api/client.ts?host=desktop')
const { FaroClient: PhoneClient } = await load<Client>('../src/api/client.ts?host=mobile')
const desktop = await load<Acts>('../src/ajustes/acts.ts?host=desktop')
const phone = await load<Acts>('../src/ajustes/acts.ts?host=mobile')

const small = '{"app":"Faro","conversations":[{"messages":[{"content":"ñé€ \\"cita\\" \\n  con   espacios"}]}]}'

test('signedBlob hands back the bytes the server sent, untouched: the body is never read as a string or parsed', async () => {
  const client = new FaroClient({ baseUrl: 'http://mac', token: 'tok' })
  const exact = new TextEncoder().encode(`${small}\n`)
  fake.exported = () => new Response(exact, { headers: { 'content-type': 'application/json; charset=utf-8' } })
  // Reading it as text would be the old path: it must not happen to a good answer.
  const real = Response.prototype.text
  let texts = 0
  Response.prototype.text = function (this: Response) { texts++; return real.call(this) }
  try {
    const { result, parsed } = await watched(() => client.signedBlob('GET', '/api/export', undefined, 'motivo'))
    assert.ok(result instanceof Blob)
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), exact)
    assert.equal(texts, 0)
    assert.deepEqual(parsed, [])
  } finally {
    Response.prototype.text = real
  }
  // The Mac asks plainly (the server decides), with its token.
  assert.equal(fake.requests.at(-1)!.headers.authorization, 'Bearer tok')
  assert.ok(!('x-faro-proof-nonce' in fake.requests.at(-1)!.headers))
})

test('on the iPhone the bytes come with her proof: Face ID over the export, and the body is still not parsed', async () => {
  fake.signed.length = 0
  fake.requests.length = 0
  const client = new PhoneClient({ baseUrl: 'http://127.0.0.1:9', token: 'tok' })
  const exact = new TextEncoder().encode(small)
  fake.exported = () => new Response(exact)
  const { result, parsed } = await watched(() => client.signedBlob('GET', '/api/export', undefined, 'Exportar'))
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), exact)
  assert.equal(fake.signed.length, 1)
  assert.match(fake.signed[0]!.message, /^faro:GET \/api\/export:v1\nn-1\n/)
  assert.equal(fake.signed[0]!.reason, 'Exportar')
  const sent = fake.requests.at(-1)!
  assert.equal(sent.headers['x-faro-proof-nonce'], 'n-1')
  assert.equal(sent.headers['x-faro-proof-signature'], 'firma')
  // Only the one-use number (a few bytes) was parsed on the way.
  assert.ok(parsed.every((n) => n < 100), `parsed ${parsed}`)
})

test('a refusal is still read as JSON, so her sentence reaches her; a stream cut half way is an error, never a short file', async () => {
  const client = new FaroClient({ baseUrl: 'http://mac', token: 'tok' })
  fake.exported = () => Response.json({ error: 'Falta la prueba de Face ID.', code: 'proof' }, { status: 403 })
  await assert.rejects(client.signedBlob('GET', '/api/export', undefined, 'x'), (e: any) => e.status === 403 && e.message === 'Falta la prueba de Face ID.' && e.code === 'proof')
  fake.exported = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"app":"Faro","conversations":['))
          c.error(new TypeError('terminated'))
        },
      }),
    )
  await assert.rejects(client.signedBlob('GET', '/api/export', undefined, 'x'), /terminated/)
})

/** A body Faro streams by hand: `send` hands over a chunk, `end` finishes it, and an abort of the request errors it, as fetch does. */
function manual(init: RequestInit | undefined) {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) })
  init?.signal?.addEventListener('abort', () => stream.error(new DOMException('The operation was aborted', 'AbortError')))
  return { body, send: (n: number) => stream.enqueue(new Uint8Array(n).fill(7)), end: () => stream.close() }
}
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r))
}

test('a transfer that is slow but keeps moving outlasts the total limit; one that stalls is cut after the idle limit', async () => {
  const { EXPORT_MS } = await load<Client>('../src/api/client.ts?host=desktop')
  const client = new FaroClient({ baseUrl: 'http://mac', token: 'tok' })
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // Slow and steady: a chunk every 4 minutes (inside the idle limit) for 5 chunks, 20 minutes in all, four times the total.
    let src!: ReturnType<typeof manual>
    fake.exported = (init) => ((src = manual(init)), new Response(src.body, { headers: { 'content-type': 'application/json' } }))
    const slow = client.signedBlob('GET', '/api/export', undefined, 'x')
    await settle()
    for (let i = 0; i < 5; i++) {
      src.send(1000)
      await settle()
      mock.timers.tick(EXPORT_MS - 60_000)
      await settle()
    }
    src.end()
    const file = await slow
    assert.equal(file.size, 5000)
    assert.equal(file.type, 'application/json')

    // Stalled: one chunk, then nothing for longer than the idle limit.
    fake.exported = (init) => ((src = manual(init)), new Response(src.body))
    const stalled = client.signedBlob('GET', '/api/export', undefined, 'x')
    const outcome = stalled.then(() => 'file', (e: any) => e?.name)
    await settle()
    src.send(1000)
    await settle()
    mock.timers.tick(EXPORT_MS - 1)
    await settle()
    src.send(10)
    await settle()
    mock.timers.tick(EXPORT_MS + 1)
    assert.equal(await outcome, 'AbortError')
  } finally {
    mock.timers.reset()
  }
})

test('Mac: exporting saves the streamed bytes as the file, exactly, and no JSON is parsed or written for it', async () => {
  const taken = fakeDocument()
  fake.client = new FaroClient({ baseUrl: 'http://mac', token: 'tok' })
  const exact = new TextEncoder().encode(small)
  fake.exported = () => new Response(exact, { headers: { 'content-type': 'application/json; charset=utf-8' } })
  const { result, parsed, written } = await watched(() => desktop.exportEverything())
  assert.equal(result, undefined)
  assert.equal(taken.length, 1)
  assert.match(taken[0]!.download, /^faro-\d{4}-\d{2}-\d{2}\.json$/)
  assert.equal(taken[0]!.blob!.type, 'application/json')
  assert.deepEqual(new Uint8Array(await taken[0]!.blob!.arrayBuffer()), exact)
  assert.deepEqual(parsed, [])
  assert.deepEqual(written, [])
})

test('iPhone: the file for the share sheet holds the streamed bytes, exactly, and nothing is parsed or written', async () => {
  const shared: File[] = []
  setNavigator({ canShare: (d: { files: File[] }) => (shared.push(...d.files), true) })
  fake.client = new PhoneClient({ baseUrl: 'http://127.0.0.1:9', token: 'tok' })
  const exact = new TextEncoder().encode(small)
  fake.exported = () => new Response(exact, { headers: { 'content-type': 'application/json; charset=utf-8' } })
  const { result, parsed, written } = await watched(() => phone.exportEverything())
  assert.ok(result?.file instanceof File)
  assert.equal(result!.file.type, 'application/json')
  assert.match(result!.file.name, /^faro-\d{4}-\d{2}-\d{2}\.json$/)
  assert.deepEqual(new Uint8Array(await result!.file.arrayBuffer()), exact)
  // Only the proof's own small strings (the nonce answer, the request's empty body) go through JSON.
  assert.ok(parsed.every((n) => n < 100) && written.every((n) => n < 100), `parsed ${parsed}, written ${written}`)
})

test('a large export (128 MB, streamed) reaches the file whole, and the page never holds it as text or objects', async () => {
  const taken = fakeDocument()
  fake.client = new FaroClient({ baseUrl: 'http://mac', token: 'tok' })
  const source = synthetic(128)
  fake.exported = () => new Response(source.body, { headers: { 'content-type': 'application/json; charset=utf-8' } })
  globalThis.gc?.()
  const before = process.memoryUsage().heapUsed
  const { parsed, written } = await watched(() => desktop.exportEverything())
  const heap = process.memoryUsage().heapUsed - before
  const got = await sha256(taken[0]!.blob!)
  assert.equal(got.size, source.size())
  assert.equal(got.hash, source.hash.digest('hex'))
  assert.ok(got.size > 128 * 1024 * 1024)
  // Parsing and re-writing it would put a string of that size (and its objects) on the heap; the bytes live outside it.
  assert.deepEqual(parsed, [])
  assert.deepEqual(written, [])
  assert.ok(heap < 24 * 1024 * 1024, `the heap grew ${(heap / 1048576).toFixed(1)} MB`)
})

test.after(() => {
  globalThis.fetch = realFetch
})
