import { linkLabels } from '../util.ts'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Db } from '../db.ts'
import type { ProviderService } from '../providers/service.ts'
import type { Budget } from './budget.ts'
import { imageCostUsd, speechCostUsd, transcribeCostUsd } from '../providers/side-prices.ts'
import { errorMessage } from '../providers/http.ts'
import { UserError } from '../util.ts'
import { AppSwapped, guardLaunch } from '../tools/app-launch.ts'
import { isLocalModel, type LocalModelId, type LocalStt } from './local-stt.ts'
import { isLoopbackUrl } from './side-providers.ts'
import { language, language as faroLanguage, say } from '../i18n/index.ts'

/*
 * Voice and images. Every capability can run on a cloud provider the person already connected, on any
 * OpenAI-compatible server running locally (whisper.cpp, speaches, Kokoro-FastAPI, LocalAI…), or — for
 * voice — entirely on the Mac: on-device speech recognition (native/voice/faro-voice) and the built-in
 * voices of `say`. Faro picks a sensible default from what is available, so voice works with no setup.
 * SenseVoice (services/local-stt.ts) dictates on the Mac too, but only once she installed it and switched it on:
 * it does not understand Spanish, so the automatic choice never is it.
 */

export const STT_ENGINES = ['groq', 'venice', 'openai', 'local', 'mac', 'sensevoice', 'parakeet'] as const
export const STT_LANGUAGES = ['auto', 'es', 'en'] as const
export const TTS_ENGINES = ['venice', 'openai', 'groq', 'local', 'mac'] as const
export type SttEngine = (typeof STT_ENGINES)[number]
export type SttLanguage = (typeof STT_LANGUAGES)[number]
export type TtsEngine = (typeof TTS_ENGINES)[number]
export type ImageEngine = 'venice' | 'openai' | 'local'

export interface VoiceSettings {
  stt: { engine: SttEngine | 'auto'; model?: string; url?: string; language?: string }
  tts: { engine: TtsEngine | 'auto'; model?: string; voice?: string; url?: string }
  /** Reply out loud when the person spoke. */
  autoSpeak: boolean
}

export interface ImageSettings {
  engine: ImageEngine | 'auto'
  model?: string
  url?: string
}

/**
 * Groq's voice is Orpheus (console.groq.com/docs/text-to-speech, …/text-to-speech/orpheus): of Faro's languages it
 * speaks English only (its other model is Saudi Arabic), with these six voices, answers WAV and nothing else, and
 * takes 200 characters a request, ten requests a minute (console.groq.com/docs/rate-limits). A reply is sent a few
 * sentences at a time and its parts joined; what would not fit in a minute's requests is not read.
 */
export const GROQ_TTS = { model: 'canopylabs/orpheus-v1-english', voices: ['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy'], maxChars: 200, maxRequests: 10 } as const

const STT_DEFAULT: Record<string, string> = { groq: 'whisper-large-v3-turbo', venice: 'openai/whisper-large-v3', openai: 'gpt-4o-mini-transcribe', local: 'whisper-1' }
const TTS_BY_LANG: Record<'es' | 'en', Record<string, { model: string; voice: string }>> = {
  es: {
    venice: { model: 'tts-kokoro', voice: 'ef_dora' },
    openai: { model: 'gpt-4o-mini-tts', voice: 'coral' },
    local: { model: 'kokoro', voice: 'ef_dora' },
    mac: { model: 'say', voice: 'Mónica' },
  },
  en: {
    venice: { model: 'tts-kokoro', voice: 'af_heart' },
    openai: { model: 'gpt-4o-mini-tts', voice: 'coral' },
    groq: { model: GROQ_TTS.model, voice: 'hannah' },
    local: { model: 'kokoro', voice: 'af_heart' },
    mac: { model: 'say', voice: 'Samantha' },
  },
}
/**
 * Each language's default voice (06 §6 M11); a voice she chose is never changed. An engine with no line here does
 * not speak that language, and is neither offered nor used in it.
 */
const ttsDefault = () => TTS_BY_LANG[language().lang]
const IMAGE_DEFAULT: Record<string, string> = { venice: 'venice-sd35', openai: 'gpt-image-1', local: 'sd' }

/**
 * The pixels asked for an aspect. OpenAI's image models take only 1024x1024, 1024x1536 and 1536x1024: anything
 * else (the 768-side sizes Venice and local servers take) is refused with a 400.
 */
