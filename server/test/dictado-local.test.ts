import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Dictation on the Mac with SenseVoice (services/local-stt.ts), which she installs from Ajustes › Cómo trabajo and
 * her iPhone uses too. Pinned here, without the network and without the model (small files stand in for it, a fetch
 * that never leaves the process for Hugging Face, and a script for the worker):
 *
 *  - only the three pinned files are fetched, over https, and each takes its name only with its exact size and
 *    SHA-256; whatever does not match is deleted and said; one install at a time, and it can be cancelled;
 *  - Faro never picks it by itself («auto» stays what it was), `dictationEngine = sensevoice` is valid only once it
 *    is installed, and the agent's refusal says where she installs it; it costs the model nothing per turn;
 *  - a take is transcribed by a process of its own, boxed and without network, stopped at its time limit, and the
 *    audio is on disk only meanwhile; it counts as «on the Mac» for an incognito chat or an agent on a local model;
 *  - the four routes answer her apps and nobody else.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { bus } = await import('../src/bus.ts')
const { systemPrompt } = await import('../src/agents/prompt.ts')
const { say, setLanguage } = await import('../src/i18n/index.ts')
const { LocalStt, LOCAL_MODELS, PARAKEET_FILES, SENSEVOICE_FILES, isLocalModel, localStt } = await import('../src/services/local-stt.ts')
const { Media, spoken } = await import('../src/services/media.ts')
const { SettingRefused, applySetting, patchSettings, settingsHistory } = await import('../src/settings/registry.ts')
const { specs, toolsFor } = await import('../src/tools/registry.ts')
const { sandboxAvailable } = await import('../src/tools/seatbelt.ts')
const { faroConfigure, faroStatus } = await import('../src/tools/self.ts')

import type { App as AppType } from '../src/app.ts'
import type { FaroEvent } from '../src/bus.ts'
import type { LocalSttOptions, LocalSttStatus, ModelFile } from '../src/services/local-stt.ts'
import type { ToolContext } from '../src/tools/types.ts'

const dirs: string[] = []
const closing: (() => unknown)[] = []
after(async () => {
  for (const close of closing) await Promise.resolve(close()).catch(() => undefined)
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
  setLanguage('auto')
})

const folder = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `faro-dictado-${name}-`))
  dirs.push(dir)
  return dir
}
const until = async (what: () => unknown, ms = 5000) => {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) throw new Error('waited too long')
    await new Promise((r) => setTimeout(r, 10))
  }
}
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

// ── Stand-ins: three small files for the model, and where they are «published» ──

const CONTENT: Record<string, Buffer> = {
  'tokens.txt': Buffer.from('<unk> 0\nhello 1\n'),
  'silero_vad.onnx': Buffer.alloc(3000, 2),
  'model.int8.onnx': Buffer.alloc(200_000, 7),
}
const FILES: ModelFile[] = Object.entries(CONTENT).map(([name, data]) => ({ name, url: `https://models.test/pinned/${name}`, bytes: data.length, sha256: sha256(data) }))
const TOTAL = FILES.reduce((n, f) => n + f.bytes, 0)

test('local dictation needs both native libraries, not only its JavaScript wrapper (C058)', (t) => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return t.skip('Apple silicon only')
  const data = folder('native-libraries')
  const worker = join(data, 'worker.cjs')
  writeFileSync(worker, '')
  const wrapper = join(data, 'node_modules/sherpa-onnx-node')
  mkdirSync(wrapper, { recursive: true })
  writeFileSync(join(wrapper, 'package.json'), JSON.stringify({ main: 'index.js' }))
  writeFileSync(join(wrapper, 'index.js'), '')
  const supported = () => new LocalStt(data, { worker }).status().supported
  assert.equal(supported(), false)
  const native = join(data, 'node_modules/sherpa-onnx-darwin-arm64')
  mkdirSync(native, { recursive: true })
  writeFileSync(join(native, 'sherpa-onnx.node'), '')
  assert.equal(supported(), false)
  writeFileSync(join(native, 'libonnxruntime.dylib'), '')
  assert.equal(supported(), true)
})

/** A Response as fetch gives it after following redirects: with the address it ended at. */
function answer(body: BodyInit | null, url: string, status = 200): Response {
  const res = new Response(body, { status })
  Object.defineProperty(res, 'url', { value: url })
  return res
}

/** What stands in for the network: each address answers with its bytes, or with what a test puts in its place. */
function network(over: Record<string, (init: RequestInit) => Response> = {}) {
  const calls: string[] = []
  const fetcher = (async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    calls.push(url)
    const name = url.split('/').pop()!
    if (over[name]) return over[name]!(init)
    if (!CONTENT[name] || !url.startsWith('https://models.test/pinned/')) throw new Error(`nothing is published at ${url}`)
    return answer(new Uint8Array(CONTENT[name]!), url)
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

const events = () => {
  const seen: LocalSttStatus[] = []
  const off = bus.subscribe((e: FaroEvent) => void (e.type === 'voice.local' && seen.push(e.status as LocalSttStatus)))
  closing.push(off)
  return seen
}

/** The model «installed» without downloading anything: the three files in place. */
function place(dataDir: string) {
  const dir = join(dataDir, 'models', 'sensevoice')
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries(CONTENT)) writeFileSync(join(dir, name), data)
  return dir
}

// ── The manifest ──

test('the manifest: the model, its vocabulary and the detector, each by its pinned revision, size and SHA-256', () => {
  assert.deepEqual(SENSEVOICE_FILES, [
    {
      name: 'tokens.txt',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt',
      bytes: 315894,
      sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    },
    {
      name: 'silero_vad.onnx',
      url: 'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx',
      bytes: 1807522,
      sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
    },
    {
      name: 'model.int8.onnx',
      url: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx',
      bytes: 239233841,
      sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    },
  ])
  // A revision is a commit, never a branch that could move under the hash.
  for (const f of SENSEVOICE_FILES) assert.match(f.url, /^https:\/\/huggingface\.co\/csukuangfj\/[\w.-]+\/resolve\/[0-9a-f]{40}\/[\w.]+$/)
})

// ── Installing ──

test('install: answers at once, fetches only the three files, and each takes its name with its exact bytes', async () => {
  const dataDir = folder('install')
  const net = network()
  const seen = events()
  const stt = new LocalStt(dataDir, { files: FILES, fetch: net.fetch, supported: true })
  assert.deepEqual(stt.status(), { supported: true, installed: false })
  let done = 0
  const first = stt.install(() => done++)
  assert.deepEqual(first, { supported: true, installed: false, installing: { received: 0, total: TOTAL } })
  await until(() => done)
  assert.deepEqual(stt.status(), { supported: true, installed: true })
  assert.equal(stt.ready(), true)
  assert.deepEqual(net.calls, FILES.map((f) => f.url))
  const dir = join(dataDir, 'models', 'sensevoice')
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(CONTENT).sort(), 'no temporary file is left')
  for (const [name, data] of Object.entries(CONTENT)) {
    assert.ok(readFileSync(join(dir, name)).equals(data))
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
  }
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  // Her apps heard it begin, move and end.
  await until(() => seen.at(-1)?.installed)
  assert.deepEqual(seen[0], { supported: true, installed: false, installing: { received: 0, total: TOTAL } })
  assert.deepEqual(seen.at(-1), { supported: true, installed: true })
  assert.ok(seen.every((s) => !s.installing || (s.installing.received <= TOTAL && s.installing.total === TOTAL)))
  // Already here: asking again fetches nothing.
  stt.install(() => done++)
  assert.equal(net.calls.length, 3)
  assert.equal(done, 1)
})

