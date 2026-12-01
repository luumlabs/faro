import type { App } from '../app.ts'
import type { Principal } from '../api/auth.ts'
import { bus } from '../bus.ts'
import { DEFAULT_AUTONOMY } from '../gate/policy.ts'
import { ALERT_LEVELS } from '../services/basics.ts'
import { isLocalModel, localStt } from '../services/local-stt.ts'
import { LOCAL_EMBEDDINGS_SETTING, localEmbeddings, modelSize, type LocalEmbeddingsStatus } from '../services/local-embeddings.ts'
import { GROQ_TTS, STT_ENGINES, STT_LANGUAGES, TTS_ENGINES, type SttEngine, type SttLanguage, type TtsEngine } from '../services/media.ts'
import { REASONING_LEVELS } from '../../../shared/model-policy.ts'
import type { Reasoning } from '../agents/agents.ts'
import { availabilityMode, displayAwakeEnabled } from '../services/availability.ts'
import { reconcileProactive } from '../services/proactivity.ts'
import { validTime, type QuietHours } from '../services/rhythm.ts'
import { isLang, LANGS, language, say, setLanguage } from '../i18n/index.ts'
import { UserError, now, parseJson } from '../util.ts'
import { forgetRelief } from '../agents/relief.ts'
import { ALONE_DAILY_USD } from '../services/budget.ts'
import { CODES_SETTING } from '../services/codes.ts'

/*
 * One registry for the settings a person or the agent may read or change (docs/roadmap.md, Fase 4): what each one
 * is, where it is kept, which values it takes, and WHO may change it. Ajustes (PATCH /api/settings) and the agent's
 * faro_configure both go through applySetting, so a setting has one rule and one history whoever changes it.
 *
 * Who may change a setting:
 *   'chat'    — the agent may, when she asks for it in conversation.
 *   'confirm' — hers to change in Ajustes (Mac or iPhone). The agent may only propose it: until there is a
 *               confirmation step, the agent cannot change it and says so.
 *   'mac'     — only the Mac app (never a phone, never the agent).
 *   'proof'   — needs the strong proof (Touch ID / Face ID); never through the agent.
 * What a paired phone may change is a second, narrower question (`fromPhone`): the Mac's own switches (working
 * while locked, a screen that never sleeps, who reads her memory) are switched on at the Mac.
 * Anything that loosens security or privacy is not 'chat'. A setting that is harmless one way and loosening the
 * other says so with `whoFor` (turning proactivity off is the chat's; turning it to automatic is not).
 *
 * Validation here is, rule for rule, what PATCH /api/settings did by hand: the same values accepted, the same ones
 * ignored, the same side effects, in the same order.
 */

export type Who = 'chat' | 'confirm' | 'mac' | 'proof'

export type SettingOrigin =
  | { by: 'api'; who: Principal }
  | { by: 'agent'; agentId: string; conversationId: string; messageId: string }

export type RefusalReason = 'unknown' | 'invalid' | 'who' | 'route'

/** A change that was not made, and why: the API answers with the message, the agent's tool with its own sentence. */
export class SettingRefused extends UserError {
  readonly reason: RefusalReason
  readonly name: string
  /** For 'who': the kind of permission the change would have needed. */
  readonly who?: Who

  constructor(reason: RefusalReason, name: string, message: string, status: number, who?: Who) {
    super(message, status)
    this.reason = reason
    this.name = name
    this.who = who
  }
}

const INVALID = Symbol('invalid')
type Invalid = typeof INVALID

export interface SettingEntry<T = any> {
  /** The public name: the key in GET/PATCH /api/settings and what the agent names. */
  name: string
  /** Where it is kept (keys of the `settings` table). */
  keys: readonly string[]
  type: 'enum' | 'number' | 'boolean' | 'string' | 'json'
  /** The values an enum takes. */
  options?: readonly string[]
  default: T
  /** One line for the model. */
  description: string
  who: Who
  /** A change to `next` that needs more than `who` (it loosens something). */
  whoFor?: (next: T, old: T) => Who
  /**
   * What a change to `next` needs when it comes from a paired phone: nothing, or the Mac app (the Mac's own
   * switches). Face ID is for her money and her Cofre, which are not settings. The Mac app is never asked; the agent
   * has `who` and `whoFor`.
   */
  fromPhone?: (next: T, old: T) => 'free' | 'mac'
  /** It has its own route with its own proof: read here, never changed here. */
  route?: string
  /**
   * Where in the app she changes it herself, as the app writes it in her language («Ajustes › Esta Mac › …»): what the
   * agent tells her when the change is not the chat's, instead of sending her to look for it. With `asked`, one of
   * its values that the chat could not set: the place where she makes that value possible, when there is one.
   */
  where?: (app: App, asked?: unknown) => string | undefined
  /** It says something about her: the history keeps that it changed, not the values. */
  personal?: boolean
  /** Another entry saved together with this one (one write, one event), when both come in the same change. */
  joins?: string
  read(app: App): T
  /** The value as it will be saved, INVALID when PATCH ignored it; throws what PATCH threw. */
  normalize(value: unknown, app: App): T | Invalid
  /**
   * What it comes to right now, when the value alone does not say: the engine behind «auto», the ones that could be
   * chosen. A few words for the agent (faro_status, and faro_configure when a value will not do).
   */
  now?(app: App): string
  /**
   * A check that has to ask outside (a provider's list of models), made by whoever can wait for it before the change
   * (tools/self.ts): the sentence for the agent when the value will not do, undefined when it will.
   */
  verify?(app: App, value: unknown): Promise<string | undefined>
  /** Saves it with the side effects PATCH had. `joined` is the normalized value of `joins`, when it came too. */
  write(app: App, value: T, joined?: unknown): void
  /** Other entries this change can move (their history is written too). */
  affects?: readonly string[]
}

