import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { App } from '../app.ts'
import { bus } from '../bus.ts'
import { say } from '../i18n/index.ts'
import { sandboxed } from '../tools/seatbelt.ts'
import { AppSwapped } from '../tools/app-launch.ts'
import { log, UserError } from '../util.ts'

/*
 * Dictation on this Mac, on sherpa-onnx: what she says is transcribed here and goes nowhere. Two models, each one
 * hers to install in Ajustes › Cómo trabajo (Faro never picks one by itself); her iPhone or iPad uses it too (the
 * audio comes to the Mac as with every other engine).
 *
 *   - Parakeet (NVIDIA's parakeet-tdt-0.6b-v3 as post-trained by Moondream, «Ultra»): Spanish and English, and the
 *     other European languages it was trained on, with punctuation and capitals; it tells the language by itself.
 *     Measured on a recent Apple silicon Mac: it loads in 0.7 s and transcribes about thirty times faster than
 *     the audio (4 s of speech in 0.14 s); nothing for silence or a breath. A take under a second can be heard
 *     wrong, so the worker gives short takes a little silence around them.
 *   - SenseVoice Small (FunAudioLLM): English, Chinese, Japanese, Korean and Cantonese — not Spanish.
 *
 * Faro does not ship a model: she downloads it from where it is published (its sherpa-onnx export on Hugging
 * Face). Only the files below, by their pinned revision, over https, each one checked against its exact size and
 * SHA-256 before it takes its name; they are model data, and nothing downloaded is ever run.
 *
 * With a model loaded a process takes one to two GB, so the server never loads it: each take runs in a process of
 * its own that ends with it (services/sensevoice-worker.cjs; loading and transcribing take from half a second to
 * a second), inside Faro's box (tools/seatbelt.ts): no network, none of Faro's data but the model, nothing written
 * outside the temporary folders.
 */

export interface ModelFile {
  name: string
  url: string
  bytes: number
  sha256: string
}

const SENSEVOICE = 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07'