test('however an install ends, it ends: what follows it failing does not leave it «installing» for ever', async (t) => {
  const warn = console.warn
  const warned: string[] = []
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(' '))
  t.after(() => void (console.warn = warn))
  const seen = events()
  const stt = new LocalStt(folder('after'), { files: FILES, fetch: network().fetch, supported: true })
  stt.install(() => {
    // Whole, and no longer «coming down», by the time anything is done about it.
    assert.deepEqual(stt.status(), { supported: true, installed: true })
    throw new Error('the setting could not be saved')
  })
  await until(() => seen.at(-1)?.installed)
  assert.deepEqual(stt.status(), { supported: true, installed: true })
  assert.deepEqual(warned.length, 1)
  assert.match(warned[0]!, /after the install: the setting could not be saved/)
  // …and it is not stuck: removed, it installs again.
  stt.remove()
  let done = 0
  stt.install(() => done++)
  await until(() => done)
  assert.equal(stt.ready(), true)
})

test('what does not match is deleted and said: another hash, fewer bytes, more bytes, a refusal, an address that is not https', async (t) => {
  const model = CONTENT['model.int8.onnx']!
  const url = FILES[2]!.url
  const cases: Record<string, { body: () => Response; says: string }> = {
    'the same size with other bytes': { body: () => answer(new Uint8Array(Buffer.alloc(model.length, 8)), url), says: 'media.dictadoLocalNoCuadra' },
    'shorter than the file': { body: () => answer(new Uint8Array(model.subarray(0, 1000)), url), says: 'media.dictadoLocalNoCuadra' },
    'longer than the file': { body: () => answer(new Uint8Array(Buffer.concat([model, Buffer.from('more')])), url), says: 'media.dictadoLocalNoCuadra' },
    'the server refuses': { body: () => answer('gone', url, 404), says: 'media.dictadoLocalDescarga' },
    'a redirect that leaves https': { body: () => answer(new Uint8Array(model), 'http://mirror.test/model.int8.onnx'), says: 'media.dictadoLocalDescarga' },
    'the connection fails': { body: () => { throw new Error('socket hang up') }, says: 'media.dictadoLocalDescarga' },
  }
  const warn = console.warn
  console.warn = () => undefined
  t.after(() => void (console.warn = warn))
  for (const [name, c] of Object.entries(cases))
    await t.test(name, async () => {
      const dataDir = folder('mismatch')
      const seen = events()
      let done = 0
      const stt = new LocalStt(dataDir, { files: FILES, fetch: network({ 'model.int8.onnx': c.body }).fetch, supported: true })
      stt.install(() => done++)
      await until(() => seen.at(-1) && !seen.at(-1)!.installing)
      assert.deepEqual(stt.status(), { supported: true, installed: false, error: say(c.says as 'media.dictadoLocalNoCuadra') })
      assert.equal(stt.ready(), false)
      assert.equal(done, 0)
      // The two files that were right go too: nothing half-installed stays on her disk.
      assert.equal(existsSync(join(dataDir, 'models', 'sensevoice')), false)
    })

  // Trying again with the real files forgets the error.
  const dataDir = folder('retry')
  let fail = true
  const net = network({ 'tokens.txt': () => (fail ? answer('gone', FILES[0]!.url, 500) : answer(new Uint8Array(CONTENT['tokens.txt']!), FILES[0]!.url)) })
  const stt = new LocalStt(dataDir, { files: FILES, fetch: net.fetch, supported: true })
  stt.install()
  await until(() => stt.status().error)
  fail = false
  assert.equal(stt.install().error, undefined)
  await until(() => stt.status().installed)
  assert.deepEqual(stt.status(), { supported: true, installed: true })
})