export function imageSize(engine: string, aspect: 'square' | 'portrait' | 'landscape'): [number, number] {
  if (aspect === 'square') return [1024, 1024]
  if (engine === 'openai') return aspect === 'portrait' ? [1024, 1536] : [1536, 1024]
  return aspect === 'portrait' ? [768, 1024] : [1024, 768]
}

/** A helper built in native/<sub>/bin: next to the server in the app, in the repo in development, or where FARO_<NAME> says. */
export function nativeBin(name: string, sub: string): string | undefined {
  const candidates = [
    process.env[`FARO_${name.toUpperCase().replace('-', '_')}`],
    resolve(import.meta.dirname, `../../../native/${sub}/bin/${name}`),
    resolve(import.meta.dirname, `../../native/${sub}/bin/${name}`),
    resolve(import.meta.dirname, `../../bin/${name}`),
  ].filter(Boolean) as string[]
  return candidates.find((p) => existsSync(p))
}

/** `say` reads the text from stdin, so a reply can never be taken as an option (-o, -f…). */
function sayToFile(voice: string | undefined, file: string, text: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const args = [...(voice ? ['-v', voice] : []), '--file-format=m4af', '--data-format=aac', '-o', file, '-f', '-']
    const child = spawn('/usr/bin/say', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise()
      else reject(new Error(err.trim() || `say salió con ${code}`))
    })
    child.stdin.end(text)
  })
}

function run(bin: string, args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    // The voice helper lives inside Faro.app: it is not started from a copy put in its place.
    try {
      guardLaunch(bin)
    } catch (e) {
      return reject(e)
    }
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error((stderr || stdout || error.message).trim()))
      resolvePromise(stdout)
    })
  })
}

/** A text in pieces of at most `max` characters: cut after a sentence where one ends in time, else between words. */
export function pieces(text: string, max: number): string[] {
  const out: string[] = []
  let rest = text.trim()
  while (rest.length > max) {
    const head = rest.slice(0, max)
    const sentence = Math.max(...['. ', '! ', '? ', '… ', '\n'].map((end) => head.lastIndexOf(end)))
    const at = sentence > 0 ? sentence + 1 : head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : max
    out.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) out.push(rest)
  return out
}

/** The format and the samples of a WAV file. A streamed one leaves the size of its samples open: they run to the end. */
function wavParts(file: Buffer): { fmt: Buffer; data: Buffer } | undefined {
  if (file.length < 12 || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') return undefined
  let fmt: Buffer | undefined
  for (let at = 12; at + 8 <= file.length; ) {
    const id = file.toString('latin1', at, at + 4)
    const size = file.readUInt32LE(at + 4)
    const end = id === 'data' && (size === 0 || at + 8 + size > file.length) ? file.length : at + 8 + size
    if (id === 'fmt ') fmt = file.subarray(at + 8, end)
    if (id === 'data') return fmt ? { fmt, data: file.subarray(at + 8, end) } : undefined
    at = end + (size & 1)
  }
  return undefined
}

/** Several WAV files of one format as a single file: the first one's format, everyone's samples, in order. */
export function joinWav(files: Buffer[]): Buffer {
  const parts = files.map(wavParts)
  const first = parts[0]
  if (!first || parts.some((p) => !p || !p.fmt.equals(first.fmt))) throw new UserError(say('media.elMotorDeVozNoDevolvioAudio'), 502)
  const data = Buffer.concat(parts.map((p) => p!.data))
  const head = Buffer.alloc(20)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(4 + 8 + first.fmt.length + 8 + data.length, 4)
  head.write('WAVEfmt ', 8, 'latin1')
  head.writeUInt32LE(first.fmt.length, 16)
  const tail = Buffer.alloc(8)
  tail.write('data', 0, 'latin1')
  tail.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, first.fmt, tail, data])
}

/** What dictation, voice and images run on; null where nothing can. */
export interface Engines {
  stt: SttEngine | null
  tts: TtsEngine | null
  image: ImageEngine | null
}

/**
 * What an engine heard, when it heard words. A breath, a tap on the phone or a room's noise comes back from some
 * engines as a lone «.» or «…» (SenseVoice punctuates silence): that is nothing said, and the chat sends what was
 * said the moment it is transcribed. Two such «.» once went out as messages and started a turn each.
 */
export function spoken(text: string): string {
  const said = text.trim()
  return /[\p{L}\p{N}]/u.test(said) ? said : ''
}

