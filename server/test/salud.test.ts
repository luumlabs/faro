import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The health board (docs/roadmap.md, «Tablero de salud»): each part of Faro says how it is, with a fix; only what
 * fails is shown. A blip is not an alarm: a part is `error` after three failures in a row and clear on its next
 * success.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Db } = await import('../src/db.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { setLanguage } = await import('../src/i18n/index.ts')
const { FAILURES_TO_ERROR, HealthBoard, health, healthProbes, healthView, noteBackgroundPass, noteConnector, noteProtectedAccess, noteProviderCall, noteReflection, noteTailnet, refreshHealth } = await import('../src/services/health.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'
import type { Trouble } from '../src/services/health.ts'

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-salud-'))
  dirs.push(dir)
  return dir
}

const trouble: Trouble = {
  label: { key: 'health.partConnector', params: { name: 'Notion' } },
  detail: { key: 'health.connectorFailed', params: { name: 'Notion' } },
  fix: { key: 'health.connectorFailedFix', params: { name: 'Notion' } },
}
const signIn: Trouble = { ...trouble, detail: { key: 'health.connectorSignIn', params: { name: 'Notion' } }, fix: { key: 'health.connectorSignInFix', params: { name: 'Notion' } } }

/** What the provider of the wiring tests does on its next call. */
let providerSays: { status?: number; abort?: boolean } | 'ok' = 'ok'
PROVIDERS.push({
  id: 'fake-salud',
  label: 'Fake Salud',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    if (providerSays !== 'ok') {
      if (providerSays.abort) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      throw Object.assign(new Error('sk-secret-123 was rejected for prompt «hola»'), providerSays.status ? { status: providerSays.status } : {})
    }
    void req
    yield { type: 'done', finishReason: 'stop', usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: 'ok', toolCalls: [] } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

test('a part is degraded at its first failure, an error only at the third in a row, and clear at its next success', () => {
  const db = new Db(tempDir())
  try {
    const board = new HealthBoard(db)
    assert.equal(FAILURES_TO_ERROR, 3)
    assert.deepEqual(board.failing(), [])
    board.fail('connector:n', trouble)
    assert.equal(board.state('connector:n'), 'degraded')
    board.fail('connector:n', trouble)
    assert.equal(board.state('connector:n'), 'degraded', 'two failures are still not an alarm')
    board.fail('connector:n', trouble)
    assert.equal(board.state('connector:n'), 'error')
    const [part] = board.failing('es')
    assert.deepEqual({ id: part!.id, state: part!.state, label: part!.label, detail: part!.detail, failures: part!.failures }, { id: 'connector:n', state: 'error', label: 'Conector Notion', detail: 'Notion no conecta.', failures: 3 })
    assert.match(part!.fix, /Ajustes › Conexiones/)
    // One success clears it, whatever came before; and the count starts again.
    board.ok('connector:n')
    assert.equal(board.state('connector:n'), 'ok')
    assert.deepEqual(board.failing(), [])
    board.fail('connector:n', trouble)
    board.fail('connector:n', trouble)
    assert.equal(board.state('connector:n'), 'degraded', 'not the third in a row')
    // A success in between: never three in a row.
    board.ok('connector:n')
    board.fail('connector:n', trouble)
    assert.equal(board.state('connector:n'), 'degraded')
    // «Since» is when it stopped being ok, not its latest failure.
    const since = board.failing()[0]!.since
    board.fail('connector:n', trouble)
    assert.equal(board.failing()[0]!.since, since)
  } finally {
    db.close()
  }
})

test('a standing condition (a missing sign-in) is degraded with its fix and never adds up to an error', () => {
  const db = new Db(tempDir())
  try {
    const board = new HealthBoard(db)
    for (let i = 0; i < 10; i++) board.degraded('connector:n', signIn)
    assert.equal(board.state('connector:n'), 'degraded')
    assert.equal(board.failing('es')[0]!.detail, 'Falta iniciar sesión en Notion.')
    assert.equal(board.failing('es')[0]!.failures, 0)
    // Failed attempts before it do not carry over, and it does not count towards the next ones.
    board.fail('connector:n', trouble)
    board.fail('connector:n', trouble)
    board.degraded('connector:n', signIn)
    board.fail('connector:n', trouble)
    assert.equal(board.state('connector:n'), 'degraded')
    board.ok('connector:n')
    assert.deepEqual(board.failing(), [])
  } finally {
    db.close()
  }
})

test('healthy parts take no room: not in the summary, not on disk; what fails survives a restart until it reports again', () => {
  const dir = tempDir()
  let db = new Db(dir)
  const kept = () => db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'health.parts'")?.value
  let board = health(db)
  assert.equal(health(db), board, 'one board per Faro')
  for (const id of ['provider:a', 'provider:b', 'background', 'reflection']) board.ok(id, { key: 'health.partBackground' })
  assert.deepEqual(board.failing(), [])
  assert.equal(board.parts().length, 4)
  assert.equal(kept(), undefined, 'a healthy Faro writes nothing')
  board.fail('provider:b', { ...trouble, label: { key: 'health.partProvider', params: { label: 'B' } } })
  board.degraded('connector:n', signIn)
  assert.deepEqual(board.failing().map((p) => p.id), ['connector:n', 'provider:b'])
  assert.deepEqual(Object.keys(JSON.parse(kept()!)).sort(), ['connector:n', 'provider:b'], 'only what is not ok is kept')
  // What fails comes first, an error before a degraded part.
  board.fail('provider:b', trouble)
  board.fail('provider:b', trouble)
  assert.deepEqual(board.parts().map((p) => [p.id, p.state]).slice(0, 2), [['provider:b', 'error'], ['connector:n', 'degraded']])
  db.close()

  // Faro restarts: the last known state is there, with its count.
  db = new Db(dir)
  board = health(db)
  assert.deepEqual(board.failing().map((p) => [p.id, p.state, p.failures]), [['provider:b', 'error', 3], ['connector:n', 'degraded', 0]])
  assert.equal(board.parts().length, 2, 'the healthy ones are simply not there')
  board.ok('provider:b')
  board.forget('connector:n')
  assert.deepEqual(board.failing(), [])
  assert.equal(kept(), undefined)
  // A part that is gone has no state at all.
  assert.equal(board.state('connector:n'), undefined)
  db.close()
  // Reporting to a Faro that already closed its database fails nobody.
  board.fail('provider:b', trouble)
  noteConnector(db, { id: 'x', name: 'X' }, 'failed')
})

test('the board is said in her language for the app, and in Spanish for the model', () => {
  const db = new Db(tempDir())
  try {
    const board = health(db)
    noteConnector(db, { id: 'n', name: 'Notion' }, 'sign_in')
    setLanguage('en')
    assert.equal(board.failing()[0]!.detail, 'Notion needs you to sign in.')
    assert.equal(board.failing()[0]!.label, 'Connector Notion')
    assert.equal(board.failing('es')[0]!.detail, 'Falta iniciar sesión en Notion.')
  } finally {
    setLanguage('auto')
    db.close()
  }
})

test('model providers: every call reports; three failed calls are an error, an answer clears it, a stopped call says nothing', async () => {
  const app = new App({ dataDir: tempDir() })
  try {
    const board = health(app.db)
    const call = async (signal?: AbortSignal) => {
      const provider = app.providers.get('fake-salud')
      try {
        for await (const ev of provider.chat({ model: 'm', system: '', messages: [{ role: 'user', content: 'hola' }], tools: [], reasoning: 'off', signal } as any, await app.providers.config('fake-salud'))) void ev
      } catch {}
    }
    await call()
    assert.equal(board.state('provider:fake-salud'), 'ok')
    assert.deepEqual(board.failing(), [])

    providerSays = { status: 401 }
    await call()
    await call()
    assert.equal(board.state('provider:fake-salud'), 'degraded')
    await call()
    assert.equal(board.state('provider:fake-salud'), 'error')
    const part = board.failing('es')[0]!
    assert.equal(part.label, 'Modelo Fake Salud')
    assert.match(part.detail, /rechazó la clave o la sesión \(HTTP 401\)/)
    assert.match(part.fix, /Ajustes › Modelo de IA/)
    // Only the status is kept: never the provider's own words (they can quote a key or the request).
    assert.ok(!JSON.stringify(board.parts()).includes('sk-secret'))
    assert.ok(!String(app.db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'health.parts'")?.value).includes('sk-secret'))

    providerSays = 'ok'
    await call()
    assert.deepEqual(board.failing(), [], 'its next answer clears it')

    // What each kind of failure says.
    providerSays = { status: 429 }
    await call()
    assert.match(board.failing('es')[0]!.detail, /se acabó el cupo o el saldo \(HTTP 429\)/)
    providerSays = { status: 503 }
    await call()
    assert.match(board.failing('es')[0]!.detail, /respondió con un error \(HTTP 503\)/)
    providerSays = {}
    await call()
    assert.match(board.failing('es')[0]!.detail, /No pude llegar a Fake Salud/)
    assert.equal(board.state('provider:fake-salud'), 'error')

    // A call she stopped is not the provider's failure.
    providerSays = 'ok'
    await call()
    providerSays = { abort: true }
    const stopped = new AbortController()
    stopped.abort()
    await call(stopped.signal)
    assert.equal(board.state('provider:fake-salud'), 'ok')
  } finally {
    providerSays = 'ok'
    await app.stop().catch(() => undefined)
  }
})

test('connectors: a connector that does not connect is on the board with its fix, and leaves it when she removes it', async () => {
  const app = new App({ dataDir: tempDir() })
  healthProbes.macAccess = async () => ({ available: false, accessibility: false, screenRecording: false })
  try {
    const board = health(app.db)
    // Nothing listens there: the attempt fails at once.
    const broken = await app.mcp.add({ name: 'Roto', transport: 'http', url: 'http://127.0.0.1:9/mcp' })
    assert.equal(board.state(`connector:${broken!.id}`), 'degraded', 'one failed attempt is not an error yet')
    const part = board.failing('es')[0]!
    assert.equal(part.label, 'Conector Roto')
    assert.equal(part.detail, 'Roto no conecta.')
    assert.equal(part.failures, 1, 'the attempt is counted once')
    await app.mcp.connect(broken!.id)
    await app.mcp.connect(broken!.id)
    assert.equal(board.state(`connector:${broken!.id}`), 'error')

    // The hub's own outcomes, as it reports them.
    const server = { id: 'mcp_x', name: 'Notion' }
    noteConnector(app.db, server, 'sign_in')
    assert.equal(board.state('connector:mcp_x'), 'degraded')
    noteConnector(app.db, server, 'ready')
    assert.equal(board.state('connector:mcp_x'), 'ok')
    // A connection that drops while its attempt ends reports that attempt twice: one failure. The next attempt is another.
    const attempt = {}
    noteConnector(app.db, server, 'failed', attempt)
    noteConnector(app.db, server, 'failed', attempt)
    assert.equal(board.failing().find((p) => p.id === 'connector:mcp_x')!.failures, 1)
    noteConnector(app.db, server, 'failed', {})
    assert.equal(board.failing().find((p) => p.id === 'connector:mcp_x')!.failures, 2)

    // Switched off or removed: no longer a part of Faro, so not on the board.
    await app.mcp.setEnabled(broken!.id, false)
    await refreshHealth(app)
    assert.equal(board.state(`connector:${broken!.id}`), undefined)
    assert.equal(board.state('connector:mcp_x'), undefined, 'a connector that does not exist is not kept either')
    await app.mcp.remove(broken!.id)
    assert.deepEqual((await healthView(app)).failing.filter((p) => p.id.startsWith('connector:')), [])
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('background passes and reflection: their last run, counted the same way; a pass cut by her pause says nothing', () => {
  const db = new Db(tempDir())
  try {
    const board = health(db)
    noteBackgroundPass(db, 'quiet')
    noteReflection(db, true)
    assert.deepEqual(board.failing(), [])
    noteBackgroundPass(db, 'failed')
    noteBackgroundPass(db, 'skipped')
    assert.equal(board.state('background'), 'degraded', 'a skipped pass neither fails nor clears')
    assert.equal(board.failing('es')[0]!.detail, 'La última pasada de fondo falló.')
    noteBackgroundPass(db, 'failed')
    noteBackgroundPass(db, 'failed')
    assert.equal(board.state('background'), 'error')
    noteBackgroundPass(db, 'acted')
    assert.equal(board.state('background'), 'ok')
    db.setSetting('paused', true)
    noteBackgroundPass(db, 'failed')
    assert.equal(board.state('background'), 'ok')
    db.setSetting('paused', false)

    noteReflection(db, false)
    noteReflection(db, false)
    noteReflection(db, false)
    assert.equal(board.state('reflection'), 'error')
    assert.match(board.failing('es')[0]!.fix, /Se reintenta sola/)
    noteReflection(db, true)
    assert.deepEqual(board.failing(), [])
  } finally {
    db.close()
  }
})

test('the private network: what the Mac app reports; a network she never turned on is not a part', () => {
  const db = new Db(tempDir())
  try {
    const board = health(db)
    noteTailnet(db, null)
    noteTailnet(db, { state: 'starting' })
    assert.equal(board.state('tailnet'), undefined)
    noteTailnet(db, { state: 'needs_login', authURL: 'https://login.tailscale.com/a/secret' })
    assert.equal(board.state('tailnet'), 'degraded')
    assert.ok(!JSON.stringify(board.parts()).includes('login.tailscale.com'), 'the sign-in link is not kept')
    noteTailnet(db, { state: 'needs_machine_auth' })
    assert.match(board.failing('es')[0]!.detail, /Falta aprobar esta Mac/)
    noteTailnet(db, { state: 'running' })
    assert.deepEqual(board.failing(), [])
    // The app repeats its status: one failure, not one per report.
    noteTailnet(db, { state: 'error' })
    noteTailnet(db, { state: 'error' })
    noteTailnet(db, { state: 'error' })
    assert.equal(board.state('tailnet'), 'degraded')
    noteTailnet(db, { state: 'starting' })
    noteTailnet(db, { state: 'error' })
    noteTailnet(db, { state: 'starting' })
    noteTailnet(db, { state: 'error' })
    assert.equal(board.state('tailnet'), 'error')
    noteTailnet(db, { state: 'stopped' })
    assert.equal(board.state('tailnet'), undefined)
  } finally {
    db.close()
  }
})

test('what is read when someone looks: an agent\'s provider without a key, the Mac\'s permissions, the bank and push', async () => {
  const app = new App({ dataDir: tempDir() })
  let mac = { available: true, accessibility: false, screenRecording: true, responsible: { name: 'Faro Dev' } }
  let asked = 0
  healthProbes.macAccess = async () => {
    asked++
    return mac
  }
  try {
    const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-salud', model: 'm', reasoning: 'off' } as any)
    const tools = [...new Set([...app.agents.get(main.id).tools, 'mac' as const])]
    // A provider that needs a key and has none: every agent that thinks with it is named.
    app.agents.update(main.id, { provider: 'deepseek', model: 'deepseek-chat', tools } as any)
    let view = await healthView(app, 'es')
    assert.equal(view.ok, false)
    const setup = view.failing.find((p) => p.id === 'provider-setup:deepseek')!
    assert.equal(setup.state, 'degraded')
    assert.match(setup.detail, new RegExp(`${app.agents.get(main.id).name} piensa con DeepSeek, que no está conectado`))
    assert.match(setup.fix, /Conecta DeepSeek en Ajustes › Modelo de IA/)

    // The Mac: Accessibility is off for the app that holds the permission.
    const macPart = view.failing.find((p) => p.id === 'mac')!
    assert.match(macPart.detail, /Falta el permiso de Accesibilidad/)
    assert.match(macPart.fix, /Activa Faro Dev en Ajustes del Sistema › Privacidad y seguridad › Accesibilidad/)
    // Looking again right away does not start the helper again.
    await healthView(app)
    assert.equal(asked, 1)
    health(app.db).macCheckedAt = 0
    mac = { ...mac, accessibility: true }
    view = await healthView(app, 'es')
    assert.equal(view.failing.find((p) => p.id === 'mac'), undefined)
    assert.equal(view.parts.find((p) => p.id === 'mac')!.state, 'ok')
    // No helper there (not a Mac, not built): nothing is known, so nothing is said.
    health(app.db).macCheckedAt = 0
    mac = { available: false, accessibility: false, screenRecording: false, responsible: { name: '' } }
    assert.equal((await healthView(app)).parts.find((p) => p.id === 'mac'), undefined)
    // She switched the Mac's tools off: its permissions are no longer Faro's business.
    health(app.db).macCheckedAt = 0
    mac = { available: true, accessibility: false, screenRecording: false, responsible: { name: 'Faro' } }
    assert.match((await healthView(app, 'es')).failing.find((p) => p.id === 'mac')!.detail, /Faltan los permisos de Accesibilidad y de Grabación de pantalla/)
    app.db.setSetting('capabilities.disabled', ['mac'])
    assert.equal((await healthView(app)).parts.find((p) => p.id === 'mac'), undefined)

    // The agent moves to a provider that needs nothing: the old one is no longer anybody's.
    app.agents.update(main.id, { provider: 'fake-salud', model: 'm' } as any)
    view = await healthView(app, 'es')
    assert.equal(view.parts.find((p) => p.id.startsWith('provider-setup:')), undefined)
    assert.equal(view.ok, true)
    assert.deepEqual(view.failing, [])

    // Push: only Apple rejecting a notice is a failure; never set up, or switched off, is her choice.
    app.db.setSetting('push.apns', { teamId: 'ABCDE12345', keyId: 'ABCDE12345', enabled: true, lastError: 'BadDeviceToken', lastOkAt: null })
    view = await healthView(app, 'es')
    assert.match(view.failing.find((p) => p.id === 'push')!.detail, /Apple rechazó el último aviso push \(BadDeviceToken\)/)
    app.db.setSetting('push.apns', { teamId: 'ABCDE12345', keyId: 'ABCDE12345', enabled: true, lastError: null, lastOkAt: 'x' })
    assert.equal((await healthView(app)).parts.find((p) => p.id === 'push')!.state, 'ok')
    app.db.setSetting('push.apns', { teamId: 'ABCDE12345', keyId: 'ABCDE12345', enabled: false, lastError: 'BadDeviceToken' })
    assert.equal((await healthView(app)).parts.find((p) => p.id === 'push'), undefined)

    // The bank: a connection whose last update failed.
    assert.equal(view.parts.find((p) => p.id === 'banking'), undefined, 'no bank connected: not a part')
    const connection = { provider: 'simplefin', connectedAt: 'x', syncedAt: null, attemptedAt: 'x', error: 'No pude actualizar', warnings: [] }
    app.db.setSetting('banking.config', { connections: [connection], syncHours: 12 })
    view = await healthView(app, 'es')
    assert.match(view.failing.find((p) => p.id === 'banking')!.detail, /La última actualización de una conexión con tu banco falló/)
    app.db.setSetting('banking.config', { connections: [{ ...connection, error: null }], syncHours: 12 })
    assert.equal((await healthView(app)).parts.find((p) => p.id === 'banking')!.state, 'ok')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('the protection for the locked screen: a refusal is on the board with its fix, in her language, and leaves with the protection', async () => {
  const app = new App({ dataDir: tempDir() })
  healthProbes.macAccess = async () => ({ available: true, accessibility: true, screenRecording: true, responsible: { name: 'Faro' } })
  let installed = true
  healthProbes.protectedInstalled = () => installed
  try {
    const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-salud', model: 'm', reasoning: 'off' } as any)
    app.agents.update(main.id, { tools: [...new Set([...app.agents.get(main.id).tools, 'mac' as const])] } as any)
    noteProtectedAccess(app.db, 'refused')
    let part = (await healthView(app, 'es')).failing.find((p) => p.id === 'mac-protection')!
    assert.equal(part.state, 'degraded')
    assert.match(part.detail, /Faro no puede usar las apps de la Mac, aunque esté desbloqueada/)
    assert.match(part.fix, /Faro › Ajustes › Esta Mac/)
    part = (await healthView(app, 'en')).failing.find((p) => p.id === 'mac-protection')!
    assert.match(part.fix, /Faro › Settings › This Mac/)
    // A step it lets through clears it; refused again, it is back.
    noteProtectedAccess(app.db, 'through')
    assert.equal(health(app.db).state('mac-protection'), 'ok')
    noteProtectedAccess(app.db, 'refused')
    // She removed the protection: whoever looks next no longer reads of it.
    installed = false
    assert.equal((await healthView(app)).parts.find((p) => p.id === 'mac-protection'), undefined)
  } finally {
    await app.stop().catch(() => undefined)
  }
})