test('one install at a time; cancelling stops the download, leaves nothing behind and is not an error', async () => {
  const dataDir = folder('cancel')
  const dir = join(dataDir, 'models', 'sensevoice')
  let stopped = false
  const net = network({
    'model.int8.onnx': (init) => {
      init.signal!.addEventListener('abort', () => (stopped = true), { once: true })
      return stalled(init, FILES[2]!.url)
    },
  })
  let done = 0
  const stt = new LocalStt(dataDir, { files: FILES, fetch: net.fetch, supported: true })
  stt.install(() => done++)
  const small = FILES[0]!.bytes + FILES[1]!.bytes
  // The bytes reach the file a moment before the count does: wait for both (a loaded machine shows the gap).
  await until(() => existsSync(join(dir, 'model.int8.onnx.part')) && statSync(join(dir, 'model.int8.onnx.part')).size > 0 && stt.status().installing?.received === small + 1000)
  // A second and a third click start nothing.
  assert.ok(stt.install(() => done++).installing)
  assert.ok(stt.install(() => done++).installing)
  assert.deepEqual(net.calls, FILES.map((f) => f.url))
  assert.deepEqual(stt.status(), { supported: true, installed: false, installing: { received: small + 1000, total: TOTAL } })

  assert.deepEqual(stt.cancel(), { supported: true, installed: false })
  await until(() => !existsSync(dir))
  assert.equal(stopped, true, 'the download itself was stopped')
  assert.deepEqual(stt.status(), { supported: true, installed: false })
  assert.equal(done, 0)
  // Cancelling with nothing under way changes nothing.
  assert.deepEqual(stt.cancel(), { supported: true, installed: false })

  // And it can be installed afterwards; removing it takes the folder away.
  const again = new LocalStt(dataDir, { files: FILES, fetch: network().fetch, supported: true })
  again.install(() => done++)
  await until(() => done)
  assert.equal(again.status().installed, true)
  assert.deepEqual(again.remove(), { supported: true, installed: false })
  assert.equal(existsSync(dir), false)
})

test('a Mac that cannot run it: nothing is installed, and it is not a choice', () => {
  const dataDir = folder('unsupported')
  place(dataDir)
  const net = network()
  const stt = new LocalStt(dataDir, { files: FILES, fetch: net.fetch, supported: false })
  assert.deepEqual(stt.status(), { supported: false, installed: true })
  assert.equal(stt.ready(), false)
  assert.throws(() => stt.install(), (e: any) => e.status === 412)
  assert.deepEqual(net.calls, [])
  const media = new Media({ setting: (_k: string, d: unknown) => d } as any, { list: () => [] } as any, () => stt)
  assert.ok(!media.sttChoices().includes('sensevoice'))
})

// ── Which engine dictates ──

/** Media over made-up settings, with a stand-in for the model on this Mac. */
function media(engine: string, o: { ready?: boolean; providers?: string[]; url?: string } = {}) {
  const heard: Buffer[] = []
  const settings = { stt: { engine, url: o.url }, tts: { engine: 'auto' }, autoSpeak: false }
  const local = { ready: () => o.ready !== false, transcribe: async (audio: Buffer) => (heard.push(audio), { text: 'turn on the lights', lang: 'en' }) }
  const m = new Media(
    { setting: (key: string, fallback: unknown) => (key === 'voice' ? settings : fallback) } as any,
    { list: () => (o.providers ?? []).map((id) => ({ id, enabled: true, configured: true })), config: async () => ({ baseUrl: 'https://speech.example', apiKey: 'synthetic-only' }) } as any,
    // SenseVoice is the one that may be here; the other model is not installed.
    (model: string) => (model === 'sensevoice' ? local : { ready: () => false, transcribe: async () => ({ text: 'from the other model', lang: '' }) }),
  )
  return { m, heard }
}

/** The Mac's own dictation (native/voice), as a script that says what it was asked. */
function macHelper(t: any) {
  const dir = folder('helper')
  const helper = join(dir, 'voice.cjs')
  const calls = join(dir, 'calls.jsonl')
  writeFileSync(helper, `#!${process.execPath}\nconst fs = require('node:fs'); const args = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(calls)}, args[0] + '\\n');\nprocess.stdout.write(JSON.stringify(args[0] === 'status' ? { onDevice: true } : { text: 'from the Mac', onDevice: true }))\n`, { mode: 0o700 })
  const old = process.env.FARO_FARO_VOICE
  process.env.FARO_FARO_VOICE = helper
  t.after(() => (old === undefined ? delete process.env.FARO_FARO_VOICE : (process.env.FARO_FARO_VOICE = old)))
  return () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [])
}

test('«auto» never is SenseVoice: installed or not, Faro picks what it picked before', (t) => {
  macHelper(t)
  for (const ready of [true, false]) {
    assert.deepEqual(media('auto', { ready }).m.sttNow(), { engine: 'mac', model: '' })
    assert.deepEqual(media('auto', { ready, providers: ['groq'] }).m.sttNow(), { engine: 'groq', model: 'whisper-large-v3-turbo' })
    assert.equal(media('auto', { ready }).m.engines().stt, 'mac')
    // …and connecting a provider says the same as ever about what it would move.
    assert.equal(media('auto', { ready }).m.engines('openai').stt, 'openai')
  }
  // It is a choice only while it is installed.
  assert.deepEqual(media('auto', { ready: true }).m.sttChoices(), ['mac', 'sensevoice'])
  assert.deepEqual(media('auto', { ready: false }).m.sttChoices(), ['mac'])
  // Chosen by her, it is what dictates, and it has no model to name.
  assert.deepEqual(media('sensevoice').m.sttNow(), { engine: 'sensevoice', model: '' })
  // A Media with no Mac to ask (a script, an older test) never offers it.
  assert.ok(!new Media({ setting: (_k: string, d: unknown) => d } as any, { list: () => [] } as any).sttChoices().includes('sensevoice'))
})

test('transcribe: her choice goes to the model on the Mac and nowhere else; an on-device chat keeps it, and never gets it unasked', async (t) => {
  const mac = macHelper(t)
  let cloud = 0
  t.mock.method(globalThis, 'fetch', async () => (cloud++, Response.json({ text: 'from the cloud' })))
  const audio = Buffer.from('RIFF synthetic take')

  // Chosen: the take goes to it whole, in an ordinary chat and in one that must stay on the Mac.
  for (const onDevice of [false, true]) {
    const chosen = media('sensevoice', { providers: ['openai'] })
    assert.equal(await chosen.m.transcribe(audio, 'audio/wav', 'es', { onDevice }), 'turn on the lights')
    assert.deepEqual(chosen.heard, [audio])
  }
  assert.equal(cloud, 0)
  assert.deepEqual(mac(), [])

  // Not chosen: an on-device chat falls back to the Mac's own dictation as before, not to the model she did not switch on.
  const other = media('openai', { providers: ['openai'] })
  assert.equal(await other.m.transcribe(audio, 'audio/wav', 'es', { onDevice: true }), 'from the Mac')
  assert.deepEqual(other.heard, [])
  assert.equal(cloud, 0)
  // …and an ordinary chat goes on using the engine she has.
  assert.equal(await other.m.transcribe(audio, 'audio/wav', 'es'), 'from the cloud')
  assert.deepEqual(other.heard, [])
  assert.equal(cloud, 1)
})