const oneOf = <T extends string>(options: readonly T[]) => (value: unknown): T | Invalid => (options.includes(value as T) ? (value as T) : INVALID)
const bool = (value: unknown): boolean | Invalid => (typeof value === 'boolean' ? value : INVALID)
const text = (max: number) => (value: unknown): string | Invalid => (typeof value === 'string' ? value.slice(0, max) : INVALID)
const atLeast = (min: number, round = false) => (value: unknown): number | Invalid =>
  Number.isFinite(value) ? Math.max(min, round ? Math.round(value as number) : (value as number)) : INVALID
const readOnly = (): Invalid => INVALID
const never = () => undefined

/**
 * Staying awake and keeping the display on are one decision for the Mac app (it follows `power.config`): saved
 * together and announced once, and the display only ever stays on in «always».
 */
function writePower(app: App, patch: { keepAwake?: 'working' | 'always'; keepDisplayAwake?: boolean }) {
  const mode = patch.keepAwake ?? availabilityMode(app)
  const display = mode === 'always' && (patch.keepDisplayAwake ?? displayAwakeEnabled(app))
  if (mode === availabilityMode(app) && display === displayAwakeEnabled(app)) return
  app.db.setSetting('power.keepAwake', mode)
  app.db.setSetting('power.keepDisplayAwake', display)
  bus.publish({ type: 'power.config', keepAwake: mode, keepDisplayAwake: display })
  bus.publish({ type: 'settings.updated' })
}

const entry = <T>(e: SettingEntry<T>): SettingEntry<T> => e

/** How search by meaning on this Mac stands, in a few words for the agent (in Spanish, like everything the model reads). */
function localEmbeddingsNow(s: LocalEmbeddingsStatus): string {
  if (s.state === 'unsupported') return 'Ahora: no disponible en esta Mac (necesita Apple Silicon).'
  if (s.state === 'downloading') return `Ahora: descargándose${s.installing ? ` (${Math.floor((100 * s.installing.received) / Math.max(1, s.installing.total))} %)` : ''}.`
  if (s.state === 'checking') return 'Ahora: comprobando el modelo antes de usarlo.'
  if (s.state === 'failed') return `Ahora: falló${s.error ? ` (${s.error})` : ''}; volver a activarlo lo reintenta.`
  if (s.state === 'ready') return s.inUse ? 'Ahora: lista y en uso.' : 'Ahora: lista, pero busca por significado el proveedor de tu agente principal.'
  // Off with nothing on the Mac: the value says it all.
  return s.installed ? 'Ahora: apagada; el modelo sigue en la Mac.' : ''
}

/** «groq/openai/gpt-oss-120b» → the provider and its model (whose own id may have slashes); «groq» alone, no model. */
function modelChoice(said: string): { provider: string; model: string } | undefined {
  const text = said.trim()
  const cut = text.indexOf('/')
  const provider = (cut < 0 ? text : text.slice(0, cut)).toLowerCase()
  return provider ? { provider, model: cut < 0 ? '' : text.slice(cut + 1).trim() } : undefined
}

/** The providers she connected and left switched on: the ones a model can be chosen from. */
function thinkable(app: App): string[] {
  return app.providers.list().filter((p) => p.enabled && p.configured).map((p) => p.id)
}

/**
 * In the order PATCH applied them: a later key can undo an earlier one (choosing a level drops the exact number of
 * alerts sent in the same request).
 */