export class Media {
  private db: Db
  private providers: ProviderService
  /** Dictation with a model she installed on this Mac, where there is one to ask (services/local-stt.ts). */
  private onMac?: (model: LocalModelId) => Pick<LocalStt, 'ready' | 'transcribe'>

  constructor(db: Db, providers: ProviderService, onMac?: (model: LocalModelId) => Pick<LocalStt, 'ready' | 'transcribe'>) {
    this.db = db
    this.providers = providers
    this.onMac = onMac
  }

  /** A paid call is written down against her caps (services/budget.ts record); it never makes the call fail. */
  private spent(call: Parameters<Budget['record']>[0]) {
    try {
      this.providers.budget.record(call)
    } catch {}
  }

  /** `also`: a provider taken as connected, to see what connecting it would change (engines). */
  private has(provider: string, also?: string) {
    if (provider === also) return true
    const p = this.providers.list().find((x) => x.id === provider)
    return !!p?.enabled && !!p.configured
  }

  /**
   * Answering out loud when she sends a voice note is hers to switch on, and off until she does: a voice note does
   * not ask for a spoken answer. It has a key of its own: the «true» the old default left inside `voice` whenever
   * an engine was chosen was never her choice.
   */
  voice(): VoiceSettings {
    const v = this.db.setting<VoiceSettings>('voice', { stt: { engine: 'auto' }, tts: { engine: 'auto' }, autoSpeak: false })
    return { ...v, autoSpeak: this.db.setting<boolean>('voice.speakBack', false) === true }
  }

  setVoice(patch: Partial<VoiceSettings>) {
    const { autoSpeak: _was, ...v } = this.voice()
    const { autoSpeak, ...rest } = patch
    if (autoSpeak !== undefined) this.db.setSetting('voice.speakBack', autoSpeak === true)
    this.db.setSetting('voice', { ...v, ...rest, stt: { ...v.stt, ...(rest.stt ?? {}) }, tts: { ...v.tts, ...(rest.tts ?? {}) } })
  }

  /** Her choice of dictation engine. A model is one engine's: another engine starts with its own. */
  chooseStt(engine: SttEngine | 'auto') {
    if (this.voice().stt.engine !== engine) this.setVoice({ stt: { engine, model: undefined } })
  }

  /** Dictation language: 'auto' lets Whisper detect ES/EN per utterance; 'es'/'en' forces one language. */
  sttLanguage(): SttLanguage {
    const raw = (this.voice().stt.language ?? 'auto').trim().toLowerCase()
    return raw === 'es' || raw === 'en' ? raw : 'auto'
  }

  chooseSttLanguage(lang: SttLanguage) {
    const next = lang === 'es' || lang === 'en' ? lang : undefined
    if ((this.voice().stt.language ?? undefined) !== next) this.setVoice({ stt: { ...this.voice().stt, language: next } })
  }

  /**
   * Her choice of voice: the engine, or a voice or a model of the engine that speaks now. A voice and a model are one
   * engine's, so another engine starts with its own, and choosing one of them while the engine was left on automatic
   * fixes the engine it was chosen for (connecting another provider later must not send «Mónica» to it).
   */
  chooseTts(choice: { engine: TtsEngine | 'auto' } | { voice: string } | { model: string }) {
    const tts = this.voice().tts
    if ('engine' in choice) {
      if (tts.engine !== choice.engine) this.setVoice({ tts: { engine: choice.engine, voice: undefined, model: undefined } })
      return
    }
    const [field, value] = Object.entries(choice)[0] as ['voice' | 'model', string]
    if ((tts[field] ?? '') === value) return
    // Going back to the engine's own voice or model fixes nothing.
    this.setVoice({ tts: { engine: value ? (this.ttsEngine() ?? tts.engine) : tts.engine, [field]: value || undefined } })
  }

  images(): ImageSettings {
    return this.db.setting<ImageSettings>('images', { engine: 'auto' })
  }

  private sttAuto(also?: string): SttEngine | null {
    for (const e of ['groq', 'venice', 'openai'] as const) if (this.has(e, also)) return e
    return nativeBin('faro-voice', 'voice') ? 'mac' : null
  }

  private sttEngine(): SttEngine {
    const chosen = this.voice().stt.engine
    const engine = chosen !== 'auto' ? chosen : this.sttAuto()
    if (!engine) throw new UserError(say('media.paraDictarPorVozConectaGroq'), 412)
    return engine
  }