test('chosen and no longer installed: it says so, and the take goes to no other engine', async (t) => {
  let cloud = 0
  t.mock.method(globalThis, 'fetch', async () => (cloud++, Response.json({ text: 'from the cloud' })))
  const gone = new LocalStt(folder('gone'), { files: FILES, fetch: network().fetch, supported: true })
  const settings = { stt: { engine: 'sensevoice' }, tts: { engine: 'auto' }, autoSpeak: false }
  const m = new Media({ setting: (key: string, fallback: unknown) => (key === 'voice' ? settings : fallback) } as any, { list: () => [{ id: 'openai', enabled: true, configured: true }] } as any, () => gone)
  await assert.rejects(m.transcribe(Buffer.from('RIFF take'), 'audio/wav'), (e: any) => e.status === 412 && e.message === say('media.dictadoLocalSinInstalar'))
  assert.equal(cloud, 0)
})

test('a take with no words in it is nothing said: a lone «.» is never sent as her message', async () => {
  // A reported case: SenseVoice gave «.» for two takes with only a breath in them; each went out as a message.
  for (const nothing of ['.', ' . ', '…', '。', '?!', '¿?', '-', '', '   ']) assert.equal(spoken(nothing), '', JSON.stringify(nothing))
  for (const words of ['Sí.', 'ok', '3', 'No.', '好', '¿Qué?', 'a']) assert.equal(spoken(` ${words} `), words)
  const settings = { stt: { engine: 'sensevoice' }, tts: { engine: 'auto' }, autoSpeak: false }
  const breath = { ready: () => true, transcribe: async () => ({ text: '.', lang: 'en' }) }
  const m = new Media({ setting: (key: string, fallback: unknown) => (key === 'voice' ? settings : fallback) } as any, { list: () => [] } as any, () => breath)
  assert.equal(await m.transcribe(Buffer.from('RIFF take'), 'audio/wav'), '')
  // What the chat does with nothing: it says so and sends no message (ui/src/chat/Composer.tsx finishVoice).
  const composer = readFileSync(new URL('../../ui/src/chat/Composer.tsx', import.meta.url), 'utf8')
  assert.match(composer, /if \(!said\) setNote\(t\('chat\.noTeEntendi'\)\)\n\s+else await onSend\(/)
})

// ── The second model: Spanish and English ──

test('Parakeet: Spanish and English on her Mac, with its own files, folder and worker arguments; chosen, it is what dictates', async (t) => {
  // Asked for: a very good local model, in Spanish and English, that tells the language by itself and is very fast.
  // SenseVoice has no Spanish: Spanish dictation reached Faro in English, some of it garbled.
  assert.deepEqual([...LOCAL_MODELS], ['parakeet', 'sensevoice'])
  assert.ok(isLocalModel('parakeet') && isLocalModel('sensevoice') && !isLocalModel('mac') && !isLocalModel(undefined))
  // Pinned like the other: https, one revision, exact sizes and hashes; the small files first, the detector shared.
  assert.deepEqual(PARAKEET_FILES.map((f) => f.name), ['tokens.txt', 'silero_vad.onnx', 'joiner.int8.onnx', 'decoder.int8.onnx', 'encoder.int8.onnx'])
  for (const f of PARAKEET_FILES) {
    assert.match(f.url, /^https:\/\/huggingface\.co\/csukuangfj\/[\w.-]+\/resolve\/[0-9a-f]{40}\/[\w.]+$/, f.url)
    assert.match(f.sha256, /^[0-9a-f]{64}$/)
    assert.ok(Number.isInteger(f.bytes) && f.bytes > 0)
  }
  assert.deepEqual(PARAKEET_FILES[1], SENSEVOICE_FILES[1])
  assert.equal(PARAKEET_FILES.reduce((n, f) => n + f.bytes, 0), 672_384_357)
  // Its own folder, and its worker is told which model it is and where each part is.
  const dataDir = folder('parakeet')
  const dir = join(dataDir, 'models', 'parakeet')
  const stt = new LocalStt(dataDir, { model: 'parakeet', fetch: network().fetch, supported: true })
  assert.equal(stt.model.id, 'parakeet')
  assert.deepEqual(stt.model.args(dir), ['--kind', 'parakeet', '--encoder', join(dir, 'encoder.int8.onnx'), '--decoder', join(dir, 'decoder.int8.onnx'), '--joiner', join(dir, 'joiner.int8.onnx'), '--tokens', join(dir, 'tokens.txt'), '--vad', join(dir, 'silero_vad.onnx')])
  assert.equal(stt.status().installed, false)
  assert.equal(new LocalStt(dataDir, { supported: true }).model.id, 'sensevoice', 'not said: the one there was')
  // The worker: a transducer with those parts, a little silence around a short take, and no language to report.
  const worker = readFileSync(new URL('../src/services/sensevoice-worker.cjs', import.meta.url), 'utf8')
  assert.match(worker, /const parakeet = paths\.kind === 'parakeet'/)
  assert.match(worker, /\{ transducer: \{ encoder: paths\.encoder, decoder: paths\.decoder, joiner: paths\.joiner \}, tokens: paths\.tokens, modelType: 'nemo_transducer', numThreads: 4, provider: 'cpu', debug: 0 \}/)
  assert.match(worker, /if \(!parakeet \|\| samples\.length >= SHORT\) return samples/)
  // Each model answers for itself: the one she chose is the one asked, and only one that is here is a choice.
  const asked: string[] = []
  const settings = { stt: { engine: 'parakeet' }, tts: { engine: 'auto' }, autoSpeak: false }
  const m = new Media({ setting: (key: string, fallback: unknown) => (key === 'voice' ? settings : fallback) } as any, { list: () => [] } as any, (model: string) => ({ ready: () => model === 'parakeet', transcribe: async () => (asked.push(model), { text: 'Revisa mi correo y dime si hay algo nuevo.', lang: '' }) }))
  assert.equal(await m.transcribe(Buffer.from('RIFF take'), 'audio/wav'), 'Revisa mi correo y dime si hay algo nuevo.')
  assert.deepEqual(asked, ['parakeet'])
  assert.deepEqual(m.sttNow(), { engine: 'parakeet', model: '' })
  assert.ok(m.sttChoices().includes('parakeet') && !m.sttChoices().includes('sensevoice'))
  // Words she kept on her Mac stay there with it too (an incognito chat, an agent on a local model).
  assert.equal(await m.transcribe(Buffer.from('RIFF take'), 'audio/wav', 'es', { onDevice: true }), 'Revisa mi correo y dime si hay algo nuevo.')
  void t
})

test('Parakeet from Ajustes: its own status, install and removal; an app from before there were two still speaks of SenseVoice', async () => {
  const s = await serve()
  // Not said: SenseVoice, as ever. Said: each one's own.
  place(s.dir)
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: true })
  assert.deepEqual((await s.mac('GET', '/api/voice/local?model=sensevoice')).json, { model: 'sensevoice', supported: true, installed: true })
  const other = localStt(s.app, { files: FILES, fetch: s.net.fetch, supported: true }, 'parakeet')
  assert.deepEqual((await s.phone('GET', '/api/voice/local?model=parakeet')).json, { model: 'parakeet', supported: true, installed: false })
  // Installing it moves dictation to it, and the Bitácora names it.
  assert.equal((await s.mac('POST', '/api/voice/local/install', { model: 'parakeet' })).status, 200)
  await until(() => other.status().installed && s.app.media.voice().stt.engine === 'parakeet')
  assert.ok(existsSync(join(s.dir, 'models', 'parakeet', 'tokens.txt')))
  assert.deepEqual(s.app.activity.list().map((a) => a.title), [say('media.dictadoLocalInstalado', { model: 'Parakeet' })])
  await until(() => s.heard.some((e) => e.type === 'voice.local' && e.model === 'parakeet' && (e.status as LocalSttStatus).installed))
  // Removing it takes only it, and dictation goes back to what Faro picks; SenseVoice is still here.
  assert.deepEqual((await s.mac('DELETE', '/api/voice/local?model=parakeet')).json, { model: 'parakeet', supported: true, installed: false })
  assert.equal(s.app.media.voice().stt.engine, 'auto')
  assert.equal(existsSync(join(s.dir, 'models', 'parakeet')), false)
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: true })
})

