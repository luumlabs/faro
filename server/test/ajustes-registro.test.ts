import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The settings registry (docs/roadmap.md, Fase 4): one place that says what each setting is and who may change it.
 * Ajustes (PATCH /api/settings) goes through it and must behave exactly as the hand-written handler did, so that
 * handler is kept here, word for word, as the reference every case is compared against.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { bus } = await import('../src/bus.ts')
const { UserError } = await import('../src/util.ts')
const { ALERT_LEVELS } = await import('../src/services/basics.ts')
const { reconcileProactive } = await import('../src/services/proactivity.ts')
const { availabilityMode, displayAwakeEnabled } = await import('../src/services/availability.ts')
const { isLang, language, setLanguage } = await import('../src/i18n/index.ts')
const { healthProbes } = await import('../src/services/health.ts')
const { SETTINGS, SettingRefused, applySetting, describeSettings, patchSettings, readSettings, settingsHistory } = await import('../src/settings/registry.ts')

import type { App as AppType } from '../src/app.ts'
import type { Principal } from '../src/api/auth.ts'
import type { SettingOrigin } from '../src/settings/registry.ts'

const dirs: string[] = []
after(() => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
  setLanguage('auto')
})

function fresh(): AppType {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ajustes-'))
  dirs.push(dir)
  return new App({ dataDir: dir })
}

const desktop: Principal = { kind: 'desktop', strong: false }
const phone: Principal = { kind: 'device', deviceId: 'dev_1', name: 'iPhone', publicKey: null }
const fromMac: SettingOrigin = { by: 'api', who: desktop }
const fromPhone: SettingOrigin = { by: 'api', who: phone }
const fromAgent: SettingOrigin = { by: 'agent', agentId: 'agt_1', conversationId: 'cnv_1', messageId: 'msg_1' }

// ── The handler as it was before the registry (api/http.ts), kept as the reference ──

function legacySettings(app: AppType) {
  return {
    proactivity: app.db.setting('proactivity', 'observe'),
    attentionMaxPerDay: app.notifications.budget(),
    // (Not in the handler as it was: the day's cap on what Faro spends by itself came on 12 Nov 2026.)
    aloneDailyUsd: app.db.setting('proactivity.dailyUsd', 2),
    notificationsLevel: app.notifications.level(),
    // (Not in the handler as it was: her quiet hours are set by talking since the screen that had them is gone.)
    quietHours: ((q: { start: string; end: string } | null) => (q ? `${q.start}-${q.end}` : 'auto'))(app.db.setting('rhythm.quiet', null)),
    memoryModel: app.db.setting('memory.model', null),
    // (Not in the handler as it was: her search by meaning on the Mac came on 23 Nov 2026.)
    localEmbeddings: app.db.setting('memory.localEmbeddings', false),
    reflectDelayMs: app.db.setting('memory.reflectDelayMs', 120_000),
    contextBudgetTokens: app.db.setting('context.budgetTokens', 100_000),
    userName: app.db.setting('user.name', ''),
    userCity: app.db.setting('user.city', ''),
    onboarding: app.db.setting('onboarding', ''),
    voiceAutoSpeak: app.media.voice().autoSpeak,
    // (Not in the handler as it was: what dictation and the voice run on is chosen by talking; no screen has it.)
    dictationEngine: app.media.voice().stt.engine,
    dictationLanguage: app.media.sttLanguage(),
    voiceEngine: app.media.voice().tts.engine,
    voiceName: app.media.voice().tts.voice ?? '',
    voiceModel: app.media.voice().tts.model ?? '',
    paused: app.runtime.isPaused(),
    showReasoning: app.db.setting('ui.showReasoning', false),
    showToolData: app.db.setting('ui.showToolData', false),
    autonomy: app.policy.autonomy(),
    macWhileLocked: app.db.setting<string>('mac.whileLocked', 'background') === 'stop' ? 'stop' : 'background',
    keepAwake: availabilityMode(app),
    keepDisplayAwake: displayAwakeEnabled(app),
    // (Not in the handler as it was: her switch for the codes that reach her came on 16 Nov 2026.)
    useCodes: app.db.setting('codes.allowed', false),
    language: language().choice,
    // (Not in the handler as it was: the main agent's model and effort, which «Con qué piensa» sets on the agent
    // itself, read here too so a conversation can change them.)
    model: ((m) => (m ? `${m.provider}/${m.model}` : ''))(app.agents.main()),
    reasoning: app.agents.main()?.reasoning ?? 'auto',
  }
}

