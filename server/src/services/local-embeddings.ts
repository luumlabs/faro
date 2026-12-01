import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { say } from '../i18n/index.ts'
import type { EmbedOptions, Embedder, MacEmbedding } from '../memory/embeddings.ts'
import { AppSwapped } from '../tools/app-launch.ts'
import { sandboxed } from '../tools/seatbelt.ts'
import { log, UserError } from '../util.ts'
import type { ModelFile } from './local-stt.ts'

/*
 * Search by meaning on this Mac: when none of her models can embed (her ChatGPT plan, Anthropic, a model on the Mac
 * without one), she can turn on a free model that runs here, and her memories are searched by what they mean with
 * nothing leaving the Mac. Hers to turn on (the setting `localEmbeddings`, in Ajustes › Modelo de IA or through the
 * agent with her yes): Faro never downloads it by itself.
 *
 * The model is bge-m3 (BAAI, MIT): the one her memories were embedded with on Venice, multilingual, and the one the
 * thresholds of memory/memory.ts were calibrated for. Measured on this machine with the worker (23 Nov 2026, an invented
 * set of 30 memories and 30 questions in other words, half of them across Spanish and English): recall@1 0.97, recall@3
 * 1.0 (1.0 across languages); the right memory at cosine 0.77 (median; 0.67 at the 5th percentile), the others at 0.37
 * (median; 0.63 at the 95th). About 12 ms a text; the worker takes 0.6 to 0.9 GB of its own besides the mapped model.
 *
 * Faro does not ship the model: she downloads it from where it is published (gpustack's GGUF on Hugging Face), the one
 * pinned file, over https, checked against its exact size and SHA-256 before it takes its name, into models/bge-m3 of
 * her data folder; a failed or partial download is never used. It is checked again before it is used whenever it
 * changed on disk (what a swapped model «finds» would steer what her agents remember).
 *
 * The model is never loaded by the server: a process of its own (services/embed-worker.mjs, node-llama-cpp's prebuilt
 * llama.cpp with Metal) is started when a text has to be embedded, inside Faro's box (tools/seatbelt.ts: no network,
 * none of Faro's data but the model), and kept a few minutes after its last request. Each request has its time limit;
 * a worker that dies or stops answering ends its requests with a clear error and the next one starts a fresh one.
 *
 * Its start (the file checked, the model loaded: a second or two) does not fall on her question when it can be helped:
 * it is started when Faro starts and whenever she brings Faro to the front or uses it (warm), and the question that
 * starts it anyway is given that start (memory/memory.ts), so the first one after a pause is searched by meaning too.
 */

/** bge-m3 in llama.cpp's format, quantized to 8 bits, as gpustack publishes it at a pinned revision (MIT, like the model). */
export const BGE_M3: ModelFile = {
  name: 'bge-m3-Q8_0.gguf',
  url: 'https://huggingface.co/gpustack/bge-m3-GGUF/resolve/2d48f1737679ad900d5c26c5aad5410e9c70fdca/bge-m3-Q8_0.gguf',
  bytes: 634_553_760,
  sha256: '950f4a8e5e19477a6d3c26d2f162233c20002c601f75e4b002e3239997821167',
}

/** The name its vectors are kept under: never mixed with another model's (Venice's bge-m3 included). */
export const MAC_EMBED_MODEL = 'mac/bge-m3-q8_0'

/** Where her yes is kept (settings/registry.ts `localEmbeddings`). */
export const LOCAL_EMBEDDINGS_SETTING = 'memory.localEmbeddings'

/** The size said before she turns it on («635 MB»). */
export const modelSize = (bytes = BGE_M3.bytes) => `${Math.round(bytes / 1_000_000)} MB`