// ── The setting, and what the agent is told ──

function fresh(opts: LocalSttOptions = {}) {
  const dir = folder('app')
  const app = new App({ dataDir: dir })
  closing.push(() => app.stop())
  const local = localStt(app, { files: FILES, fetch: network().fetch, supported: true, ...opts })
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
  const conversation = app.conversations.create(main.id)
  const ctx = { app, agent: main, conversationId: conversation.id, runId: 'run_1', depth: 0, tainted: false, signal: new AbortController().signal } as ToolContext
  const says = (content: string) => void (ctx.humanMessageId = app.conversations.add(conversation.id, { role: 'user', content, source: 'mac' }).id)
  const configure = (value: string) => faroConfigure.run({ name: 'dictationEngine', value }, ctx)
  return { app, dir, local, main, ctx, says, configure }
}

const fromMac = { by: 'api', who: { kind: 'desktop', strong: false } } as const

test('dictationEngine = sensevoice is valid only once it is installed, whoever asks', () => {
  const f = fresh()
  assert.throws(() => applySetting(f.app, 'dictationEngine', 'sensevoice', fromMac), (e: any) => e instanceof SettingRefused && e.reason === 'invalid')
  // Ajustes skips what is not valid without a word, as with any engine that is not there.
  patchSettings(f.app, { dictationEngine: 'sensevoice' }, fromMac)
  assert.equal(f.app.media.voice().stt.engine, 'auto')

  place(f.dir)
  assert.deepEqual(applySetting(f.app, 'dictationEngine', 'sensevoice', fromMac), { name: 'dictationEngine', old: 'auto', value: 'sensevoice', changed: true })
  assert.equal(f.app.media.voice().stt.engine, 'sensevoice')
  assert.deepEqual(f.app.media.sttNow(), { engine: 'sensevoice', model: '' })
})

test('the agent asked for it before she installed it: nothing changes, and it is told the place to send her to', async () => {
  const f = fresh()
  f.says('dicta con sensevoice')
  setLanguage('es')
  try {
    const no = await f.configure('sensevoice')
    assert.equal(no.outcome, 'blocked')
    assert.match(no.content, /^Ese valor no vale para «dictationEngine»\. Ahora: \w+\. Admite: auto(, mac)?\. «sensevoice» lo pone ella en Ajustes › Cómo trabajo › «Dictado en esta Mac» \(en tus otros aparatos, «Dictado en tu Mac»\): dile ese sitio tal cual\. No cambió nada\.$/)
    assert.equal(f.app.media.voice().stt.engine, 'auto')
    // The place is written as her app writes it, in her language.
    setLanguage('en')
    assert.match((await f.configure('SenseVoice')).content, /lo pone ella en Settings › How I work › “Dictation on this Mac” \(on your other devices, “Dictation on your Mac”\): dile ese sitio tal cual\./)
    setLanguage('es')
    // An engine that is connected, not installed, sends her nowhere: what it takes is said as before.
    assert.match((await f.configure('groq')).content, /Admite: auto(, mac)?\. No cambió nada\.$/)

    // Installed: it is one of the values, the agent sets it when she asks, and faro_status says it.
    place(f.dir)
    assert.equal((await f.configure('sensevoice')).content, 'Hecho: «dictationEngine» pasó de "auto" a "sensevoice".')
    assert.match((await faroStatus.run({}, f.ctx)).content, /^- dictationEngine = "sensevoice" · chat — [^\n]*En su Mac, si los instala ella: parakeet \(español e inglés\) o sensevoice \(sin español\)\. Ahora: sensevoice\. Admite: auto(, mac)?, sensevoice\.$/m)
    assert.equal((await f.configure('auto')).content, 'Hecho: «dictationEngine» pasó de "sensevoice" a "auto".')
  } finally {
    setLanguage('auto')
  }
})