  /**
   * The automatic voice never is Groq's: its limits (GROQ_TTS) suit a short reply she asked to hear that way, not
   * every reply. And an engine she chose that does not speak Faro's language now gives way to the automatic one.
   */
  private ttsEngine(also?: string): TtsEngine | null {
    const chosen = this.voice().tts.engine
    if (chosen !== 'auto' && ttsDefault()[chosen]) return chosen
    for (const e of ['venice', 'openai'] as const) if (this.has(e, also)) return e
    return process.platform === 'darwin' ? 'mac' : null
  }

  private imageAuto(also?: string): ImageEngine | null {
    for (const e of ['venice', 'openai'] as const) if (this.has(e, also)) return e
    return this.images().url ? 'local' : null
  }

  private imageEngine(): ImageEngine {
    const chosen = this.images().engine
    const engine = chosen !== 'auto' ? chosen : this.imageAuto()
    if (!engine) throw new UserError(say('media.paraCrearImagenesConecta'), 412)
    return engine
  }

  /** What each capability runs on now, or would with `also` connected (what connecting a provider changes). */
  engines(also?: string): Engines {
    const stt = this.voice().stt.engine
    const image = this.images().engine
    return { stt: stt !== 'auto' ? stt : this.sttAuto(also), tts: this.ttsEngine(also), image: image !== 'auto' ? image : this.imageAuto(also) }
  }

  /** The dictation engines that have what they need now: a connected provider, a server's address, this Mac, or the model she installed on it. */
  sttChoices(): SttEngine[] {
    const url = this.voice().stt.url
    return STT_ENGINES.filter((e) => (isLocalModel(e) ? this.onMac?.(e).ready() === true : e === 'mac' ? !!nativeBin('faro-voice', 'voice') : e === 'local' ? !!url : this.has(e)))
  }

  /** The same for the voice, and only the ones that speak Faro's language. */
  ttsChoices(): TtsEngine[] {
    const url = this.voice().tts.url
    return TTS_ENGINES.filter((e) => !!ttsDefault()[e] && (e === 'mac' ? process.platform === 'darwin' : e === 'local' ? !!url : this.has(e)))
  }

  /** Connected providers whose voice does not speak Faro's language (Groq's, in Spanish): said, never offered. */
  ttsMute(): TtsEngine[] {
    return TTS_ENGINES.filter((e) => !ttsDefault()[e] && this.has(e))
  }

  /** The model and the voice in use: hers when she chose them for this engine, else the engine's own. */
  ttsNow(): { engine: TtsEngine; model: string; voice: string } | null {
    const engine = this.ttsEngine()
    if (!engine) return null
    const s = this.voice().tts
    const d = ttsDefault()[engine]!
    return { engine, model: (s.engine === engine && s.model) || d.model, voice: (s.engine === engine && s.voice) || d.voice }
  }

  /** The dictation engine and model in use. */
  sttNow(): { engine: SttEngine; model: string } | null {
    const s = this.voice().stt
    const engine = s.engine !== 'auto' ? s.engine : this.sttAuto()
    return engine ? { engine, model: engine === 'mac' || isLocalModel(engine) ? '' : s.model || STT_DEFAULT[engine]! } : null
  }

  private async endpoint(engine: 'groq' | 'venice' | 'openai' | 'local', localUrl?: string) {
    if (engine === 'local') {
      if (!localUrl) throw new UserError(say('media.faltaLaDireccionDelServidor'))
      return { base: localUrl.replace(/\/$/, ''), key: undefined as string | undefined }
    }
    const cfg = await this.providers.config(engine)
    return { base: cfg.baseUrl.replace(/\/$/, ''), key: cfg.apiKey }
  }

  /**
   * Speech to text. Audio is WAV from the apps; cloud engines accept it as-is. `onDevice`: the words are for an
   * incognito chat or an agent on a local model, so they never go to a cloud engine (services/side-providers.ts):
   * the Mac's own dictation, the model she installed on it, or a speech server on this Mac, or none.
   */
  async transcribe(audio: Buffer, mime = 'audio/wav', language?: string, opts: { onDevice?: boolean } = {}): Promise<string> {
    return spoken(await this.hear(audio, mime, language, opts))
  }