/** The model, its vocabulary and the detector that cuts a long take where she pauses. The small ones first: a download that fails early has cost little. */
export const SENSEVOICE_FILES: readonly ModelFile[] = [
  { name: 'tokens.txt', url: `${SENSEVOICE}/tokens.txt`, bytes: 315894, sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
  { name: 'silero_vad.onnx', url: 'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx', bytes: 1807522, sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28' },
  { name: 'model.int8.onnx', url: `${SENSEVOICE}/model.int8.onnx`, bytes: 239233841, sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
]

const PARAKEET = 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8/resolve/402e1190ce85b9793118ee223db21fb0d12f52db'

/** Parakeet's three parts, its vocabulary and the same detector. CC-BY-4.0 (NVIDIA; Moondream): THIRD_PARTY_NOTICES.md. */
export const PARAKEET_FILES: readonly ModelFile[] = [
  { name: 'tokens.txt', url: `${PARAKEET}/tokens.txt`, bytes: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
  SENSEVOICE_FILES[1]!,
  { name: 'joiner.int8.onnx', url: `${PARAKEET}/joiner.int8.onnx`, bytes: 6355277, sha256: '8a71aaccfdba3d451775507a889afd2257d2e754463fd81095a8c8f290f924c2' },
  { name: 'decoder.int8.onnx', url: `${PARAKEET}/decoder.int8.onnx`, bytes: 11845274, sha256: '1fab98fe6c12aded87d2da66272cc9e148d0a0044ce3850a12fe56302ec4a922' },
  { name: 'encoder.int8.onnx', url: `${PARAKEET}/encoder.int8.onnx`, bytes: 652282345, sha256: 'b43072e1b721f18a3df03fcfeb763ff7c4debdf29843598a3aba2f703e2780a3' },
]

/** A model she can install: where it lives under models/, its files, and what its worker is told. */
export interface LocalModel {
  id: LocalModelId
  files: readonly ModelFile[]
  args: (dir: string) => string[]
}
export const LOCAL_MODELS = ['parakeet', 'sensevoice'] as const
export type LocalModelId = (typeof LOCAL_MODELS)[number]
export const isLocalModel = (id: unknown): id is LocalModelId => (LOCAL_MODELS as readonly unknown[]).includes(id)

const MODELS: Record<LocalModelId, LocalModel> = {
  sensevoice: { id: 'sensevoice', files: SENSEVOICE_FILES, args: (dir) => ['--model', join(dir, 'model.int8.onnx'), '--tokens', join(dir, 'tokens.txt'), '--vad', join(dir, 'silero_vad.onnx')] },
  parakeet: {
    id: 'parakeet',
    files: PARAKEET_FILES,
    args: (dir) => ['--kind', 'parakeet', '--encoder', join(dir, 'encoder.int8.onnx'), '--decoder', join(dir, 'decoder.int8.onnx'), '--joiner', join(dir, 'joiner.int8.onnx'), '--tokens', join(dir, 'tokens.txt'), '--vad', join(dir, 'silero_vad.onnx')],
  },
}

/** The worker's script: next to this file as source, next to the bundle once built (package.json `build`). */
const WORKER = fileURLToPath(new URL('./sensevoice-worker.cjs', import.meta.url))
/** Far more than any take needs (a minute of audio takes about a second and a half): past it the worker is stuck. */
const RUN_MS = 120_000
const RUN_OUTPUT = 4 * 1024 * 1024

export interface LocalSttStatus {
  /** This Mac can run it: Apple silicon, and the speech package is in Faro. */
  supported: boolean
  /** The three files are here, each with its exact size (their SHA-256 was checked when they were installed). */
  installed: boolean
  /** A download under way: bytes received of the total. */
  installing?: { received: number; total: number }
  /** Why the last install did not finish, in her language. */
  error?: string
}

/** A test's stand-ins: small files instead of the model, a fetch that never leaves the process, a worker that is not the model. */
export interface LocalSttOptions {
  /** Which model (SenseVoice when not said: what there was before there were two). */
  model?: LocalModelId
  files?: readonly ModelFile[]
  fetch?: typeof fetch
  worker?: string
  supported?: boolean
  timeoutMs?: number
}

/** A download under way: what stops it, and the bytes that have arrived. */
interface Job {
  abort: AbortController
  received: number
}

/** Apple silicon, the worker, and sherpa-onnx-node found from where the worker will ask for it (in the app, only inside it: desktop/build/server-guard.cjs). */
function canRun(worker: string): boolean {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !existsSync(worker)) return false
  try {
    const wrapper = createRequire(worker).resolve('sherpa-onnx-node')
    const require = createRequire(wrapper)
    require.resolve('sherpa-onnx-darwin-arm64/sherpa-onnx.node')
    require.resolve('sherpa-onnx-darwin-arm64/libonnxruntime.dylib')
    return true
  } catch {
    return false
  }
}

export class LocalStt {
  private dataDir: string
  private dir: string
  readonly model: LocalModel
  private files: readonly ModelFile[]
  private fetch: typeof fetch
  private worker: string
  private supported: boolean
  private timeoutMs: number
  private job: Job | null = null
  private error: string | undefined
  private published = 0
  /** One take at a time: two workers would be two models in memory. */
  private turn: Promise<unknown> = Promise.resolve()
  /** File → what it was (size, times, inode) when its sha256 was last found right: hashed again only when that changed. */
  private checked = new Map<string, string>()

  constructor(dataDir: string, opts: LocalSttOptions = {}) {
    this.dataDir = dataDir
    this.model = MODELS[opts.model ?? 'sensevoice']
    this.dir = join(dataDir, 'models', this.model.id)
    this.files = opts.files ?? this.model.files
    this.fetch = opts.fetch ?? fetch
    this.worker = opts.worker ?? WORKER
    this.supported = opts.supported ?? canRun(this.worker)
    this.timeoutMs = opts.timeoutMs ?? RUN_MS
  }

  private present(): boolean {
    return this.files.every((f) => {
      try {
        return statSync(join(this.dir, f.name)).size === f.bytes
      } catch {
        return false
      }
    })
  }

  /** Installed, on a Mac that can run it: dictation may go to it. */
  ready(): boolean {
    return this.supported && this.present()
  }

  status(): LocalSttStatus {
    const job = this.job
    const installed = this.present()
    return {
      supported: this.supported,
      installed,
      // (Stopped, or whole already: no longer coming down.)
      ...(job && !job.abort.signal.aborted && !installed ? { installing: { received: job.received, total: this.files.reduce((n, f) => n + f.bytes, 0) } } : {}),
      ...(this.error ? { error: this.error } : {}),
    }
  }

  /** Progress at most four times a second; a beginning and an end at once. */
  private publish(now: boolean) {
    if (!now && Date.now() - this.published < 250) return
    this.published = Date.now()
    bus.publish({ type: 'voice.local', model: this.model.id, status: this.status() })
  }

  /**
   * Starts the download and returns at once; a second call while one runs, or with the model already here, changes
   * nothing. `done` runs once the three files are in place.
   */
  install(done?: () => void): LocalSttStatus {
    if (!this.supported) throw new UserError(say('media.dictadoLocalNoAqui'), 412)
    if (!this.job && !this.present()) {
      const job: Job = { abort: new AbortController(), received: 0 }
      this.job = job
      this.error = undefined
      this.publish(true)
      void this.download(job)
        .then(done, (e) => {
          // Whatever went wrong, nothing half-downloaded stays; cancelled is not an error.
          if (!job.abort.signal.aborted) {
            this.error = e instanceof UserError ? e.message : say('media.dictadoLocalDescarga')
            log.warn('local dictation: the install failed:', e?.message ?? e)
          }
          if (!this.job || this.job === job) rmSync(this.dir, { recursive: true, force: true })
        })
        .catch((e) => log.warn('local dictation: after the install:', e?.message ?? e))
        // However it ended, it ended: the next install can start, and her apps hear how it stands.
        .finally(() => {
          if (this.job === job) this.job = null
          this.publish(true)
        })
    }
    return this.status()
  }

  /** The three files, one after another, into a folder of their own that starts empty. */
  private async download(job: Job) {
    rmSync(this.dir, { recursive: true, force: true })
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    for (const file of this.files) await this.fetchFile(file, job)
  }

  /** One file to a temporary name; it takes its own only with exactly the bytes and the SHA-256 that are pinned. */
  private async fetchFile(file: ModelFile, job: Job) {
    const res = await this.fetch(file.url, { redirect: 'follow', signal: job.abort.signal })
    // Hugging Face answers with a redirect to its storage: wherever that ends, it is still https.
    if (!res.ok || !res.body || !res.url.startsWith('https://')) throw new Error(`${file.name}: HTTP ${res.status}`)
    const part = join(this.dir, `${file.name}.part`)
    const wrong = () => new UserError(say('media.dictadoLocalNoCuadra'), 502)
    const hash = createHash('sha256')
    let bytes = 0
    const out = await open(part, 'w', 0o600)
    try {
      // (Stopping the install stops the body too: it is the same signal.)
      for await (const chunk of res.body) {
        bytes += chunk.length
        // More than the file is: not the file. Nothing past its size is written.
        if (bytes > file.bytes) throw wrong()
        hash.update(chunk)
        await out.write(chunk)
        job.received += chunk.length
        this.publish(false)
      }
    } finally {
      // Closed before anything else looks at the folder, whichever way this ended.
      await out.close()
    }
    if (bytes !== file.bytes || hash.digest('hex') !== file.sha256) throw wrong()
    renameSync(part, join(this.dir, file.name))
  }

  cancel(): LocalSttStatus {
    this.job?.abort.abort()
    this.checked.clear()
    return this.status()
  }

  /** The model leaves this Mac (and a download under way stops). */
  remove(): LocalSttStatus {
    const prev = this.job
    if (prev) {
      prev.abort.abort()
      this.job = null
    }
    this.checked.clear()
    rmSync(this.dir, { recursive: true, force: true })
    this.error = undefined
    this.publish(true)
    return this.status()
  }

  /** One take (WAV), transcribed by a process of its own. The audio is on disk only meanwhile, readable by her user alone. */
  transcribe(wav: Buffer): Promise<{ text: string; lang: string }> {
    const run = this.turn.then(() => this.run(wav))
    this.turn = run.catch(() => undefined)
    return run
  }

  /**
   * The files are still the ones that were installed. Whatever can write in her home (an app, a command) could put
   * others of the same size in their place, and what a swapped model «hears» is sent to Faro as her message: so
   * each is hashed again whenever it changed on disk (its inode's change time cannot be set back), before any take.
   */
  private async intact(): Promise<boolean> {
    for (const f of this.files) {
      const path = join(this.dir, f.name)
      const st = statSync(path)
      const stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
      if (this.checked.get(f.name) === stamp) continue
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
      if (hash.digest('hex') !== f.sha256) return false
      this.checked.set(f.name, stamp)
    }
    return true
  }

  private async run(wav: Buffer): Promise<{ text: string; lang: string }> {
    if (!this.ready()) throw new UserError(say('media.dictadoLocalSinInstalar'), 412)
    if (!(await this.intact().catch(() => false))) {
      // Not the model any more: it goes, and she is told to install it again.
      this.checked.clear()
      rmSync(this.dir, { recursive: true, force: true })
      bus.publish({ type: 'voice.local', model: this.model.id, status: this.status() })
      throw new UserError(say('media.dictadoLocalCambiado'), 412)
    }
    const box = mkdtempSync(join(tmpdir(), 'faro-stt-'))
    const audio = join(box, 'audio.wav')
    try {
      writeFileSync(audio, wav, { mode: 0o600 })
      const argv = [process.execPath, this.worker, ...this.model.args(this.dir), '--wav', audio]
      const spec = sandboxed(argv, { workDir: box, dataDir: this.dataDir, network: 'none', inner: [{ path: this.dir, write: false }], launchApps: false })
      const said = await new Promise<{ text?: unknown; lang?: unknown }>((resolve, reject) => {
        // No environment: nothing of the server's reaches the worker, and nothing in it steers Node.
        execFile(spec.command, spec.args, { timeout: this.timeoutMs, killSignal: 'SIGKILL', maxBuffer: RUN_OUTPUT, env: {} }, (error, stdout) => {
          if (error) return reject(error)
          try {
            resolve(JSON.parse(stdout))
          } catch {
            reject(new Error('the worker printed no answer'))
          }
        })
      })
      if (typeof said?.text !== 'string') throw new Error('the worker printed no text')
      return { text: said.text.trim(), lang: typeof said.lang === 'string' ? said.lang : '' }
    } catch (e: any) {
      // Faro.app was swapped for another copy: nothing was started, and the desktop has been told.
      if (e instanceof AppSwapped) throw e
      // (What the worker printed could quote the take, and the command line is long: the log gets the kind of failure.)
      log.warn('local dictation: the worker failed:', e?.killed ? 'stopped at its time limit' : String(e?.code ?? e?.signal ?? e?.message))
      throw new UserError(say(e?.killed ? 'media.dictadoLocalTardo' : 'media.dictadoLocalFallo'), 502)
    } finally {
      rmSync(box, { recursive: true, force: true })
    }
  }
}

const instances = new WeakMap<App, Map<LocalModelId, LocalStt>>()

/**
 * The app's dictation on this Mac with one model (SenseVoice when not said). `opts`: what a test puts in place of
 * the model, the network and the worker.
 */
export function localStt(app: App, opts?: LocalSttOptions, id: LocalModelId = opts?.model ?? 'sensevoice'): LocalStt {
  let mine = instances.get(app)
  if (!mine) instances.set(app, (mine = new Map()))
  let s = mine.get(id)
  if (!s) mine.set(id, (s = new LocalStt(app.options.dataDir, { ...opts, model: id })))
  return s
}

/** Cancels any active local-dictation downloads when the app shuts down. */
export function stopLocalStt(app: App): void {
  const mine = instances.get(app)
  if (!mine) return
  for (const s of mine.values()) s.cancel()
}