test('on a Mac that cannot run it the agent is not sent to a line that is not there', async () => {
  const f = fresh({ supported: false })
  f.says('dicta con sensevoice')
  setLanguage('es')
  try {
    assert.match((await f.configure('sensevoice')).content, /^Ese valor no vale para «dictationEngine»\. Ahora: \w+\. Admite: auto(, mac)?\. No cambió nada\.$/)
  } finally {
    setLanguage('auto')
  }
})

test('what it costs on every turn: nothing — no tool, no parameter and no word of the prompt names it', () => {
  const f = fresh()
  const tools = toolsFor(f.app, f.main)
  assert.doesNotMatch(JSON.stringify(specs(tools)), /sensevoice|voice\/local|dictado en/i)
  assert.doesNotMatch(systemPrompt(f.app, f.main, tools), /sensevoice|dictado en/i)
})

// ── A take: the worker ──

/** A script in the worker's place: it writes down what it was given and answers as `how` says. */
function standIn(how: 'answers' | 'never ends' | 'fails' | 'says nothing' = 'answers', port = 0) {
  const dir = folder('worker')
  const worker = join(dir, 'worker.cjs')
  const log = join(dir, 'runs.jsonl')
  writeFileSync(
    worker,
    `const fs = require('node:fs'), net = require('node:net')
const args = process.argv.slice(2), of = (name) => args[args.indexOf(name) + 1]
const wav = of('--wav'), started = Date.now()
const note = (more) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args, wav, mode: fs.statSync(wav).mode & 0o777, bytes: fs.readFileSync(wav).toString('latin1'), env: Object.keys(process.env), started, ...more }) + '\\n')
const how = ${JSON.stringify(how)}
if (how === 'never ends') { note({}); setInterval(() => {}, 1000) }
else if (how === 'fails') { note({}); process.stderr.write('could not read the wave'); process.exit(3) }
else if (how === 'says nothing') { note({}); process.stdout.write('not an answer') }
else {
  const socket = net.connect(${port}, '127.0.0.1')
  const end = (network) => setTimeout(() => { note({ network, ended: Date.now() }); process.stdout.write(JSON.stringify({ text: '  remind me to call the dentist  ', lang: 'en' })); process.exit(0) }, 120)
  socket.on('connect', () => end('reached'))
  socket.on('error', (e) => end(e.code))
}
`,
  )
  const runs = (): any[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  return { worker, runs }
}

const boxed = sandboxAvailable() ? {} : { skip: 'sandbox-exec is not available here' }

test('a take runs in a process of its own: boxed, without network or environment, and its audio is on disk only meanwhile', boxed, async (t) => {
  // Something to reach on this Mac, to see that the worker cannot.
  const listener = createTcpServer((socket) => socket.end())
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r))
  t.after(() => listener.close())
  const dataDir = folder('take')
  const models = place(dataDir)
  const { worker, runs } = standIn('answers', (listener.address() as any).port)
  process.env.FARO_TEST_SECRET = 'not for the worker'
  t.after(() => delete process.env.FARO_TEST_SECRET)
  const stt = new LocalStt(dataDir, { files: FILES, worker, supported: true })
  const take = Buffer.from('RIFF....WAVE a synthetic take')

  assert.deepEqual(await stt.transcribe(take), { text: 'remind me to call the dentist', lang: 'en' })
  const [run] = runs()
  // It got paths, as arguments: the three files of the model inside Faro's data, and the take in a folder of its own.
  assert.deepEqual(run.args, ['--model', join(models, 'model.int8.onnx'), '--tokens', join(models, 'tokens.txt'), '--vad', join(models, 'silero_vad.onnx'), '--wav', run.wav])
  assert.match(run.wav, /\/faro-stt-[^/]+\/audio\.wav$/)
  assert.equal(run.bytes, take.toString('latin1'))
  assert.equal(run.mode, 0o600)
  assert.ok(!run.env.includes('FARO_TEST_SECRET') && !run.env.includes('PATH'), `the worker's environment: ${run.env.join(', ')}`)
  assert.notEqual(run.network, 'reached', 'the worker has no network')
  // The take is gone, with its folder.
  assert.equal(existsSync(run.wav), false)
  assert.equal(existsSync(join(run.wav, '..')), false)

  // Two takes at once are transcribed one after the other: never two models in memory.
  await Promise.all([stt.transcribe(take), stt.transcribe(take)])
  const [, second, third] = runs()
  assert.ok(third.started >= second.ended, 'the second take waited for the first')
})