  private async hear(audio: Buffer, mime: string, language: string | undefined, opts: { onDevice?: boolean }): Promise<string> {
    const s = this.voice().stt
    let engine = this.sttEngine()
    if (opts.onDevice && !(engine === 'mac' || isLocalModel(engine) || (engine === 'local' && isLoopbackUrl(s.url)))) {
      if (!nativeBin('faro-voice', 'voice')) throw new UserError(say('media.enEstaConversacionElDictado'), 412)
      engine = 'mac'
    }
    // A model on her Mac hears the languages it knows by itself. Chosen and no longer installed, it says so: the words she
    // wanted kept on her Mac do not go to another engine instead.
    if (isLocalModel(engine)) {
      if (!this.onMac) throw new UserError(say('media.dictadoLocalSinInstalar'), 412)
      const isWav = mime.includes('wav') || (audio.length >= 12 && audio.subarray(0, 4).toString('ascii') === 'RIFF' && audio.subarray(8, 12).toString('ascii') === 'WAVE')
      if (!isWav) throw new UserError(say('media.noPudeTranscribir', { errorMessage: 'WAV requerido para dictado local' }), 415)
      return (await this.onMac(engine).transcribe(audio)).text
    }
    // Apple's on-device dictation requires a concrete locale tag; cloud/Whisper engines auto-detect when set to 'auto'
    // so bilingual speakers (ES/EN) are never force-translated into the UI language.
    const explicitLang = (language ?? (s.language && s.language !== 'auto' ? s.language : undefined))?.trim().toLowerCase()
    const lang = (explicitLang || faroLanguage().lang).slice(0, 2)
    if (engine === 'mac') {
      const bin = nativeBin('faro-voice', 'voice')
      if (!bin) throw new UserError(say('media.elReconocimientoDeVozDeLaMac'))
      // Check the exact language before passing audio to the helper, including an older installed helper.
      // The native request also enforces this, so a capability change cannot enable a remote fallback.
      const herLocale = faroLanguage().locale
      const tag = herLocale.startsWith(`${lang}-`) ? herLocale : lang === 'en' ? 'en-US' : `${lang}-${lang === 'es' ? 'ES' : lang.toUpperCase()}`
      let readiness: any
      try { readiness = JSON.parse(await run(bin, ['status', '--locale', tag])) }
      catch (e) { throw e instanceof AppSwapped ? e : new UserError(say('media.localRecognitionUnavailable'), 412) }
      if (readiness?.onDevice !== true) throw new UserError(say('media.localRecognitionUnavailable'), 412)
      const dir = mkdtempSync(join(tmpdir(), 'faro-stt-'))
      const file = join(dir, mime.includes('wav') ? 'audio.wav' : 'audio.m4a')
      try {
        writeFileSync(file, audio)
        const out = JSON.parse(await run(bin, ['transcribe', '--file', file, '--locale', tag]))
        if (out.error) throw new UserError(out.error)
        if (out.onDevice !== true) throw new UserError(say('media.localRecognitionUnverified'), 412)
        return String(out.text ?? '').trim()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const { base, key } = await this.endpoint(engine, s.url)
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), mime.includes('wav') ? 'audio.wav' : mime.includes('mp4') || mime.includes('m4a') ? 'audio.m4a' : 'audio.webm')
    form.append('model', s.model || STT_DEFAULT[engine]!)
    if (explicitLang && explicitLang !== 'auto') form.append('language', explicitLang.slice(0, 2))
    form.append('temperature', '0')
    form.append('response_format', 'json')
    const res = await fetch(`${base}/audio/transcriptions`, { method: 'POST', headers: key ? { authorization: `Bearer ${key}` } : {}, body: form, signal: AbortSignal.timeout(90_000) })
    const body: any = await res.json().catch(() => ({}))
    if (!res.ok) throw new UserError(say('media.noPudeTranscribir', { errorMessage: errorMessage(body, `HTTP ${res.status}`) }), 502)
    const sttModel = s.model || STT_DEFAULT[engine]!
    this.spent({ provider: engine, model: sttModel, purpose: 'voice', costUsd: transcribeCostUsd(engine, sttModel, audio.length, mime.includes('wav')) })
    return String(body.text ?? '').trim()
  }