function legacyPatch(app: AppType, body: any) {
  if (body.proactivity && ['off', 'observe', 'auto'].includes(body.proactivity)) {
    app.db.setSetting('proactivity', body.proactivity)
    reconcileProactive(app)
  }
  if (Number.isFinite(body.attentionMaxPerDay)) app.db.setSetting('attention.maxAlertsPerDay', Math.max(0, Math.round(body.attentionMaxPerDay)))
  if (Object.hasOwn(ALERT_LEVELS, body.notificationsLevel)) {
    app.db.setSetting('notifications.level', body.notificationsLevel)
    app.db.run("DELETE FROM settings WHERE key = 'attention.maxAlertsPerDay'")
  }
  if (body.memoryModel === null || (body.memoryModel && typeof body.memoryModel === 'object' && !Array.isArray(body.memoryModel) && typeof body.memoryModel.provider === 'string' && body.memoryModel.provider.trim() && typeof body.memoryModel.model === 'string' && body.memoryModel.model.trim())) {
    app.db.setSetting('memory.model', body.memoryModel === null ? null : { provider: body.memoryModel.provider.trim(), model: body.memoryModel.model.trim() })
  }
  if (Number.isFinite(body.reflectDelayMs)) app.db.setSetting('memory.reflectDelayMs', Math.max(10_000, body.reflectDelayMs))
  if (Number.isFinite(body.contextBudgetTokens)) app.db.setSetting('context.budgetTokens', Math.max(8000, body.contextBudgetTokens))
  if (typeof body.userName === 'string') app.db.setSetting('user.name', body.userName.slice(0, 60))
  if (typeof body.userCity === 'string') app.db.setSetting('user.city', body.userCity.slice(0, 80))
  if (body.onboarding === 'started' || body.onboarding === 'done') app.db.setSetting('onboarding', body.onboarding)
  if (typeof body.voiceAutoSpeak === 'boolean') app.media.setVoice({ autoSpeak: body.voiceAutoSpeak })
  if (typeof body.showReasoning === 'boolean') app.db.setSetting('ui.showReasoning', body.showReasoning)
  if (typeof body.showToolData === 'boolean') app.db.setSetting('ui.showToolData', body.showToolData)
  if (body.macWhileLocked === 'background' || body.macWhileLocked === 'stop') app.db.setSetting('mac.whileLocked', body.macWhileLocked)
  const mode = body.keepAwake === 'working' || body.keepAwake === 'always' ? body.keepAwake : availabilityMode(app)
  const display = mode === 'always' && (typeof body.keepDisplayAwake === 'boolean' ? body.keepDisplayAwake : displayAwakeEnabled(app))
  if (mode !== availabilityMode(app) || display !== displayAwakeEnabled(app)) {
    app.db.setSetting('power.keepAwake', mode)
    app.db.setSetting('power.keepDisplayAwake', display)
    bus.publish({ type: 'power.config', keepAwake: mode, keepDisplayAwake: display })
    bus.publish({ type: 'settings.updated' })
  }
  if (body.language === 'auto' || isLang(body.language)) {
    const before = language().lang
    app.db.setSetting('ui.language', body.language)
    setLanguage(body.language)
    if (language().lang !== before) bus.publish({ type: 'settings.updated' } as any)
  }
}