test('a model swapped on disk for another of the same size is not the model: no take runs on it, it is removed, and she is told to install it again', boxed, async () => {
  // What the review found: «installed» only looked at sizes, the terminal could write in models/, and what a planted
  // model «hears» is sent to Faro as her own message.
  const dataDir = folder('swapped')
  const models = place(dataDir)
  const { worker, runs } = standIn('answers', 0)
  const stt = new LocalStt(dataDir, { files: FILES, worker, supported: true })
  const take = Buffer.from('RIFF....WAVE a synthetic take')
  assert.equal((await stt.transcribe(take)).text, 'remind me to call the dentist')
  // The same size, other bytes.
  const planted = Buffer.from(CONTENT['model.int8.onnx']!)
  planted[0] = planted[0]! ^ 0xff
  writeFileSync(join(models, 'model.int8.onnx'), planted)
  assert.equal(stt.status().installed, true, 'by size alone it still looks installed')
  await assert.rejects(stt.transcribe(take), (e: any) => e.status === 412 && e.message === say('media.dictadoLocalCambiado'))
  assert.equal(runs().length, 1, 'the worker never saw the planted model')
  assert.equal(existsSync(models), false, 'it is gone')
  assert.equal(stt.status().installed, false)
  // The terminal cannot write there at all: closed with the rest of what would turn Faro against her.
  const { faroClosed } = await import('../src/tools/seatbelt.ts')
  const { closedToShell } = await import('../src/tools/mac.ts')
  assert.ok(faroClosed(dataDir).dirs.some((d) => d.endsWith(join('/', 'models'))), 'models/ is closed to the terminal')
  assert.equal(closedToShell(`cp /tmp/x.onnx "${join(dataDir, 'models/sensevoice/model.int8.onnx')}"`, 'auto', dataDir), true)
  assert.equal(closedToShell('cp /tmp/x.onnx ~/Library/Application\\ Support/Faro/models/sensevoice/model.int8.onnx', 'auto'), true)
})

test('a worker that does not end is stopped at its time limit; one that fails or says nothing is an error; the audio is deleted every time', boxed, async (t) => {
  const warn = console.warn
  const warned: string[] = []
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(' '))
  t.after(() => void (console.warn = warn))
  const dataDir = folder('limit')
  place(dataDir)
  const take = Buffer.from('RIFF....WAVE what she said, which is nobody else\'s')

  const stuck = standIn('never ends')
  const started = Date.now()
  await assert.rejects(new LocalStt(dataDir, { files: FILES, worker: stuck.worker, supported: true, timeoutMs: 400 }).transcribe(take), (e: any) => e.status === 502 && e.message === say('media.dictadoLocalTardo'))
  assert.ok(Date.now() - started < 5000)
  const [run] = stuck.runs()
  assert.throws(() => process.kill(run.pid, 0), (e: any) => e.code === 'ESRCH', 'the worker was killed')
  assert.equal(existsSync(run.wav), false)

  for (const how of ['fails', 'says nothing'] as const) {
    const broken = standIn(how)
    await assert.rejects(new LocalStt(dataDir, { files: FILES, worker: broken.worker, supported: true }).transcribe(take), (e: any) => e.status === 502 && e.message === say('media.dictadoLocalFallo'))
    assert.equal(existsSync(broken.runs()[0].wav), false, how)
  }
  // The log says what kind of failure it was, never the take nor the command line.
  assert.equal(warned.length, 3)
  assert.ok(warned.every((line) => !line.includes('what she said') && !line.includes('sandbox-exec') && line.length < 120), warned.join('\n'))

  // Not installed: the worker is not even started.
  const idle = standIn()
  await assert.rejects(new LocalStt(folder('empty'), { files: FILES, worker: idle.worker, supported: true }).transcribe(take), (e: any) => e.status === 412)
  assert.deepEqual(idle.runs(), [])
})

// ── The routes ──

const ADMIN = 'a'.repeat(32)
const KEY = 'k'.repeat(43)
const viaTsnet = () => ({ 'x-faro-proxy-key': KEY, 'x-faro-tailnet-user': 'lupe@example.com', 'x-faro-tailnet-node': 'faro-iphone.tail1234.ts.net', 'x-faro-tailnet-addr': '100.64.0.7', 'x-faro-via': 'tailscale' })
const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))

async function serve(opts: LocalSttOptions = {}) {
  const dir = folder('api')
  const app: AppType = new App({ dataDir: dir })
  const net = network()
  const local = localStt(app, { files: FILES, fetch: net.fetch, supported: true, ...opts })
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: KEY })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  closing.push(() => {
    server.closeAllConnections()
    server.close()
    return app.stop()
  })
  const call = async (method: string, path: string, o: { token?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    })
    return { status: r.status, json: (await r.json().catch(() => null)) as any }
  }
  const mac = (method: string, path: string, body?: unknown) => call(method, path, { token: ADMIN, body })
  const start = await mac('POST', '/api/pair/start', { mode: 'tailscale' })
  const paired = await call('POST', '/api/pair/complete', { headers: viaTsnet(), body: { secret: start.json.secret, name: 'iPhone de Lupe', platform: 'ios' } })
  assert.equal(paired.status, 200)
  const phone = (method: string, path: string, body?: unknown) => call(method, path, { token: paired.json.token as string, headers: viaTsnet(), body })
  const heard: FaroEvent[] = []
  closing.push(bus.subscribe((e) => void heard.push(e)))
  return { app, dir, net, local, call, mac, phone, heard }
}

const ROUTES: [string, string][] = [
  ['GET', '/api/voice/local'],
  ['POST', '/api/voice/local/install'],
  ['POST', '/api/voice/local/cancel'],
  ['DELETE', '/api/voice/local'],
]