  /** Text to speech; returns playable audio. `onDevice`: read with the Mac's own voices (see transcribe). */
  async speak(text: string, opts: { onDevice?: boolean } = {}): Promise<{ data: Buffer; mime: string }> {
    // The existing spoken length applies after cleaning, without rescanning malformed link prefixes.
    const clean = linkLabels(text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_`#>|]/g, ''))
      .replace(/https?:\/\/\S+/g, '')
      .slice(0, 3500)
      .trim()
    if (!clean) throw new UserError(say('media.noHayTextoParaLeer'))
    const s = this.voice().tts
    let engine = this.ttsEngine() ?? 'mac'
    if (opts.onDevice && !(engine === 'mac' || (engine === 'local' && isLoopbackUrl(s.url)))) engine = 'mac'
    if (engine === 'mac') {
      const dir = mkdtempSync(join(tmpdir(), 'faro-tts-'))
      const file = join(dir, 'speech.m4a')
      try {
        const voice = s.engine === 'mac' && s.voice ? s.voice : ttsDefault().mac!.voice
        await sayToFile(voice, file, clean).catch(() => sayToFile(undefined, file, clean))
        return { data: readFileSync(file), mime: 'audio/mp4' }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const { base, key } = await this.endpoint(engine, s.url)
    const d = ttsDefault()[engine]!
    const request = async (input: string, format: 'mp3' | 'wav') => {
      const res = await fetch(`${base}/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: (s.engine === engine && s.model) || d.model, voice: (s.engine === engine && s.voice) || d.voice, input, response_format: format }),
        signal: AbortSignal.timeout(90_000),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new UserError(say('media.noPudeGenerarLaVoz', { errorMessage: errorMessage(body, `HTTP ${res.status}`) }), 502)
      }
      const out = { data: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('content-type') ?? 'audio/mpeg' }
      const ttsModel = (s.engine === engine && s.model) || d.model
      this.spent({ provider: engine, model: ttsModel, purpose: 'voice', costUsd: speechCostUsd(engine, ttsModel, input.length) })
      return out
    }
    if (engine !== 'groq') return request(clean, 'mp3')
    // One after another: in order, and never more at once than Groq takes in a minute (GROQ_TTS).
    const parts: Buffer[] = []
    for (const piece of pieces(clean, GROQ_TTS.maxChars).slice(0, GROQ_TTS.maxRequests)) parts.push((await request(piece, 'wav')).data)
    return { data: joinWav(parts), mime: 'audio/wav' }
  }

  /** Text to image; returns the image bytes. */
  async generateImage(prompt: string, aspect: 'square' | 'portrait' | 'landscape' = 'square', by: { agentId?: string; alone?: boolean } = {}): Promise<{ data: Buffer; mime: string; engine: string }> {
    const engine = this.imageEngine()
    const s = this.images()
    const model = (s.engine === engine && s.model) || IMAGE_DEFAULT[engine]!
    const dims = imageSize(engine, aspect)
    if (engine === 'venice') {
      const { base, key } = await this.endpoint('venice')
      const res = await fetch(`${base}/image/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, prompt: prompt.slice(0, 1400), width: dims[0], height: dims[1], format: 'webp', safe_mode: true, hide_watermark: true }),
        signal: AbortSignal.timeout(180_000),
      })
      const body: any = await res.json().catch(() => ({}))
      if (!res.ok || !body.images?.[0]) throw new UserError(say('media.noPudeCrearLaImagen', { errorMessage: errorMessage(body, `HTTP ${res.status}`) }), 502)
      this.spent({ provider: 'venice', model, purpose: 'image', costUsd: imageCostUsd('venice', dims[0]!, dims[1]!), ...by })
      return { data: Buffer.from(body.images[0], 'base64'), mime: 'image/webp', engine: `venice/${model}` }
    }
    const { base, key } = await this.endpoint(engine, s.url)
    const res = await fetch(`${base}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, prompt, size: `${dims[0]}x${dims[1]}`, n: 1, ...(engine === 'local' ? { response_format: 'b64_json' } : {}) }),
      signal: AbortSignal.timeout(180_000),
    })
    const body: any = await res.json().catch(() => ({}))
    const b64 = body.data?.[0]?.b64_json
    if (!res.ok || !b64) throw new UserError(say('media.noPudeCrearLaImagen', { errorMessage: errorMessage(body, `HTTP ${res.status}`) }), 502)
    this.spent({ provider: engine, model, purpose: 'image', costUsd: imageCostUsd(engine, dims[0]!, dims[1]!, body.usage), ...by })
    return { data: Buffer.from(b64, 'base64'), mime: 'image/png', engine: `${engine}/${model}` }
  }
}