export const SETTINGS: readonly SettingEntry[] = [
  entry<string>({
    name: 'proactivity',
    keys: ['proactivity'],
    type: 'enum',
    options: ['off', 'observe', 'auto'],
    default: 'observe',
    description: 'Iniciativa propia de Faro: off (ninguna), observe (propone y pregunta) o auto (actúa por su cuenta; pasar a auto lo decide ella en Ajustes).',
    who: 'chat',
    // Acting on its own initiative is more than she had allowed: hers to switch on.
    whoFor: (next) => (next === 'auto' ? 'confirm' : 'chat'),
    read: (app) => app.db.setting('proactivity', 'observe'),
    normalize: oneOf(['off', 'observe', 'auto']),
    write: (app, v) => {
      app.db.setSetting('proactivity', v)
      // Follow-ups scheduled under the old mode are checked against the new one at once (services/proactivity.ts).
      reconcileProactive(app)
    },
  }),
  entry<number>({
    name: 'attentionMaxPerDay',
    keys: ['attention.maxAlertsPerDay'],
    type: 'number',
    default: ALERT_LEVELS.normal,
    description: 'Avisos por iniciativa propia al día (número exacto; gana a notificationsLevel).',
    who: 'chat',
    read: (app) => app.notifications.budget(),
    normalize: atLeast(0, true),
    write: (app, v) => app.db.setSetting('attention.maxAlertsPerDay', v),
  }),
  entry<number>({
    name: 'aloneDailyUsd',
    keys: ['proactivity.dailyUsd'],
    type: 'number',
    default: ALONE_DAILY_USD,
    description: 'Dólares al día que Faro puede gastar en lo que hace por su cuenta, sin ella (0 = sin tope).',
    // Money: raising it lets Faro spend more without her; she says yes to the change.
    who: 'confirm',
    read: (app) => app.db.setting('proactivity.dailyUsd', ALONE_DAILY_USD),
    normalize: atLeast(0),
    write: (app, v) => app.db.setSetting('proactivity.dailyUsd', v),
  }),
  entry<string>({
    name: 'notificationsLevel',
    keys: ['notifications.level'],
    type: 'enum',
    options: Object.keys(ALERT_LEVELS),
    default: 'normal',
    description: 'Avisos por iniciativa propia al día: pocos (2), normal (4) o muchos (8).',
    who: 'chat',
    affects: ['attentionMaxPerDay'],
    read: (app) => app.notifications.level(),
    normalize: (v) => (Object.hasOwn(ALERT_LEVELS, v as PropertyKey) ? (v as string) : INVALID),
    write: (app, v) => {
      app.db.setSetting('notifications.level', v)
      // Choosing "Pocos / Normal / Muchos" replaces any exact number set before.
      app.db.run("DELETE FROM settings WHERE key = 'attention.maxAlertsPerDay'")
    },
  }),
  entry<string>({
    name: 'quietHours',
    keys: ['rhythm.quiet'],
    type: 'string',
    default: 'auto',
    description: 'Las horas en que no la interrumpo (duerme): «23:00-07:30» (de–a, en 24 h), o «auto» para aprenderlas yo de su ritmo.',
    who: 'chat',
    read: (app) => {
      const q = app.db.setting<QuietHours | null>('rhythm.quiet', null)
      return q && validTime(q.start) && validTime(q.end) ? `${q.start}-${q.end}` : 'auto'
    },
    // «23:00-07:30», «23.00 a 7:30», «23h00–07h30»: two times of the day, different from each other.
    normalize: (v) => {
      if (typeof v !== 'string') return INVALID
      const said = v.trim().toLowerCase()
      if (!said || said === 'auto') return 'auto'
      const m = /^(\d{1,2})[:.h](\d{2})\s*(?:-|–|—|a|to|hasta)\s*(\d{1,2})[:.h](\d{2})$/.exec(said)
      if (!m) return INVALID
      const [start, end] = [`${m[1]!.padStart(2, '0')}:${m[2]}`, `${m[3]!.padStart(2, '0')}:${m[4]}`]
      return validTime(start) && validTime(end) && start !== end ? `${start}-${end}` : INVALID
    },
    // What she set by hand wins over what Faro learned (services/rhythm.ts); «auto» gives it back to her rhythm.
    write: (app, v) => {
      if (v === 'auto') app.db.run("DELETE FROM settings WHERE key = 'rhythm.quiet'")
      else app.db.setSetting('rhythm.quiet', { start: v.slice(0, 5), end: v.slice(6) })
    },
  }),
  entry<unknown>({
    name: 'memoryModel',
    keys: ['memory.model'],
    type: 'json',
    default: null,
    description: 'Modelo que hace el trabajo de memoria ({provider, model}; null = el del agente principal).',
    // Which provider reads her conversations to remember them: privacy, hers to choose.
    who: 'confirm',
    // Chosen at the Mac. Going back to the main agent's model (null) sends them nowhere new: free.
    fromPhone: (next) => (next === null ? 'free' : 'mac'),
    read: (app) => app.db.setting('memory.model', null),
    normalize: (v) => {
      if (v === null) return null
      if (!v || typeof v !== 'object' || Array.isArray(v)) return INVALID
      const o = v as Record<string, unknown>
      const provider = typeof o.provider === 'string' ? o.provider.trim() : ''
      const model = typeof o.model === 'string' ? o.model.trim() : ''
      if (!provider || !model) return INVALID
      return { provider, model }
    },
    write: (app, v) => app.db.setSetting('memory.model', v),
  }),
  entry<boolean>({
    name: 'localEmbeddings',
    keys: [LOCAL_EMBEDDINGS_SETTING],
    type: 'boolean',
    default: false,
    description: `Buscar en su memoria por significado en la Mac si tu modelo no puede (gratis, ${modelSize()}, nada sale).`,
    // She says yes to it (the agent turns it on when she asks or agrees, and its size is in the description); it keeps
    // her text on her Mac, so it loosens nothing either way.
    who: 'chat',
    read: (app) => app.db.setting<boolean>(LOCAL_EMBEDDINGS_SETTING, false) === true,
    // On only where this Mac can run it.
    normalize: (v, app) => (v === true && !localEmbeddings(app).status().supported ? INVALID : bool(v)),
    now: (app) => localEmbeddingsNow(localEmbeddings(app).status()),
    // On: the model comes down if it is not here (a failure is tried again); off: a download under way stops.
    write: (app, v) => {
      app.db.setSetting(LOCAL_EMBEDDINGS_SETTING, v)
      localEmbeddings(app).follow(v)
    },
  }),
  entry<number>({
    name: 'reflectDelayMs',
    keys: ['memory.reflectDelayMs'],
    type: 'number',
    default: 120_000,
    description: 'Espera tras una conversación antes de reflexionar sobre ella, en ms (mínimo 10000).',
    who: 'confirm',
    read: (app) => app.db.setting('memory.reflectDelayMs', 120_000),
    normalize: atLeast(10_000),
    write: (app, v) => app.db.setSetting('memory.reflectDelayMs', v),
  }),
  entry<number>({
    name: 'contextBudgetTokens',
    keys: ['context.budgetTokens'],
    type: 'number',
    default: 100_000,
    description: 'Tokens de conversación que se mandan al modelo antes de resumir (mínimo 8000).',
    // More context is more of her conversation sent, and more cost, on every call.
    who: 'confirm',
    read: (app) => app.db.setting('context.budgetTokens', 100_000),
    normalize: atLeast(8000),
    write: (app, v) => app.db.setSetting('context.budgetTokens', v),
  }),
  entry<string>({
    name: 'userName',
    keys: ['user.name'],
    type: 'string',
    default: '',
    description: 'Cómo se llama ella (hasta 60 caracteres).',
    who: 'chat',
    personal: true,
    read: (app) => app.db.setting('user.name', ''),
    normalize: text(60),
    write: (app, v) => app.db.setSetting('user.name', v),
  }),
  entry<string>({
    name: 'userCity',
    keys: ['user.city'],
    type: 'string',
    default: '',
    description: 'Su ciudad, para el tiempo y las horas (hasta 80 caracteres).',
    who: 'chat',
    personal: true,
    read: (app) => app.db.setting('user.city', ''),
    normalize: text(80),
    write: (app, v) => app.db.setSetting('user.city', v),
  }),
  entry<string>({
    name: 'onboarding',
    keys: ['onboarding'],
    type: 'enum',
    options: ['started', 'done'],
    default: '',
    description: 'La bienvenida de la app: vacío antes de empezar, started en pantalla, done terminada.',
    // The first-run screens set it as she goes through them; nothing to do with a conversation.
    who: 'confirm',
    read: (app) => app.db.setting('onboarding', ''),
    normalize: oneOf(['started', 'done']),
    write: (app, v) => app.db.setSetting('onboarding', v),
  }),
  entry<boolean>({
    name: 'voiceAutoSpeak',
    keys: ['voice.speakBack'],
    type: 'boolean',
    default: false,
    description: 'Contestar en voz alta cuando ella manda una nota de voz (apagado mientras no lo pida).',
    who: 'chat',
    read: (app) => app.media.voice().autoSpeak,
    normalize: bool,
    write: (app, v) => void app.media.setVoice({ autoSpeak: v }),
  }),
  entry<SttEngine | 'auto'>({
    name: 'dictationEngine',
    keys: ['voice'],
    type: 'enum',
    options: ['auto', ...STT_ENGINES],
    default: 'auto',
    description: 'Con qué se transcribe su voz: auto (Groq/Venice/OpenAI o Mac) o fijo. En su Mac, si los instala ella: parakeet (español e inglés) o sensevoice (sin español).',
    who: 'chat',
    // A model on her Mac is installed, not connected, and installing it (hundreds of MB onto her Mac) is hers: asked
    // for before that, the agent tells her the place.
    where: (app, asked) => (isLocalModel(asked) && localStt(app, undefined, asked).status().supported ? say('selfTools.dondeDictadoEnLaMac') : undefined),
    read: (app) => app.media.voice().stt.engine,
    // Only one that can work now: its provider is connected, it is this Mac, or she installed it here.
    normalize: (v, app) => (v === 'auto' || app.media.sttChoices().includes(v as SttEngine) ? (v as SttEngine | 'auto') : INVALID),
    now: (app) => `Ahora: ${app.media.sttNow()?.engine ?? 'ninguno'}. Admite: ${['auto', ...app.media.sttChoices()].join(', ')}.`,
    write: (app, v) => app.media.chooseStt(v),
  }),
  entry<SttLanguage>({
    name: 'dictationLanguage',
    keys: ['voice'],
    type: 'enum',
    options: STT_LANGUAGES,
    default: 'auto',
    description: 'Idioma del dictado: auto (ES/EN), es o en.',
    who: 'chat',
    read: (app) => app.media.sttLanguage(),
    normalize: oneOf(STT_LANGUAGES),
    write: (app, v) => app.media.chooseSttLanguage(v),
  }),
  entry<TtsEngine | 'auto'>({
    name: 'voiceEngine',
    keys: ['voice'],
    type: 'enum',
    options: ['auto', ...TTS_ENGINES],
    default: 'auto',
    description: 'Con qué le habla Faro: auto (Venice u OpenAI si están conectados; si no, la Mac) o un motor fijo, que empieza con su propia voz.',
    who: 'chat',
    affects: ['voiceName', 'voiceModel'],
    read: (app) => app.media.voice().tts.engine,
    // Only one that can work now and speaks Faro's language.
    normalize: (v, app) => (v === 'auto' || app.media.ttsChoices().includes(v as TtsEngine) ? (v as TtsEngine | 'auto') : INVALID),
    now: (app) => {
      const mute = app.media.ttsMute()
      return `Ahora: ${app.media.ttsNow()?.engine ?? 'ninguno'}. Admite: ${['auto', ...app.media.ttsChoices()].join(', ')}.${mute.length ? ` La voz de ${mute.join(', ')} solo habla inglés: en este idioma no se usa.` : ''}`
    },
    write: (app, v) => app.media.chooseTts({ engine: v }),
  }),
  entry<string>({
    name: 'voiceName',
    keys: ['voice'],
    type: 'string',
    default: '',
    description: 'La voz del motor que habla ahora («coral», «Mónica»…); vacío, la suya de siempre. Elegirla deja fijo ese motor.',
    who: 'chat',
    affects: ['voiceEngine'],
    read: (app) => app.media.voice().tts.voice ?? '',
    // Groq's voices are a closed list; every other engine is asked with the name as she said it.
    normalize: (v, app) => {
      if (typeof v !== 'string') return INVALID
      const voice = v.trim().slice(0, 60)
      if (!voice || app.media.ttsNow()?.engine !== 'groq') return voice
      return (GROQ_TTS.voices as readonly string[]).includes(voice.toLowerCase()) ? voice.toLowerCase() : INVALID
    },
    now: (app) => {
      const tts = app.media.ttsNow()
      return tts ? `Ahora: ${tts.voice}.${tts.engine === 'groq' ? ` Admite: ${GROQ_TTS.voices.join(', ')}.` : ''}` : ''
    },
    write: (app, v) => app.media.chooseTts({ voice: v }),
  }),
  entry<string>({
    name: 'voiceModel',
    keys: ['voice'],
    type: 'string',
    default: '',
    description: 'El modelo de voz del motor que habla ahora; vacío, el suyo de siempre. Elegirlo deja fijo ese motor.',
    who: 'chat',
    affects: ['voiceEngine'],
    read: (app) => app.media.voice().tts.model ?? '',
    // The Mac's voices have no model, and Groq has one that speaks Faro's language.
    normalize: (v, app) => {
      if (typeof v !== 'string') return INVALID
      const model = v.trim().slice(0, 100)
      const engine = app.media.ttsNow()?.engine
      return !model || (engine !== 'mac' && (engine !== 'groq' || model === GROQ_TTS.model)) ? model : INVALID
    },
    now: (app) => {
      const tts = app.media.ttsNow()
      return tts && tts.engine !== 'mac' ? `Ahora: ${tts.model}.` : ''
    },
    write: (app, v) => app.media.chooseTts({ model: v }),
  }),
  entry<boolean>({
    name: 'paused',
    keys: ['paused'],
    type: 'boolean',
    default: false,
    description: 'Faro en pausa: nada nuevo empieza hasta que ella lo reanude.',
    // Pausing stops what is running, this turn included; resuming is hers. The pause button does both.
    who: 'confirm',
    route: 'POST /api/pause',
    read: (app) => app.runtime.isPaused(),
    normalize: readOnly,
    write: never,
  }),
  entry<boolean>({
    name: 'showReasoning',
    keys: ['ui.showReasoning'],
    type: 'boolean',
    default: false,
    description: 'Mostrar en el chat el razonamiento del modelo.',
    who: 'chat',
    read: (app) => app.db.setting('ui.showReasoning', false),
    normalize: bool,
    write: (app, v) => app.db.setSetting('ui.showReasoning', v),
  }),
  entry<boolean>({
    name: 'showToolData',
    keys: ['ui.showToolData'],
    type: 'boolean',
    default: false,
    description: 'Mostrar en el chat los datos en bruto de cada herramienta.',
    who: 'chat',
    read: (app) => app.db.setting('ui.showToolData', false),
    normalize: bool,
    write: (app, v) => app.db.setSetting('ui.showToolData', v),
  }),
  entry<string>({
    name: 'autonomy',
    keys: ['autonomy'],
    type: 'enum',
    options: ['auto', 'ask'],
    default: DEFAULT_AUTONOMY,
    description: 'Modo: auto (automático: solo pregunta por dinero y por sus secretos) o ask («Pregúntame antes»).',
    // As strong as an allow-everything rule: POST /api/autonomy asks for Touch ID or a signed Face ID.
    who: 'proof',
    route: 'POST /api/autonomy',
    read: (app) => app.policy.autonomy(),
    normalize: readOnly,
    write: never,
  }),
  entry<string>({
    name: 'macWhileLocked',
    keys: ['mac.whileLocked'],
    type: 'enum',
    options: ['background', 'stop'],
    default: 'background',
    description: 'Con la pantalla bloqueada: background (sigue usando apps en segundo plano; volver a background lo decide ella en Ajustes) o stop (para).',
    who: 'chat',
    where: () => say('selfTools.dondeMacBloqueada'),
    // Working in her apps while the Mac is locked is the looser of the two.
    whoFor: (next) => (next === 'background' ? 'confirm' : 'chat'),
    // …and it is switched back on at the Mac itself.
    fromPhone: (next) => (next === 'background' ? 'mac' : 'free'),
    read: (app) => (app.db.setting<string>('mac.whileLocked', 'background') === 'stop' ? 'stop' : 'background'),
    normalize: oneOf(['background', 'stop']),
    write: (app, v) => app.db.setSetting('mac.whileLocked', v),
  }),
  entry<'working' | 'always'>({
    name: 'keepAwake',
    keys: ['power.keepAwake'],
    type: 'enum',
    options: ['working', 'always'],
    default: 'working',
    description: 'Que la Mac no se duerma: working (solo mientras Faro trabaja) o always (nunca). Con always, la pantalla encendida es keepDisplayAwake.',
    who: 'chat',
    joins: 'keepDisplayAwake',
    affects: ['keepDisplayAwake'],
    read: (app) => availabilityMode(app),
    normalize: oneOf(['working', 'always']),
    write: (app, v, joined) => writePower(app, { keepAwake: v, ...(typeof joined === 'boolean' ? { keepDisplayAwake: joined } : {}) }),
  }),
  entry<boolean>({
    name: 'keepDisplayAwake',
    keys: ['power.keepDisplayAwake'],
    type: 'boolean',
    default: false,
    description: 'Con keepAwake=always, dejar también la pantalla encendida: así la Mac no se bloquea sola.',
    // A screen that never sleeps never locks itself: anyone near the Mac can read it.
    who: 'confirm',
    where: () => say('selfTools.dondePantallaEncendida'),
    // Switched on at the Mac only; off from anywhere.
    fromPhone: (next) => (next ? 'mac' : 'free'),
    read: (app) => displayAwakeEnabled(app),
    normalize: bool,
    write: (app, v) => writePower(app, { keepDisplayAwake: v }),
  }),
  entry<boolean>({
    name: 'useCodes',
    keys: [CODES_SETTING],
    type: 'boolean',
    default: false,
    description: 'Leer en Mensajes y correo los códigos 2FA que le lleguen.',
    // Reading her messages for codes is hers to switch on (Ajustes › Cofre, from any of her devices); off, from anywhere.
    who: 'chat',
    whoFor: (next) => (next ? 'confirm' : 'chat'),
    where: () => say('selfTools.dondeCodigos'),
    read: (app) => app.db.setting<boolean>(CODES_SETTING, false) === true,
    now: (app) => {
      if (app.db.setting<boolean>(CODES_SETTING, false) === true) return 'Ahora: activo (browser_code/mac_code).'
      return app.policy?.autonomy?.() === 'auto'
        ? 'Ahora: activo en auto (browser_code/mac_code).'
        : 'Ahora: inactivo salvo permiso en chat.'
    },
    normalize: bool,
    write: (app, v) => app.db.setSetting(CODES_SETTING, v),
  }),
  entry<string>({
    name: 'language',
    keys: ['ui.language'],
    type: 'enum',
    options: ['auto', ...LANGS],
    default: 'auto',
    description: 'Idioma de Faro: auto (el de la Mac), es (español) o en (inglés).',
    who: 'chat',
    read: () => language().choice,
    normalize: (v) => (v === 'auto' || isLang(v) ? (v as string) : INVALID),
    // One language for all of Faro. Every device reloads in it; agents write in it from their next turn.
    write: (app, v) => {
      const before = language().lang
      app.db.setSetting('ui.language', v)
      setLanguage(v)
      if (language().lang !== before) bus.publish({ type: 'settings.updated' })
    },
  }),
  entry<string>({
    name: 'model',
    // Kept with the main agent (agents table), not in `settings`.
    keys: [],
    type: 'string',
    default: '',
    description: 'El modelo con el que piensan Faro y su equipo, como proveedor/modelo. Con solo el proveedor, faro_configure te dice sus modelos.',
    who: 'chat',
    read: (app) => {
      const main = app.agents.main()
      return main ? `${main.provider}/${main.model}` : ''
    },
    // A model of a provider she connected: whether that provider has it, `verify` asks.
    normalize: (v, app) => {
      const chosen = typeof v === 'string' ? modelChoice(v) : undefined
      return chosen?.model && app.agents.main() && thinkable(app).includes(chosen.provider) ? `${chosen.provider}/${chosen.model}` : INVALID
    },
    now: (app) => `Proveedores conectados: ${thinkable(app).join(', ') || 'ninguno'}.`,
    verify: async (app, v) => {
      const chosen = typeof v === 'string' ? modelChoice(v) : undefined
      const connected = thinkable(app)
      if (!chosen || !connected.includes(chosen.provider)) return `Se escribe proveedor/modelo, con un proveedor conectado (${connected.join(', ') || 'ninguno todavía'}).`
      let models: string[]
      try {
        // Names a provider's list could carry are data: only what reads as a model's id is repeated to the agent.
        models = (await app.providers.models(chosen.provider)).filter((m) => m.tools !== false && /^[\w.:/@+-]{1,120}$/.test(m.id)).map((m) => m.id)
      } catch {
        return `No pude leer los modelos de ${chosen.provider} ahora. Prueba otra vez en un momento.`
      }
      if (models.includes(chosen.model)) return undefined
      const near = chosen.model ? models.filter((id) => id.toLowerCase().includes(chosen.model.toLowerCase())) : []
      const shown = (near.length ? near : models).slice(0, 40)
      return `${chosen.model ? `${chosen.provider} no tiene «${chosen.model.slice(0, 80)}» entre los modelos que usan herramientas. ` : ''}Modelos de ${chosen.provider}: ${shown.join(', ') || 'ninguno'}${models.length > shown.length && !near.length ? ` y ${models.length - shown.length} más` : ''}. Elige con model = ${chosen.provider}/<modelo>.`
    },
    // The team thinks with it too (agents.ts teamFollowsMain).
    write: (app, v) => {
      const { provider, model } = modelChoice(v)!
      app.agents.update(app.agents.main()!.id, { provider, model })
      // Her choice: nothing stands in for another model any more (agents/relief.ts).
      forgetRelief(app)
    },
  }),
  entry<Reasoning>({
    name: 'reasoning',
    keys: [],
    type: 'enum',
    options: ['auto', ...REASONING_LEVELS],
    default: 'auto',
    description: `Cuánto razona antes de contestar: auto, ${REASONING_LEVELS.join(', ')}. Se usa el más cercano que admita su modelo.`,
    who: 'chat',
    read: (app) => app.agents.main()?.reasoning ?? 'auto',
    normalize: (v, app) => (app.agents.main() && (v === 'auto' || (REASONING_LEVELS as readonly unknown[]).includes(v)) ? (v as Reasoning) : INVALID),
    write: (app, v) => void app.agents.update(app.agents.main()!.id, { reasoning: v }),
  }),
]