/** Every key the registry keeps a setting under, as it is on disk (absent = never written). */
function stored(app: AppType) {
  const keys = [...new Set(SETTINGS.flatMap((e) => e.keys))].sort()
  return Object.fromEntries(keys.map((k) => [k, app.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', k)?.value ?? null]))
}

/** Back to a Faro nobody configured: no setting of the registry on disk, no history, the language as at start. */
function blank(app: AppType) {
  const keys = [...new Set(SETTINGS.flatMap((e) => e.keys))]
  app.db.run(`DELETE FROM settings WHERE key IN (${keys.map(() => '?').join(', ')})`, ...keys)
  app.db.run('DELETE FROM settings_history')
  setLanguage('auto')
}

/** Runs one change on a Faro nobody configured and tells what it left: values, rows on disk, events, and the error if it threw. */
function outcome(app: AppType, steps: any[], who: Principal, run: (app: AppType, body: any, who: Principal) => void) {
  blank(app)
  const events: unknown[] = []
  const stop = bus.subscribe((e) => {
    if (e.type === 'power.config' || e.type === 'settings.updated') events.push(e)
  })
  let error: { status: number; message: string } | null = null
  try {
    for (const body of steps) run(app, body, who)
  } catch (e: any) {
    if (!(e instanceof UserError)) throw e
    error = { status: e.status, message: e.message }
  } finally {
    stop()
  }
  const left = { settings: legacySettings(app), stored: stored(app), events, error }
  blank(app)
  return left
}

/** Each case is a list of PATCH bodies sent one after another to a Faro nobody configured. */
const CASES: { name: string; steps: any[]; who?: Principal }[] = [
  { name: 'nothing', steps: [{}] },
  { name: 'unknown keys are ignored', steps: [{ nope: 1, another: 'x' }] },
  ...['off', 'observe', 'auto', 'loud', '', null, 3].map((v) => ({ name: `proactivity ${JSON.stringify(v)}`, steps: [{ proactivity: v }] })),
  ...[0, 3, 7.6, -4, '5', null, NaN, Infinity].map((v) => ({ name: `attentionMaxPerDay ${String(v)}`, steps: [{ attentionMaxPerDay: v }] })),
  ...['pocos', 'normal', 'muchos', 'todos', '', null, 4].map((v) => ({ name: `notificationsLevel ${JSON.stringify(v)}`, steps: [{ notificationsLevel: v }] })),
  { name: 'a level replaces an exact number set before', steps: [{ attentionMaxPerDay: 11 }, { notificationsLevel: 'pocos' }] },
  { name: 'a level and a number together: the level wins', steps: [{ notificationsLevel: 'muchos', attentionMaxPerDay: 1 }] },
  { name: 'a number after a level', steps: [{ notificationsLevel: 'muchos' }, { attentionMaxPerDay: 1 }] },
  ...[{ provider: 'deepseek', model: 'deepseek-chat' }, null, 'x', 0].map((v) => ({ name: `memoryModel ${JSON.stringify(v)}`, steps: [{ memoryModel: v }] })),
  ...[60_000, 5, 10_000.5, '60000', null].map((v) => ({ name: `reflectDelayMs ${String(v)}`, steps: [{ reflectDelayMs: v }] })),
  ...[50_000, 100, 8000, 'many', null].map((v) => ({ name: `contextBudgetTokens ${String(v)}`, steps: [{ contextBudgetTokens: v }] })),
  ...['Ana', '', 'x'.repeat(200), 7, null].map((v) => ({ name: `userName ${String(v).slice(0, 12)}`, steps: [{ userName: v }] })),
  ...['Madrid', '', 'y'.repeat(200), false].map((v) => ({ name: `userCity ${String(v).slice(0, 12)}`, steps: [{ userCity: v }] })),
  ...['started', 'done', '', 'again', true].map((v) => ({ name: `onboarding ${JSON.stringify(v)}`, steps: [{ onboarding: v }] })),
  ...[true, false, 'true', 1, null].map((v) => ({ name: `voiceAutoSpeak ${JSON.stringify(v)}`, steps: [{ voiceAutoSpeak: v }] })),
  ...[true, false, 'yes'].map((v) => ({ name: `showReasoning ${JSON.stringify(v)}`, steps: [{ showReasoning: v }] })),
  ...[true, false, 0].map((v) => ({ name: `showToolData ${JSON.stringify(v)}`, steps: [{ showToolData: v }] })),
  ...['stop', 'background', 'sleep', null].map((v) => ({ name: `macWhileLocked ${JSON.stringify(v)}`, steps: [{ macWhileLocked: v }] })),
  { name: 'macWhileLocked back and forth', steps: [{ macWhileLocked: 'stop' }, { macWhileLocked: 'background' }] },
  ...['always', 'working', 'never', null].map((v) => ({ name: `keepAwake ${JSON.stringify(v)}`, steps: [{ keepAwake: v }] })),
  ...[true, false, 'on'].map((v) => ({ name: `keepDisplayAwake alone ${JSON.stringify(v)}`, steps: [{ keepDisplayAwake: v }] })),
  { name: 'always with the display on, in one request', steps: [{ keepAwake: 'always', keepDisplayAwake: true }] },
  { name: 'always, then the display', steps: [{ keepAwake: 'always' }, { keepDisplayAwake: true }] },
  { name: 'back to working turns the display off', steps: [{ keepAwake: 'always', keepDisplayAwake: true }, { keepAwake: 'working' }] },
  { name: 'working with the display asked for', steps: [{ keepAwake: 'working', keepDisplayAwake: true }] },
  { name: 'an invalid mode with a valid display', steps: [{ keepAwake: 'always', keepDisplayAwake: true }, { keepAwake: 'x', keepDisplayAwake: false }] },
  { name: 'a valid mode with an invalid display', steps: [{ keepAwake: 'always', keepDisplayAwake: 'yes' }] },
  { name: 'the same power choice twice', steps: [{ keepAwake: 'always' }, { keepAwake: 'always' }] },
  ...['en', 'es', 'auto', 'fr', null].map((v) => ({ name: `language ${JSON.stringify(v)}`, steps: [{ language: v }] })),
  { name: 'language there and back', steps: [{ language: 'en' }, { language: 'es' }] },
  { name: 'keys with their own route are not settings here', steps: [{ autonomy: 'ask', paused: true, userName: 'Ana' }] },
  // What a paired phone still changes with its token alone (what widens is in test/prueba-desde-el-iphone.test.ts).
  { name: 'from a phone', steps: [{ proactivity: 'off', userCity: 'Lima', keepAwake: 'always', keepDisplayAwake: false, macWhileLocked: 'stop', memoryModel: null, language: 'en', reflectDelayMs: 30_000, onboarding: 'done' }], who: phone },
  {
    name: 'everything at once',
    steps: [{ proactivity: 'off', attentionMaxPerDay: 9, notificationsLevel: 'pocos', memoryModel: { provider: 'p', model: 'm' }, reflectDelayMs: 1, contextBudgetTokens: 1, userName: 'Ana', userCity: 'Lima', onboarding: 'started', voiceAutoSpeak: false, showReasoning: true, showToolData: true, macWhileLocked: 'stop', keepAwake: 'always', keepDisplayAwake: true, language: 'en' }],
  },
]

test('PATCH /api/settings through the registry leaves exactly what the hand-written handler left', () => {
  const app = fresh()
  try {
    for (const c of CASES) {
      const who = c.who ?? desktop
      const before = outcome(app, c.steps, who, legacyPatch)
      const now = outcome(app, c.steps, who, (a, body, w) => void patchSettings(a, body, { by: 'api', who: w }))
      assert.deepEqual(now, before, c.name)
    }
    // The cases are not all «nothing happened»: values moved and events went out.
    const all = CASES.map((c) => outcome(app, c.steps, c.who ?? desktop, (a, body, w) => void patchSettings(a, body, { by: 'api', who: w })))
    assert.ok(all.filter((o) => o.events.length).length >= 8)
    assert.ok(all.filter((o) => Object.values(o.stored).some((v) => v !== null)).length >= 40)
  } finally {
    app.db.close()
  }
})

test('the registry holds exactly the settings Ajustes reads, and reads them as before', () => {
  const app = fresh()
  try {
    assert.deepEqual(readSettings(app), legacySettings(app))
    assert.deepEqual(Object.keys(readSettings(app)), Object.keys(legacySettings(app)), 'in the same order')
    app.db.setSetting('user.name', 'Ana')
    app.db.setSetting('attention.maxAlertsPerDay', 6)
    app.db.setSetting('mac.whileLocked', 'stop')
    assert.deepEqual(readSettings(app), legacySettings(app))
    // Each entry says what it is, in Spanish for the model, and who may change it.
    for (const s of describeSettings(app)) {
      assert.ok(s.description.length > 10 && s.description.length < 200, s.name)
      assert.ok(['chat', 'confirm', 'mac', 'proof'].includes(s.who), s.name)
    }
    // A Faro nobody configured reads every default the registry declares.
    const blank = fresh()
    for (const s of describeSettings(blank)) assert.deepEqual(s.value, s.default, s.name)
    blank.db.close()
  } finally {
    app.db.close()
  }
})

test('who may change each setting: what loosens security or privacy is never the chat\'s', () => {
  const who = Object.fromEntries(SETTINGS.map((e) => [e.name, e.who]))
  assert.deepEqual(who, {
    proactivity: 'chat',
    attentionMaxPerDay: 'chat',
    // Money Faro spends without her: she says yes to raising it.
    aloneDailyUsd: 'confirm',
    notificationsLevel: 'chat',
    quietHours: 'chat',
    memoryModel: 'confirm',
    // A free model on her Mac that keeps her text there: she says yes to it in the chat or in Ajustes.
    localEmbeddings: 'chat',
    reflectDelayMs: 'confirm',
    contextBudgetTokens: 'confirm',
    userName: 'chat',
    userCity: 'chat',
    onboarding: 'confirm',
    voiceAutoSpeak: 'chat',
    dictationEngine: 'chat',
    dictationLanguage: 'chat',
    voiceEngine: 'chat',
    voiceName: 'chat',
    voiceModel: 'chat',
    paused: 'confirm',
    showReasoning: 'chat',
    showToolData: 'chat',
    autonomy: 'proof',
    macWhileLocked: 'chat',
    keepAwake: 'chat',
    keepDisplayAwake: 'confirm',
    // Faro reading her messages for codes: hers to switch on (whoFor); off, the chat's.
    useCodes: 'chat',
    language: 'chat',
    model: 'chat',
    reasoning: 'chat',
  })
})

test('the agent changes what is the chat\'s, and nothing else', () => {
  const app = fresh()
  try {
    const refusedWith = (name: string, value: unknown, origin: SettingOrigin) => {
      try {
        applySetting(app, name, value, origin)
      } catch (e) {
        assert.ok(e instanceof SettingRefused, `${name}: ${e}`)
        return { reason: e.reason, who: e.who, status: e.status }
      }
      return null
    }
    // The chat's: done, with the same normalisation Ajustes applies.
    assert.deepEqual(applySetting(app, 'notificationsLevel', 'pocos', fromAgent), { name: 'notificationsLevel', old: 'normal', value: 'pocos', changed: true })
    assert.equal(app.notifications.budget(), 2)
    assert.deepEqual(applySetting(app, 'userName', 'x'.repeat(100), fromAgent).value, 'x'.repeat(60))
    assert.equal(applySetting(app, 'attentionMaxPerDay', 2.4, fromAgent).value, 2)
    assert.equal(applySetting(app, 'language', 'en', fromAgent).value, 'en')
    assert.equal(language().lang, 'en')
    applySetting(app, 'language', 'auto', fromAgent)
    // Saying the same again changes nothing.
    assert.equal(applySetting(app, 'notificationsLevel', 'pocos', fromAgent).changed, false)

    // Hers in Ajustes: refused, and nothing is written.
    for (const [name, value, who] of [
      ['memoryModel', { provider: 'x', model: 'y' }, 'confirm'],
      ['reflectDelayMs', 20_000, 'confirm'],
      ['contextBudgetTokens', 200_000, 'confirm'],
      ['onboarding', 'done', 'confirm'],
      ['keepDisplayAwake', true, 'confirm'],
    ] as const) {
      const before = stored(app)
      assert.deepEqual(refusedWith(name, value, fromAgent), { reason: 'who', who, status: 403 }, name)
      assert.deepEqual(stored(app), before, name)
    }
    // The mode and the pause have their own routes (the mode with its own proof): not here, whoever asks.
    for (const origin of [fromAgent, fromMac, fromPhone]) {
      assert.deepEqual(refusedWith('autonomy', 'auto', origin), { reason: 'route', who: 'proof', status: 409 })
      assert.equal(refusedWith('autonomy', 'ask', origin)?.reason, 'route')
      assert.equal(refusedWith('paused', true, origin)?.reason, 'route')
    }
    assert.equal(app.policy.autonomy(), 'auto')
    assert.equal(app.runtime.isPaused(), false)

    // One setting, two directions: the stricter way is the chat's, the looser one is hers.
    assert.equal(applySetting(app, 'proactivity', 'off', fromAgent).value, 'off')
    assert.equal(applySetting(app, 'proactivity', 'observe', fromAgent).value, 'observe')
    assert.deepEqual(refusedWith('proactivity', 'auto', fromAgent), { reason: 'who', who: 'confirm', status: 403 })
    assert.equal(app.db.setting('proactivity', ''), 'observe')
    // From Ajustes she may, at the Mac or from her phone: her rule is that Face ID is for money and for the Cofre,
    // not for working with Faro, so the phone's token alone switches its own initiative on, as it lowers it.
    assert.equal(applySetting(app, 'proactivity', 'auto', fromPhone).value, 'auto')
    assert.equal(applySetting(app, 'proactivity', 'observe', fromPhone).value, 'observe')
    assert.equal(applySetting(app, 'proactivity', 'auto', fromMac).value, 'auto', 'she may, from Ajustes')
    assert.equal(applySetting(app, 'macWhileLocked', 'stop', fromAgent).value, 'stop')
    assert.deepEqual(refusedWith('macWhileLocked', 'background', fromAgent), { reason: 'who', who: 'confirm', status: 403 })
    assert.equal(readSettings(app).macWhileLocked, 'stop')
    // The Mac's own switches are switched on at the Mac: not from a phone.
    for (const [name, value] of [['macWhileLocked', 'background'], ['keepDisplayAwake', true], ['memoryModel', { provider: 'p', model: 'm' }]] as const) {
      assert.deepEqual(refusedWith(name, value, fromPhone), { reason: 'who', who: 'mac', status: 403 }, name)
    }
    assert.equal(readSettings(app).macWhileLocked, 'stop')

    // A value that is not one, and a setting that does not exist.
    assert.deepEqual(refusedWith('notificationsLevel', 'todos', fromAgent), { reason: 'invalid', who: undefined, status: 400 })
    assert.deepEqual(refusedWith('showReasoning', 'true', fromMac), { reason: 'invalid', who: undefined, status: 400 })
    for (const name of ['nope', '', 'user.name', 'capabilities.disabled', 'constructor', '__proto__']) {
      assert.deepEqual(refusedWith(name, 'x', fromAgent), { reason: 'unknown', who: undefined, status: 404 }, name)
      assert.equal(refusedWith(name, 'x', fromMac)?.reason, 'unknown', name)
    }
  } finally {
    setLanguage('auto')
    app.db.close()
  }
})

test('every change leaves a row in the history: what, from what to what, who and when', () => {
  const app = fresh()
  try {
    assert.deepEqual(settingsHistory(app), [])
    applySetting(app, 'proactivity', 'off', fromAgent)
    applySetting(app, 'attentionMaxPerDay', 9, fromMac)
    applySetting(app, 'attentionMaxPerDay', 9, fromMac) // the same value: nothing changed, nothing written
    patchSettings(app, { notificationsLevel: 'pocos', keepAwake: 'always', nope: 1, showReasoning: 'x' }, fromPhone)
    // A screen that never sleeps is switched on at the Mac.
    patchSettings(app, { keepDisplayAwake: true }, fromMac)
    applySetting(app, 'userName', 'Ana', fromAgent)
    try {
      applySetting(app, 'keepDisplayAwake', false, fromAgent)
    } catch {}
    const rows = settingsHistory(app).reverse()
    assert.deepEqual(
      rows.map((r) => [r.name, r.old, r.value]),
      [
        ['proactivity', 'observe', 'off'],
        ['attentionMaxPerDay', 4, 9],
        // Choosing a level dropped the exact number: both moved, both are written.
        ['notificationsLevel', 'normal', 'pocos'],
        ['attentionMaxPerDay', 9, 2],
        ['keepAwake', 'working', 'always'],
        ['keepDisplayAwake', false, true],
        // Her name says something about her: the history says that it changed, not to what.
        ['userName', null, null],
      ],
    )
    assert.deepEqual(rows[0]!.origin, { by: 'agent', agentId: 'agt_1', conversationId: 'cnv_1', messageId: 'msg_1' })
    assert.deepEqual(rows[1]!.origin, { by: 'api', kind: 'desktop' })
    assert.deepEqual(rows[2]!.origin, { by: 'api', kind: 'device', deviceId: 'dev_1' })
    for (const r of rows) assert.ok(Date.parse(r.at) > Date.now() - 60_000, r.name)
    assert.deepEqual(settingsHistory(app, { name: 'attentionMaxPerDay' }).map((r) => r.value), [2, 9])
    assert.equal(settingsHistory(app, { limit: 2 }).length, 2)
    assert.ok(!JSON.stringify(app.db.all('SELECT * FROM settings_history')).includes('Ana'))

    // The history does not grow for ever.
    for (let i = 0; i < 520; i++) applySetting(app, 'attentionMaxPerDay', i % 2 ? 5 : 6, fromMac)
    assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM settings_history')!.n), 500)
  } finally {
    app.db.close()
  }
})

test('a change the agent makes reaches the open apps; one from Ajustes stays as quiet as it was', () => {
  const app = fresh()
  const seen: string[] = []
  const stop = bus.subscribe((e) => void (e.type === 'settings.updated' && seen.push(e.type)))
  try {
    applySetting(app, 'showReasoning', true, fromMac)
    assert.deepEqual(seen, [])
    applySetting(app, 'showReasoning', false, fromAgent)
    assert.deepEqual(seen, ['settings.updated'])
    applySetting(app, 'showReasoning', false, fromAgent)
    assert.deepEqual(seen, ['settings.updated'], 'nothing changed: nothing announced')
  } finally {
    stop()
    app.db.close()
  }
})

test('over HTTP: the same answer as before, and the health board behind the same lock as every other route', async () => {
  const app = fresh()
  // The board asks the Mac for its permissions: here there is no Mac to ask.
  healthProbes.macAccess = async () => ({ available: false, accessibility: false, screenRecording: false })
  const auth = new Auth(app.db, { admin: 'adm-token', strong: 'strong-token', bridge: 'bridge-token' })
  const api = createApi(app, auth, { get: () => ({ state: 'needs_login' }), set: () => undefined })
  const server = createServer((req, res) => void api(req, res))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const call = (method: string, path: string, body?: unknown, token: string | null = 'adm-token') =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  try {
    const got = (await (await call('GET', '/api/settings')).json()) as Record<string, unknown>
    assert.deepEqual(got, { ...legacySettings(app), lang: language().lang, locale: language().locale, languages: ['es', 'en'] })
    const patched = (await (await call('PATCH', '/api/settings', { userCity: 'Lima', notificationsLevel: 'muchos', autonomy: 'ask', showToolData: 'x' })).json()) as Record<string, unknown>
    assert.equal(patched.userCity, 'Lima')
    assert.equal(patched.attentionMaxPerDay, 8)
    assert.equal(patched.autonomy, 'auto', 'the mode is not changed here')
    assert.equal(patched.showToolData, false)
    assert.deepEqual(settingsHistory(app).map((r) => [r.name, r.origin.by, r.origin.kind]).reverse(), [['notificationsLevel', 'api', 'desktop'], ['attentionMaxPerDay', 'api', 'desktop'], ['userCity', 'api', 'desktop']])

    // The open /api/health is what it was; the board needs the token.
    assert.deepEqual(await (await call('GET', '/api/health', undefined, null)).json(), { ok: true, name: 'Faro', version: '0.1.0' })
    assert.equal((await call('GET', '/api/health/parts', undefined, null)).status, 401)
    assert.equal((await call('GET', '/api/health/parts', undefined, 'wrong')).status, 401)
    const board = (await (await call('GET', '/api/health/parts')).json()) as { ok: boolean; parts: any[]; failing: any[] }
    assert.equal(board.ok, false)
    // The Mac app said the private network is waiting for her to sign in: the board says so, with the fix.
    const tailnet = board.failing.find((p) => p.id === 'tailnet')
    assert.equal(tailnet.state, 'degraded')
    assert.match(tailnet.detail, /red privada/)
    assert.match(tailnet.fix, /Ajustes › Dispositivos móviles/)
  } finally {
    await new Promise((r) => server.close(r))
    await app.stop().catch(() => undefined)
  }
})

test('her quiet hours are set by talking: two times of the day, or «auto» to learn them from her rhythm', async () => {
  const { rhythm } = await import('../src/services/rhythm.ts')
  const app = fresh()
  const fromAgent = { by: 'agent' as const, agentId: 'agt_1', conversationId: 'cnv_1' }
  const set = (v: unknown) => applySetting(app, 'quietHours', v, fromAgent as any)
  assert.equal(set('22:00-06:30').value, '22:00-06:30')
  assert.deepEqual(app.db.setting('rhythm.quiet', null), { start: '22:00', end: '06:30' })
  // What she set by hand is what counts, over what Faro learned.
  assert.deepEqual([rhythm(app.db).quiet, rhythm(app.db).source], [{ start: '22:00', end: '06:30' }, 'manual'])
  // Written the ways a person says it.
  for (const [said, kept] of [['23.00 a 7:30', '23:00-07:30'], ['23h00 – 07h30', '23:00-07:30'], [' 9:15 hasta 10:00 ', '09:15-10:00']] as const) assert.equal(set(said).value, kept, said)
  // Not two times of the day: refused, and what she had stays.
  for (const bad of ['25:00-07:00', '22:00', '22:00-22:00', 'de noche', 7, null]) assert.throws(() => set(bad), (e: any) => e.reason === 'invalid', String(bad))
  assert.deepEqual(app.db.setting('rhythm.quiet', null), { start: '09:15', end: '10:00' })
  // «auto» gives them back to her rhythm.
  assert.equal(set('auto').value, 'auto')
  assert.equal(app.db.setting('rhythm.quiet', null), null)
  assert.notEqual(rhythm(app.db).source, 'manual')
  app.db.close()
})