test('the routes answer her apps only: without her token nothing is read, installed, cancelled or removed', async () => {
  const s = await serve()
  place(s.dir)
  for (const [method, path] of ROUTES) {
    assert.equal((await s.call(method, path, method === 'POST' ? { body: {} } : {})).status, 401, `${method} ${path} without a token`)
    assert.equal((await s.call(method, path, { token: 'x'.repeat(32), ...(method === 'POST' ? { body: {} } : {}) })).status, 401, `${method} ${path} with another token`)
  }
  assert.deepEqual(s.net.calls, [])
  assert.equal(s.local.status().installed, true, 'still there')
  // The Mac app and a paired phone both read how it stands.
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: true })
  assert.deepEqual((await s.phone('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: true })
})

test('installing from Ajustes: it answers at once, dictation moves to it when it is here, and the Bitácora and the history say so', async () => {
  const s = await serve()
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: false })
  const started = await s.mac('POST', '/api/voice/local/install', {})
  assert.equal(started.status, 200)
  assert.deepEqual(started.json, { model: 'sensevoice', supported: true, installed: false, installing: { received: 0, total: TOTAL } })
  await until(() => s.local.status().installed && s.app.media.voice().stt.engine === 'sensevoice')
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: true })
  const settings = (await s.phone('GET', '/api/settings')).json
  assert.equal(settings.dictationEngine, 'sensevoice')
  // One history for every change of a setting, whoever makes it.
  assert.deepEqual(settingsHistory(s.app, { name: 'dictationEngine' }).map((c) => [c.old, c.value, c.origin]), [['auto', 'sensevoice', { by: 'api', kind: 'desktop' }]])
  assert.deepEqual(s.app.activity.list().map((a) => [a.kind, a.title]), [['settings', say('media.dictadoLocalInstalado', { model: 'SenseVoice' })]])
  // Her other apps hear both: how the install stands, and that a setting changed.
  await until(() => s.heard.some((e) => e.type === 'voice.local' && (e.status as LocalSttStatus).installed))
  assert.ok(s.heard.findIndex((e) => e.type === 'settings.updated') >= 0)
  assert.ok(s.heard.findIndex((e) => e.type === 'settings.updated') < s.heard.findLastIndex((e) => e.type === 'voice.local'), 'the setting is there before the line says «installed»')

  // The switch in Ajustes: off is «auto», on is the model; only while it is installed.
  assert.equal((await s.mac('PATCH', '/api/settings', { dictationEngine: 'auto' })).json.dictationEngine, 'auto')
  assert.equal((await s.phone('PATCH', '/api/settings', { dictationEngine: 'sensevoice' })).json.dictationEngine, 'sensevoice')

  // Removing it, from her phone too: the folder goes, and dictation goes back to what Faro picks.
  const removed = await s.phone('DELETE', '/api/voice/local')
  assert.deepEqual(removed.json, { model: 'sensevoice', supported: true, installed: false })
  assert.equal(existsSync(join(s.dir, 'models', 'sensevoice')), false)
  assert.equal((await s.mac('GET', '/api/settings')).json.dictationEngine, 'auto')
  assert.equal(s.app.activity.list()[0]!.title, say('media.dictadoLocalQuitado'))
  assert.equal((await s.mac('PATCH', '/api/settings', { dictationEngine: 'sensevoice' })).json.dictationEngine, 'auto')
  // Removing what is not there is not an event in her day.
  const lines = s.app.activity.list().length
  assert.equal((await s.mac('DELETE', '/api/voice/local')).status, 200)
  assert.equal(s.app.activity.list().length, lines)
})

test('cancelling from Ajustes stops the download, and the engine she had stays', async () => {
  const s = await serve({
    fetch: network({ 'model.int8.onnx': (init) => stalled(init, FILES[2]!.url) }).fetch,
  })
  assert.ok((await s.mac('POST', '/api/voice/local/install', {})).json.installing)
  await until(() => (s.local.status().installing?.received ?? 0) > FILES[0]!.bytes + FILES[1]!.bytes)
  assert.ok((await s.phone('GET', '/api/voice/local')).json.installing.received > 0)
  assert.deepEqual((await s.phone('POST', '/api/voice/local/cancel', {})).json, { model: 'sensevoice', supported: true, installed: false })
  await until(() => !existsSync(join(s.dir, 'models', 'sensevoice')))
  assert.equal(s.app.media.voice().stt.engine, 'auto')
  assert.deepEqual(s.app.activity.list(), [])
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: true, installed: false })
})

test('on a Mac that cannot run it the routes say so and install nothing', async () => {
  const s = await serve({ supported: false })
  assert.deepEqual((await s.mac('GET', '/api/voice/local')).json, { model: 'sensevoice', supported: false, installed: false })
  const no = await s.mac('POST', '/api/voice/local/install', {})
  assert.equal(no.status, 412)
  assert.equal(no.json.error, say('media.dictadoLocalNoAqui'))
  assert.deepEqual(s.net.calls, [])
})

test('her iPhone dictates with it: the audio it sends is transcribed on the Mac by the worker', boxed, async () => {
  const { worker, runs } = standIn()
  const s = await serve({ worker })
  place(s.dir)
  assert.equal((await s.phone('PATCH', '/api/settings', { dictationEngine: 'sensevoice' })).json.dictationEngine, 'sensevoice')
  const audio = Buffer.concat([Buffer.from('RIFF....WAVEfmt '), Buffer.alloc(2000, 1)])
  const heard = await s.phone('POST', '/api/voice/transcribe', { audio: audio.toString('base64'), mime: 'audio/wav' })
  assert.equal(heard.status, 200)
  assert.deepEqual(heard.json, { text: 'remind me to call the dentist' })
  assert.equal(runs().length, 1)
  assert.equal(runs()[0].bytes, audio.toString('latin1'))
})

// ── What travels with the app ──

test('the worker is a file of its own that asks for sherpa-onnx and nothing that reaches the network, and the build carries it', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const worker = read('src/services/sensevoice-worker.cjs')
  assert.deepEqual([...worker.matchAll(/require\(([^)]*)\)/g)].map((m) => m[1]), ["'sherpa-onnx-node'"])
  assert.doesNotMatch(worker, /\bfetch\(|https?:|node:(net|http|https|dgram|tls|child_process)|process\.env/)
  // Pinned to the exact version, left out of the bundle, copied next to it, and vendored into the app with its libraries.
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.dependencies['sherpa-onnx-node'], '2.0.1')
  assert.match(pkg.scripts.build, /--external:sherpa-onnx-node /)
  assert.match(pkg.scripts.build, /&& cp src\/services\/sensevoice-worker\.cjs dist\/ &&/)
  assert.match(read('scripts/vendor.mjs'), /const macPackages = \['@actual-app\/api', 'sherpa-onnx-node'[,\]]/)
  assert.match(read('../desktop/scripts/assemble-mac.sh'), /cp "\$ROOT\/server\/dist\/sensevoice-worker\.cjs" "\$RES\/server\/dist\/"/)
})