const BY_NAME = new Map(SETTINGS.map((e) => [e.name, e]))

export const settingEntry = (name: string): SettingEntry | undefined => BY_NAME.get(name)

/** Every setting of the registry with its value now, as GET /api/settings returns them. */
export function readSettings(app: App): Record<string, unknown> {
  return Object.fromEntries(SETTINGS.map((e) => [e.name, e.read(app)]))
}

export interface SettingView {
  name: string
  value: unknown
  default: unknown
  type: SettingEntry['type']
  options?: readonly string[]
  description: string
  who: Who
  /** Read here, changed only through its own route. */
  readOnly: boolean
  /** What it comes to right now (SettingEntry.now). */
  now?: string
}

/** The registry as the agent reads it (tools/self.ts): what there is, its value and who may change it. */
export function describeSettings(app: App): SettingView[] {
  return SETTINGS.map((e) => ({
    name: e.name,
    value: e.read(app),
    default: e.default,
    type: e.type,
    ...(e.options ? { options: e.options } : {}),
    description: e.description,
    who: e.who,
    readOnly: !!e.route,
    ...(e.now ? { now: e.now(app) } : {}),
  }))
}

export interface Applied {
  name: string
  old: unknown
  value: unknown
  changed: boolean
  /** When the setting had the same value already, yet writing it restarted or retried its work (`now` changed). */
  retried?: string
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** How many changes are kept: enough to answer «who changed this, and when», not a log that grows for ever. */
const HISTORY_KEEP = 500

function originRow(origin: SettingOrigin): Record<string, unknown> {
  if (origin.by === 'agent') return { by: 'agent', agentId: origin.agentId, conversationId: origin.conversationId, messageId: origin.messageId }
  return origin.who.kind === 'desktop' ? { by: 'api', kind: 'desktop' } : { by: 'api', kind: 'device', deviceId: origin.who.deviceId }
}

function remember(app: App, e: SettingEntry, old: unknown, value: unknown, origin: SettingOrigin) {
  const kept = (v: unknown) => (e.personal ? null : JSON.stringify(v ?? null))
  app.db.insert('settings_history', { name: e.name, old_value: kept(old), new_value: kept(value), origin: JSON.stringify(originRow(origin)), at: now() })
  app.db.run('DELETE FROM settings_history WHERE id <= (SELECT MAX(id) FROM settings_history) - ?', HISTORY_KEEP)
}

export interface SettingChange {
  name: string
  /** null for a personal setting (her name, her city): the history says that it changed, not to what. */
  old: unknown
  value: unknown
  origin: Record<string, unknown>
  at: string
}

/** The latest changes, newest first (all of them, or one setting's). */
export function settingsHistory(app: App, opts: { name?: string; limit?: number } = {}): SettingChange[] {
  const limit = Math.min(HISTORY_KEEP, Math.max(1, Math.trunc(opts.limit ?? 50)))
  const rows = opts.name
    ? app.db.all('SELECT * FROM settings_history WHERE name = ? ORDER BY id DESC LIMIT ?', opts.name, limit)
    : app.db.all('SELECT * FROM settings_history ORDER BY id DESC LIMIT ?', limit)
  return rows.map((r) => ({ name: r.name, old: parseJson(r.old_value, null), value: parseJson(r.new_value, null), origin: parseJson(r.origin, {}), at: r.at }))
}

/** Whether this origin may make this change; throws SettingRefused (or what PATCH threw) when it may not. */
function permit(e: SettingEntry, origin: SettingOrigin, who: Who) {
  if (origin.by === 'api') {
    if (who === 'mac' && origin.who.kind !== 'desktop') throw new SettingRefused('who', e.name, say('http.soloDesdeLaMac'), 403, who)
    return
  }
  if (who !== 'chat') throw new SettingRefused('who', e.name, say('settings.notFromChat', { name: e.name }), 403, who)
}

/** A paired phone asking for a change that only the Mac makes (`fromPhone`). */
function permitPhone(e: SettingEntry, origin: SettingOrigin, next: unknown, old: unknown) {
  if (origin.by !== 'api' || origin.who.kind === 'desktop' || !e.fromPhone || same(next, old)) return
  const needs = e.fromPhone(next, old)
  if (needs === 'mac') throw new SettingRefused('who', e.name, say('http.soloDesdeLaMac'), 403, 'mac')
}

function applyEntry(app: App, e: SettingEntry, value: unknown, origin: SettingOrigin, joined?: { entry: SettingEntry; value: unknown }): Applied[] {
  return planEntry(app, e, value, origin, joined)()
}

/**
 * Every check a change must pass, without writing anything: what comes back writes it. PATCH /api/settings plans all
 * its keys before it writes the first, so a refused key leaves the others of the same request unchanged.
 */
function planEntry(app: App, e: SettingEntry, value: unknown, origin: SettingOrigin, joined?: { entry: SettingEntry; value: unknown }): () => Applied[] {
  // Its own route holds its own proof (Touch ID for the mode): nothing here stands in for it, whoever asks.
  if (e.route) throw new SettingRefused('route', e.name, say('settings.ownRoute', { name: e.name }), 409, e.who)
  permit(e, origin, e.who)
  if (joined) permit(joined.entry, origin, joined.entry.who)
  const next = e.normalize(value, app)
  if (next === INVALID) throw new SettingRefused('invalid', e.name, say('settings.invalid', { name: e.name }), 400)
  const watched = [e, ...(joined ? [joined.entry] : []), ...(e.affects ?? []).map((n) => BY_NAME.get(n)!)].filter((x, i, all) => all.indexOf(x) === i)
  const before = watched.map((w) => w.read(app))
  // Asking for what it already is loosens nothing: it is answered «no change», not refused.
  if (e.whoFor && !same(next, before[0])) permit(e, origin, e.whoFor(next, before[0]))
  // …and from a paired phone, what widens is not the token's to change: this setting, and the one saved with it
  // («always awake» cannot bring «display on» along).
  permitPhone(e, origin, next, before[0])
  if (joined) permitPhone(joined.entry, origin, joined.value, joined.entry.read(app))
  return () => {
    const nowBefore = e.now?.(app)
    e.write(app, next, joined?.value)
    const nowAfter = e.now?.(app)
    const out: Applied[] = []
    watched.forEach((w, i) => {
      const after = w.read(app)
      const changed = !same(before[i], after)
      if (changed) remember(app, w, before[i], after, origin)
      const retried = !changed && w === e && nowAfter && nowAfter !== nowBefore ? nowAfter : undefined
      if (w === e || w === joined?.entry) out.push({ name: w.name, old: before[i], value: after, changed, ...(retried ? { retried } : {}) })
    })
    // Ajustes shows what it just saved; a change made in a conversation reaches the open apps through this.
    if (origin.by === 'agent' && out.some((a) => a.changed || a.retried)) bus.publish({ type: 'settings.updated' })
    return out
  }
}

/**
 * Changes one setting: validates the value, checks that this origin may change it, saves it with its side effects
 * and writes the change in the history. Throws SettingRefused when it does not.
 */
export function applySetting(app: App, name: string, value: unknown, origin: SettingOrigin): Applied {
  const e = BY_NAME.get(name)
  if (!e) throw new SettingRefused('unknown', name, say('settings.unknown', { name: String(name).slice(0, 60) }), 404)
  return applyEntry(app, e, value, origin)[0]!
}

/**
 * PATCH /api/settings: every key of the body that names a setting, in the registry's order. As it always did, a
 * value that is not valid is skipped without a word (and so is a key that has its own route), and what must fail
 * loudly does: a paired phone switching on what is switched on at the Mac (`fromPhone`).
 */
export function patchSettings(app: App, body: Record<string, unknown>, origin: SettingOrigin): Applied[] {
  const visit = (write: boolean): Applied[] => {
    const out: Applied[] = []
    const done = new Set<string>()
    for (const e of SETTINGS) {
      if (done.has(e.name) || body[e.name] === undefined) continue
      try {
        const peer = e.joins ? BY_NAME.get(e.joins) : undefined
        const peerValue = peer && body[peer.name] !== undefined ? peer.normalize(body[peer.name], app) : INVALID
        const joined = peer && peerValue !== INVALID ? { entry: peer, value: peerValue } : undefined
        const apply = planEntry(app, e, body[e.name], origin, joined)
        if (write) out.push(...apply())
        if (joined) done.add(joined.entry.name)
      } catch (error) {
        if (error instanceof SettingRefused && (error.reason === 'invalid' || error.reason === 'route')) continue
        throw error
      }
    }
    return out
  }
  // Check the whole request before saving its first key. Resolve values again in registry order when applying:
  // choosing a voice engine affects which voice/model is valid, and history must record each actual transition.
  visit(false)
  return visit(true)
}