/** The worker's script: next to this file as source, next to the bundle once built (package.json `build`). */
const WORKER = fileURLToPath(new URL('./embed-worker.mjs', import.meta.url))
/** Tokens a text may have: a memory is at most 600 characters, a question is cut at 2000; longer ones are cut. */
const CONTEXT = 1024
/** From start to ready: a cold disk, and Metal preparing its programs the first time. */
const START_MS = 90_000
/** One request of up to CHUNK texts, once ready: about 12 ms a text, so far more than any needs. */
const REQUEST_MS = 30_000
/** Kept this long after its last request, or after she last had Faro in front of her (warm), then let go. */
const IDLE_MS = 5 * 60_000
/** Texts per request: a question asked meanwhile waits for one small request, not for a whole batch. */
const CHUNK = 16
const DIMENSIONS = 1024
/** Workers in a row that could not start before that is said as a failure (one can be a passing hiccup; three are not). */
const START_FAILURES = 3

export type LocalEmbeddingsState = 'unsupported' | 'off' | 'downloading' | 'checking' | 'ready' | 'failed'

export interface LocalEmbeddingsStatus {
  /** This Mac can run it: Apple silicon, and the runtime is in Faro. */
  supported: boolean
  /** She turned it on. */
  on: boolean
  /** The model is here, with its exact size. */
  installed: boolean
  state: LocalEmbeddingsState
  /** A download under way: bytes received of the total. */
  installing?: { received: number; total: number }
  /** Why the last attempt failed, in her language. */
  error?: string
  /** What it takes on her Mac, said before she turns it on. */
  bytes: number
  /** Her search by meaning goes through it right now. */
  inUse: boolean
}

/** A test's stand-ins: a small file instead of the model, a fetch that never leaves the process, a worker that is not the model. */
export interface LocalEmbeddingsOptions {
  file?: ModelFile
  fetch?: typeof fetch
  worker?: string
  supported?: boolean
  startMs?: number
  requestMs?: number
  idleMs?: number
}

/** What the app tells it (app.ts): whether she turned it on, whether its vectors are the ones in use, what follows when it is ready. */
interface Hooks {
  on: () => boolean
  inUse?: () => boolean
  ready?: () => void
}

interface Job {
  abort: AbortController
  received: number
}

/** Apple silicon, the worker, and node-llama-cpp with its prebuilt Metal binary found from where the worker will ask for them. */
function canRun(worker: string): boolean {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !existsSync(worker)) return false
  try {
    const main = createRequire(worker).resolve('node-llama-cpp')
    const pkg = join(dirname(main), '..', 'package.json')
    const binary = createRequire(pkg).resolve('@node-llama-cpp/mac-arm64-metal')
    const own = JSON.parse(readFileSync(pkg, 'utf8')).version
    const prebuilt = JSON.parse(readFileSync(join(dirname(binary), '..', 'package.json'), 'utf8')).version
    return own === prebuilt && existsSync(join(dirname(binary), '..', 'bins', 'mac-arm64-metal', 'llama-addon.node'))
  } catch {
    return false
  }
}

/**
 * It cannot embed anything now (turned off, not downloaded, changed on disk, its worker does not start): the same for
 * every text, so memory/memory.ts does not try them one by one (`whole`).
 */
class Unusable extends UserError {
  readonly whole = true
}

/** A failure of the worker, said to her in her language; `why` is for the log (never a text she wrote). */
class WorkerFailed extends UserError {
  readonly why: string
  readonly whole: boolean
  constructor(key: Parameters<typeof say>[0], why: string, whole = false) {
    super(say(key), 502)
    this.why = why
    this.whole = whole || key === 'memory.busquedaLocalNoArranca'
  }
}

interface Asked {
  texts: string[]
  resolve: (v: Float32Array[]) => void
  reject: (e: Error) => void
  timer?: NodeJS.Timeout
}

/**
 * One worker process: answers one request at a time, in order. It ends when it has been idle long enough (its input is
 * closed and it releases the model), when a request outlives its limit or it never got ready (killed), or by itself.
 * However it ends, what was asked of it fails at once with a clear error.
 */
class EmbedWorker {
  private child: ChildProcess
  private box: string
  private asked = new Map<number, Asked>()
  /** Asked before it was ready: sent once it is. */
  private waiting: number[] = []
  private ids = 0
  private ready = false
  private gone = false
  /** Let go (its input closed): it finishes what it was given and ends, and takes nothing new. */
  private closing = false
  /** Why it was ended (killed, or what it said before it gave up); empty for an end of its own after its input closed. */
  private reason = ''
  /** The last of what llama.cpp wrote on stderr: told in the log when it ends for no reason of ours. */
  private said = ''
  private idle?: NodeJS.Timeout
  private starting?: NodeJS.Timeout
  private o: { requestMs: number; idleMs: number; onReady: () => void; onEnd: (started: boolean, reason: string) => void }

  constructor(argv: string[], o: { dataDir: string; modelDir: string; startMs: number; requestMs: number; idleMs: number; onReady: () => void; onEnd: (started: boolean, reason: string) => void }) {
    this.o = o
    this.box = mkdtempSync(join(tmpdir(), 'faro-embed-'))
    // In the app the server's Node loads modules only from inside Faro.app (desktop/build/server-guard.cjs): so does its worker.
    const guard = join(dirname(argv[1]!), '..', 'guard.cjs')
    const node = existsSync(guard) ? [argv[0]!, '--require', guard, ...argv.slice(1)] : argv
    try {
      const spec = sandboxed(node, { workDir: this.box, dataDir: o.dataDir, network: 'none', inner: [{ path: o.modelDir, write: false }], launchApps: false })
      // No environment: nothing of the server's reaches the worker, and nothing in it steers Node or llama.cpp.
      this.child = spawn(spec.command, spec.args, { cwd: this.box, env: {}, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      rmSync(this.box, { recursive: true, force: true })
      throw e
    }
    this.child.stdin!.on('error', () => undefined)
    this.child.stderr!.on('data', (d) => (this.said = `${this.said}${d}`.slice(-600)))
    createInterface({ input: this.child.stdout! }).on('line', (line) => this.heard(line))
    this.child.on('error', (e) => this.end(`could not start: ${e.message}`))
    // `close`, not `exit`: by then every line it wrote has been read, so an answer it gave just before ending counts.
    this.child.on('close', (code, signal) => this.end(code === 0 ? '' : `exited (${signal ?? code})${this.said.trim() ? `: ${this.said.trim().split('\n').at(-1)}` : ''}`))
    this.starting = setTimeout(() => this.kill(`not ready after ${o.startMs} ms`), o.startMs)
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  /** It takes requests: not ended, and not let go. */
  get alive(): boolean {
    return !this.gone && !this.closing
  }

  /** Ready, and taking requests: a question is answered at once. */
  get answering(): boolean {
    return this.alive && this.ready
  }

  private heard(line: string) {
    let m: any
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m?.ready) {
      this.ready = true
      clearTimeout(this.starting)
      for (const id of this.waiting.splice(0)) this.send(id)
      this.rest()
      this.o.onReady()
      return
    }
    if (typeof m?.fatal === 'string') {
      this.reason = `it could not start: ${m.fatal}`
      return
    }
    const a = this.asked.get(m?.id)
    if (!a) return
    this.asked.delete(m.id)
    clearTimeout(a.timer)
    if (typeof m.error === 'string') a.reject(new WorkerFailed('memory.busquedaLocalFallo', `request failed: ${m.error.slice(0, 200)}`))
    else {
      try {
        a.resolve(decode(m.vectors, a.texts.length))
      } catch (e: any) {
        a.reject(new WorkerFailed('memory.busquedaLocalFallo', e.message))
      }
    }
    this.rest()
  }

  /** Nothing asked: it is let go after a while (its input closes, it releases the model and ends). */
  private rest() {
    clearTimeout(this.idle)
    if (this.asked.size || !this.alive) return
    this.idle = setTimeout(() => this.close(), this.o.idleMs)
    this.idle.unref?.()
  }

  /**
   * Kept for another while: she may ask soon. A request with no texts, answered at once, puts off its end here and in
   * the worker itself (which also ends after a while without a request). One that is starting, or busy, needs nothing.
   */
  keep() {
    if (this.answering && !this.asked.size) void this.ask([]).catch(() => undefined)
  }

  private send(id: number) {
    const a = this.asked.get(id)
    if (!a || this.gone) return
    a.timer = setTimeout(() => this.kill(`no answer in ${this.o.requestMs} ms`), this.o.requestMs)
    this.child.stdin!.write(`${JSON.stringify({ id, texts: a.texts })}\n`)
  }

  /** The vectors of up to CHUNK texts. `signal`: the caller stops waiting (the worker finishes it all the same). */
  ask(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (!this.alive) return Promise.reject(new WorkerFailed('memory.busquedaLocalFallo', 'the worker is gone'))
    clearTimeout(this.idle)
    const id = ++this.ids
    const answer = new Promise<Float32Array[]>((resolve, reject) => this.asked.set(id, { texts, resolve, reject }))
    if (this.ready) this.send(id)
    else this.waiting.push(id)
    if (!signal) return answer
    return new Promise<Float32Array[]>((resolve, reject) => {
      const stop = () => {
        // Not sent yet: it is not sent at all.
        const at = this.waiting.indexOf(id)
        if (at >= 0) {
          this.waiting.splice(at, 1)
          this.asked.delete(id)
          this.rest()
        }
        reject(signal.reason instanceof Error ? signal.reason : new Error('stopped'))
      }
      if (signal.aborted) return stop()
      signal.addEventListener('abort', stop, { once: true })
      answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  }

  /**
   * Let go: its input closes and it ends by itself; if it does not within a few seconds, it is killed. From now on it
   * takes nothing new: a question meanwhile starts a fresh worker instead of waiting for this one to end.
   */
  close() {
    if (!this.alive) return
    this.closing = true
    clearTimeout(this.idle)
    this.child.stdin!.end()
    const last = setTimeout(() => this.kill('did not end after its input closed'), 5000)
    last.unref?.()
  }

  /** Ended now, whatever it is doing: it outlived a limit, or its model is being removed. */
  kill(why: string) {
    if (this.gone) return
    this.child.kill('SIGKILL')
    // (Its exit would end it too; this ends it now, even if the process is already gone.)
    this.end(why)
  }

  private end(why: string) {
    if (this.gone) return
    this.gone = true
    const reason = this.reason || why
    clearTimeout(this.idle)
    clearTimeout(this.starting)
    // What was still asked fails at once: «tardó» when it was stopped at a limit, «no arranca» before it was ready.
    const key = /^no answer/.test(reason) ? 'memory.busquedaLocalTardo' : this.ready ? 'memory.busquedaLocalFallo' : 'memory.busquedaLocalNoArranca'
    const failed = new WorkerFailed(key, reason || 'the worker ended')
    for (const a of this.asked.values()) {
      clearTimeout(a.timer)
      a.reject(failed)
    }
    this.asked.clear()
    this.waiting = []
    rmSync(this.box, { recursive: true, force: true })
    // An end of its own (idle, or let go) says nothing; any other is one line (never the texts it was given).
    if (reason && reason !== 'removed') log.warn('search by meaning on the Mac: the worker ended:', reason.slice(0, 200))
    this.o.onEnd(this.ready, reason)
  }
}

/** The worker's vectors: base64 of float32 little-endian, one per text; null (a text with nothing to embed) is all zeros. */
function decode(vectors: unknown, count: number): Float32Array[] {
  if (!Array.isArray(vectors) || vectors.length !== count) throw new Error('the worker answered another number of vectors')
  return vectors.map((b) => {
    const v = new Float32Array(DIMENSIONS)
    if (b === null) return v
    const bytes = Buffer.from(String(b), 'base64')
    if (bytes.byteLength !== DIMENSIONS * 4) throw new Error(`a vector of ${bytes.byteLength} bytes`)
    new Uint8Array(v.buffer).set(bytes)
    for (const x of v) if (!Number.isFinite(x)) throw new Error('a vector that is not a number')
    return v
  })
}

export class LocalEmbeddings {
  private dataDir: string
  private dir: string
  private file: ModelFile
  private fetch: typeof fetch
  private worker: string
  private supported: boolean
  private startMs: number
  private requestMs: number
  private idleMs: number
  private hooks: Hooks
  private job: Job | null = null
  private settling: Promise<unknown> = Promise.resolve()
  private jobs = 0
  private error: string | undefined
  private published = 0
  /** The file as it was (inode, size, times) when its SHA-256 was last found right: hashed again only when that changed. */
  private checked: string | undefined
  private checking: Promise<'ok' | 'corrupt' | 'unreadable'> | null = null
  private process: EmbedWorker | null = null
  /** Workers in a row that never got ready: past START_FAILURES it is a failure of its own, said, until she tries again. */
  private startFailures = 0
  /** Consecutive requests where a ready worker died, hung or answered an error without a single good vector in between. */
  private requestFailures = 0
  /** When the start under way began (its file's check, then its worker loading the model); undefined with none. */
  private since: number | undefined
  /** Faro is closing: no worker is started any more. */
  private stopped = false

  constructor(dataDir: string, hooks: Hooks, opts: LocalEmbeddingsOptions = {}) {
    this.dataDir = dataDir
    this.dir = join(dataDir, 'models', 'bge-m3')
    this.file = opts.file ?? BGE_M3
    this.fetch = opts.fetch ?? fetch
    this.worker = opts.worker ?? WORKER
    this.supported = opts.supported ?? canRun(this.worker)
    this.startMs = opts.startMs ?? START_MS
    this.requestMs = opts.requestMs ?? REQUEST_MS
    this.idleMs = opts.idleMs ?? IDLE_MS
    this.hooks = hooks
  }

  private get path(): string {
    return join(this.dir, this.file.name)
  }

  private present(): boolean {
    try {
      return statSync(this.path).size === this.file.bytes
    } catch {
      return false
    }
  }

  /** Downloaded, on a Mac that can run it: search by meaning may go to it. */
  ready(): boolean {
    return this.supported && this.present()
  }

  /** The worker running now, if any (its process id): what tests and the log look at. */
  workerPid(): number | undefined {
    return this.process?.alive ? this.process.pid : undefined
  }

  status(): LocalEmbeddingsStatus {
    const on = this.hooks.on()
    const installed = this.present()
    if (this.supported && on && !existsSync(this.path) && !this.job && !this.error && this.checked !== undefined && !this.stopped) {
      this.checked = undefined
      return this.install()
    }
    const job = this.job && !this.job.abort.signal.aborted && !installed ? this.job : null
    const state: LocalEmbeddingsState = !this.supported
      ? 'unsupported'
      : job
        ? 'downloading'
        : !on
          ? 'off'
          : this.checking
            ? 'checking'
            : this.error
              ? 'failed'
              : installed
                ? 'ready'
                : this.stopped
                  ? 'off'
                  : 'downloading'
    return {
      supported: this.supported,
      on,
      installed,
      state,
      ...(job ? { installing: { received: job.received, total: this.file.bytes } } : {}),
      ...(this.error && on ? { error: this.error } : {}),
      bytes: this.file.bytes,
      inUse: !!this.hooks.inUse?.(),
    }
  }

  /**
   * What resolveEmbedder weighs (memory/embeddings.ts): whether it can, whether she wants it, and whether it is ready.
   * One that failed (it did not come down, or its worker never starts) is not handed out: she is told why instead.
   */
  choice(): MacEmbedding {
    const on = this.supported && this.hooks.on()
    return {
      supported: this.supported,
      on,
      size: modelSize(this.file.bytes),
      ...(on && this.ready() && !this.error ? { embedder: this.embedder() } : {}),
      ...(on && this.error ? { failed: this.error } : {}),
    }
  }

  /** Changes whenever what choice() says changes: the app keeps its embedder until then. */
  key(): string {
    return `${this.supported && this.hooks.on()}:${this.ready()}:${this.error ?? ''}`
  }

  /** Progress at most four times a second; a beginning and an end at once. */
  private publish(now: boolean) {
    if (!now && Date.now() - this.published < 250) return
    this.published = Date.now()
    try {
      bus.publish({ type: 'embeddings.local', status: this.status() })
    } catch {
      // Faro closed its database while a download or a check was ending: nobody is left to hear it.
    }
  }

  /**
   * Her yes changed (settings/registry.ts): on, the model comes down if it is not here (and a failure is tried again);
   * off, a download under way stops. The model stays on her Mac until she removes it.
   */
  follow(on: boolean): LocalEmbeddingsStatus {
    if (on) return this.install()
    if (this.job) {
      this.job.abort.abort()
      this.job = null
    }
    this.error = undefined
    this.startFailures = 0
    this.requestFailures = 0
    this.since = undefined
    this.process?.close()
    this.publish(true)
    return this.status()
  }

  /** Starts the download and returns at once; with one under way, or the model already here, it changes nothing. */
  install(): LocalEmbeddingsStatus {
    if (!this.supported) throw new UserError(say('memory.busquedaLocalNoAqui'), 412)
    if (this.job?.abort.signal.aborted) this.job = null
    if (!this.job && !this.present()) {
      const job: Job = { abort: new AbortController(), received: 0 }
      const id = ++this.jobs
      const prev = this.settling
      this.job = job
      this.error = undefined
      this.startFailures = 0
      this.requestFailures = 0
      this.publish(true)
      const run = prev
        .catch(() => undefined)
        .then(async () => {
          if (job.abort.signal.aborted) return
          await this.download(job, id)
          if (this.job === job) this.hooks.ready?.()
        })
        .catch((e) => {
          // Whatever went wrong, nothing half-downloaded stays; stopped is not an error.
          if (!job.abort.signal.aborted && this.job === job) {
            this.error = e instanceof UserError ? e.message : say('memory.busquedaLocalDescarga')
            log.warn('search by meaning on the Mac: the download failed:', e?.message ?? e)
          }
          if (this.job === job || !this.job) rmSync(this.dir, { recursive: true, force: true })
        })
        .finally(() => {
          if (this.job === job) {
            this.job = null
            this.publish(true)
          }
        })
      this.settling = run
    } else if (this.present() && this.error) {
      // Here already, after a failure (its worker never started): she tries again.
      this.error = undefined
      this.startFailures = 0
      this.requestFailures = 0
      this.publish(true)
    }
    return this.status()
  }

  /** Her yes stands and the model is not here (Faro closed while it came down): it comes down again. */
  resume() {
    if (this.supported && this.hooks.on() && !this.present() && !this.job) this.install()
  }

  /** The one file, to a temporary name in a folder that starts empty; it takes its name only with the pinned size and SHA-256. */
  private async download(job: Job, id: number) {
    rmSync(this.dir, { recursive: true, force: true })
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const file = this.file
    const res = await this.fetch(file.url, { redirect: 'follow', signal: job.abort.signal })
    // Hugging Face answers with a redirect to its storage: wherever that ends, it is still https.
    if (!res.ok || !res.body || !res.url.startsWith('https://')) throw new Error(`${file.name}: HTTP ${res.status}`)
    const part = `${this.path}.${id}.part`
    const wrong = () => new UserError(say('memory.busquedaLocalNoCuadra'), 502)
    const hash = createHash('sha256')
    let bytes = 0
    const out = await open(part, 'w', 0o600)
    const STALL_MS = 60_000
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => job.abort.abort(new Error('download stalled')), STALL_MS)
      stallTimer.unref?.()
    }
    armStall()
    try {
      // (Stopping the download stops the body too: it is the same signal.)
      for await (const chunk of res.body) {
        armStall()
        bytes += chunk.length
        // More than the file is: not the file. Nothing past its size is written.
        if (bytes > file.bytes) throw wrong()
        hash.update(chunk)
        await out.write(chunk)
        job.received += chunk.length
        this.publish(false)
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer)
      // Closed before anything else looks at the folder, whichever way this ended.
      await out.close()
    }
    if (bytes !== file.bytes || hash.digest('hex') !== file.sha256) throw wrong()
    if (job.abort.signal.aborted) {
      rmSync(part, { force: true })
      throw new Error('stopped')
    }
    renameSync(part, this.path)
    // Hashed as it came down: whole and right as it stands now.
    this.checked = stamp(this.path)
  }

  /** The model leaves this Mac (a download under way stops, and so does the worker that has it open). */
  remove(): LocalEmbeddingsStatus {
    if (this.job) {
      this.job.abort.abort()
      this.job = null
    }
    this.process?.kill('removed')
    rmSync(this.dir, { recursive: true, force: true })
    this.error = undefined
    this.startFailures = 0
    this.requestFailures = 0
    this.since = undefined
    this.checked = undefined
    this.publish(true)
    return this.status()
  }

  /** Faro is closing: the worker goes with it. */
  stop() {
    this.stopped = true
    this.since = undefined
    if (this.job) {
      this.job.abort.abort()
      this.job = null
    }
    this.process?.close()
  }

  /**
   * The file is still the one that came down. Whatever can write in her home could put another of the same size in
   * its place, and what a swapped model finds steers what her agents remember: so it is hashed again whenever it
   * changed on disk (its inode's change time cannot be set back), before it is used. One check at a time; a transient
   * read failure (`unreadable`) leaves the file alone so it is tried again later instead of wiping a good 635 MB model.
   */
  private intact(): Promise<'ok' | 'corrupt' | 'unreadable'> {
    let now: string
    try {
      const st = statSync(this.path)
      if (st.size !== this.file.bytes) return Promise.resolve('corrupt')
      now = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    } catch (e: any) {
      return Promise.resolve(e?.code === 'ENOENT' ? 'unreadable' : 'unreadable')
    }
    if (this.checked === now) return Promise.resolve('ok')
    if (this.checking) return this.checking
    const check = (async (): Promise<'ok' | 'corrupt' | 'unreadable'> => {
      const hash = createHash('sha256')
      let bytes = 0
      for await (const chunk of createReadStream(this.path)) {
        const buf = chunk as Buffer
        bytes += buf.length
        hash.update(buf)
      }
      if (bytes !== this.file.bytes || hash.digest('hex') !== this.file.sha256) return 'corrupt'
      this.checked = now
      return 'ok'
    })()
      .catch((): 'unreadable' => 'unreadable')
      .finally(() => {
        this.checking = null
        this.publish(true)
      })
    this.checking = check
    this.publish(true)
    return check
  }

  /** How many ms the worker's start has been under way (0 when the next question would begin it; undefined when ready). */
  starting(): number | undefined {
    if (this.stopped || !this.hooks.on() || !this.ready() || this.error) return undefined
    if (this.process?.answering) return undefined
    return this.since !== undefined ? Math.max(0, Date.now() - this.since) : 0
  }

  /** Starts checking and loading the model in the background (or extends its idle timer) so her question does not wait. */
  warm(): void {
    if (this.stopped || !this.hooks.on() || !this.ready() || this.error) return
    if (this.process?.answering) {
      this.process.keep()
      return
    }
    if (this.checking || this.process?.alive) return
    this.since ??= Date.now()
    void this.intact()
      .then((state) => {
        if (state === 'corrupt') {
          this.remove()
          this.error = say('memory.busquedaLocalCambiado')
          this.publish(true)
          return
        }
        if (state !== 'ok' || this.stopped || !this.hooks.on() || this.error) {
          if (!this.process?.alive) this.since = undefined
          return
        }
        try {
          this.running()
        } catch {
          this.since = undefined
        }
      })
      .catch(() => {
        if (!this.process?.alive) this.since = undefined
      })
  }

  /** The embedder memory/embeddings.ts hands out when it is the Mac's turn. */
  embedder(): Embedder {
    return {
      model: MAC_EMBED_MODEL,
      onDevice: true,
      embed: (texts, opts) => this.embed(texts, opts),
      starting: () => this.starting(),
      warm: () => this.warm(),
    }
  }

  /** Unit vectors for `texts`, by the worker, a few at a time so that a question asked meanwhile is not kept waiting. */
  async embed(texts: string[], opts: EmbedOptions = {}): Promise<Float32Array[]> {
    if (this.stopped || !this.hooks.on()) throw new Unusable(say('memory.busquedaLocalApagada'), 412)
    if (!this.ready()) {
      if (!this.job && !this.error) this.resume()
      throw new Unusable(say('memory.busquedaLocalSinModelo'), 412)
    }
    // Its worker never starts: not tried again until she does (Ajustes, «Reintentar»).
    if (this.error) throw new Unusable(this.error, 502)
    if (!texts.length) return []
    const signal = opts.timeoutMs ? (opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)]) : AbortSignal.timeout(opts.timeoutMs)) : opts.signal
    if (!this.process?.answering && this.since === undefined) this.since = Date.now()
    const check = await this.intact()
    if (check === 'corrupt') {
      // Not the model any more: it goes, and she is told to turn it on again.
      this.remove()
      this.error = say('memory.busquedaLocalCambiado')
      this.publish(true)
      throw new Unusable(this.error, 412)
    }
    if (check === 'unreadable') {
      this.checked = undefined
      if (!this.process?.alive) this.since = undefined
      throw new WorkerFailed('memory.busquedaLocalFallo', 'could not read the model file')
    }
    let worker: EmbedWorker
    try {
      // Started even when whoever asked no longer waits (a question has 1.2 s): the next one finds it ready.
      worker = this.running()
    } catch (e: any) {
      this.since = undefined
      // Faro.app was swapped for another copy: nothing was started, and the desktop has been told.
      if (e instanceof AppSwapped) throw e
      log.warn('search by meaning on the Mac: the worker could not be started:', e?.message ?? e)
      throw new WorkerFailed('memory.busquedaLocalNoArranca', String(e?.message ?? e))
    }
    const out: Float32Array[] = []
    for (let at = 0; at < texts.length; at += CHUNK) {
      signal?.throwIfAborted()
      try {
        // A worker that ended between two of them fails this request; the next one starts a fresh worker.
        const part = await worker.ask(texts.slice(at, at + CHUNK), signal)
        this.startFailures = 0
        this.requestFailures = 0
        out.push(...part)
      } catch (e) {
        if (e instanceof WorkerFailed && !e.whole) {
          if (++this.requestFailures >= START_FAILURES && !this.error) {
            this.error = e.message
            if (this.process === worker) worker.kill('repeated request failures')
            this.publish(true)
            throw new Unusable(this.error, 502)
          }
        }
        throw e
      }
    }
    return out
  }

  /** The worker that answers now: the one running, or a new one (one at a time: two would be two models in memory). */
  private running(): EmbedWorker {
    if (this.process?.alive) return this.process
    this.since ??= Date.now()
    const proc = new EmbedWorker([process.execPath, this.worker, '--model', this.path, '--context', String(CONTEXT), '--idle-ms', String(this.idleMs + 60_000)], {
      dataDir: this.dataDir,
      modelDir: this.dir,
      startMs: this.startMs,
      requestMs: this.requestMs,
      idleMs: this.idleMs,
      onReady: () => {
        if (this.process === proc) this.since = undefined
      },
      onEnd: (started, reason) => {
        if (this.process === proc) {
          this.process = null
          this.since = undefined
        }
        if (!started && reason && reason !== 'removed' && ++this.startFailures >= START_FAILURES && !this.error) {
          // It never starts (no Metal device, a damaged runtime): said as a failure, not retried with every question.
          this.error = say('memory.busquedaLocalNoArranca')
          this.publish(true)
        }
      },
    })
    this.process = proc
    return proc
  }
}

/** What tells one file from another of the same size: its inode, size and times (the change time cannot be set back). */
function stamp(path: string): string {
  const st = statSync(path)
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

const instances = new WeakMap<App, LocalEmbeddings>()

/** Faro is closing: its worker, and a download of its model, end (nothing is made for an app that never used it). */
export function stopLocalEmbeddings(app: App) {
  instances.get(app)?.stop()
}

/** The app's search by meaning on this Mac. `opts`: what a test puts in place of the model, the network and the worker. */
export function localEmbeddings(app: App, opts?: LocalEmbeddingsOptions): LocalEmbeddings {
  let s = instances.get(app)
  if (!s) {
    s = new LocalEmbeddings(
      app.options.dataDir,
      {
        on: () => app.db.setting<boolean>(LOCAL_EMBEDDINGS_SETTING, false) === true,
        inUse: () => app.embedderModel() === MAC_EMBED_MODEL,
        ready: () => {
          app.activity.add(null, 'settings', say('memory.busquedaLocalLista'))
          // Her memories are embedded again with it (the model in use changed), from now on.
          void app.memory.embedPending().catch(() => undefined)
        },
      },
      opts,
    )
    instances.set(app, s)
  }
  return s
}
