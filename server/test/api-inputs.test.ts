import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { settingsHistory } = await import('../src/settings/registry.ts')
const { say } = await import('../src/i18n/index.ts')

const ADMIN = 'a'.repeat(32)
async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-api-inputs-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'p'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const call = (method: string, path: string, body?: unknown, open = false) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(!open ? { authorization: `Bearer ${ADMIN}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  return { app, auth, call, port }
}

test('C035: oversized authenticated and open uploads deliver 413 JSON, not a broken connection', async (t) => {
  const { call } = await setup(t)
  for (const [path, bytes, open] of [['/api/voice/transcribe', 31 * 1024 * 1024, false], ['/api/pair/complete', 70 * 1024, true]] as const) {
    const response = await call('POST', path, { data: 'x'.repeat(bytes) }, open)
    assert.equal(response.status, 413)
    assert.equal((await response.json() as any).error, say('http.cuerpoDemasiadoGrande'))
    assert.notEqual(response.headers.get('connection'), 'close')
  }
  assert.equal((await call('GET', '/api/health')).status, 200)
})

test('C035: an oversized chunked upload is answered even when the sender never ends its body', async (t) => {
  const { port } = await setup(t)
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let text = ''
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error('no complete 413 response')) }, 3000)
    socket.on('data', (chunk) => {
      text += chunk.toString()
      const split = text.indexOf('\r\n\r\n')
      const length = /content-length: (\d+)/i.exec(text)?.[1]
      if (split >= 0 && ((length && Buffer.byteLength(text.slice(split + 4)) >= Number(length)) || text.endsWith('\r\n0\r\n\r\n'))) {
        clearTimeout(timeout)
        resolve(text)
        socket.destroy()
      }
    })
    socket.on('error', reject)
    socket.on('close', () => { clearTimeout(timeout); reject(new Error('socket closed before a complete response')) })
    socket.on('connect', () => {
      socket.write(`POST /api/pair/complete HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`)
      const chunk = 'x'.repeat(70 * 1024)
      socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`)
    })
  })
  assert.match(answer, /^HTTP\/1.1 413/)
  assert.ok(answer.includes(JSON.stringify({ error: say('http.cuerpoDemasiadoGrande') })))
})

test('C035: receiving 413 does not cut an upload still being drained; the socket can serve the next request', async (t) => {
  const { port } = await setup(t)
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let text = '', continued = false
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error('upload was cut before the next response')) }, 3000)
    socket.on('error', reject)
    socket.on('close', () => { clearTimeout(timeout); reject(new Error('socket closed before the next response')) })
    socket.on('data', (chunk) => {
      text += chunk.toString()
      if (!continued && text.includes(JSON.stringify({ error: say('http.cuerpoDemasiadoGrande') }))) {
        continued = true
        const rest = 'x'.repeat(200 * 1024)
        socket.write(`${rest.length.toString(16)}\r\n${rest}\r\n0\r\n\r\nGET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)
      }
      if (text.includes('HTTP/1.1 200') && text.includes('"name":"Faro"')) {
        resolve(text)
        socket.destroy()
      }
    })
    socket.on('connect', () => {
      socket.write(`POST /api/pair/complete HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`)
      const first = 'x'.repeat(70 * 1024)
      socket.write(`${first.length.toString(16)}\r\n${first}\r\n`)
    })
  })
  assert.match(answer, /^HTTP\/1.1 413/)
  assert.match(answer, /HTTP\/1.1 200/)
})

test('C081/C123: malformed agent and attachment fields return 400 before saving anything', async (t) => {
  const { app, call } = await setup(t)
  const agent = app.agents.create({ template: 'main', provider: 'deepseek', model: 'deepseek-flash' })
  const before = app.agents.get(agent.id)
  for (const body of [{ name: 5 }, { name: {} }, { name: 'Ana', notes: {} }, { tagline: [] }, { tools: {} }, { tools: [null] }]) {
    const response = await call('PATCH', `/api/agents/${agent.id}`, body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal((await response.json() as any).error, say('http.peticionNoValida'))
    assert.deepEqual(app.agents.get(agent.id), before)
  }
  const conversation = app.conversations.create(agent.id)
  for (const body of [{ text: 'hello', images: [null] }, { images: [{ mime: 'image/png', data: {} }] }, { files: [null] }]) {
    const response = await call('POST', `/api/conversations/${conversation.id}/messages`, body)
    assert.equal(response.status, 400, JSON.stringify(body))
  }
  assert.equal(app.db.get('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', conversation.id)!.n, 0)
  const valid = await call('PATCH', `/api/agents/${agent.id}`, { name: '  Ana   María  ', tagline: '' })
  assert.equal(valid.status, 200)
  assert.equal((await valid.json() as any).name, 'Ana María')
})

test('C081: card fields are validated before a secret or item is stored; valid cards still work', async (t) => {
  const { app, call } = await setup(t)
  const card = { number: '4111111111111111', expMonth: '2', expYear: '30', cvc: '123', name: 'FAKE CARD' }
  const setSecret = app.secrets.set.bind(app.secrets)
  let stored = 0
  app.secrets.set = async (...args) => { stored++; return setSecret(...args) }
  for (const body of [{}, { ...card, number: 123 }, { ...card, expMonth: '00' }, { ...card, expMonth: '99' }, { ...card, expYear: 2030 }, { ...card, cvc: {} }, { ...card, name: '' }, { ...card, label: {} }, { ...card, agents: {} }]) {
    assert.equal((await call('POST', '/api/vault/cards', body)).status, 400, JSON.stringify(body))
    assert.equal(stored, 0)
    assert.equal(app.vault.list().length, 0)
  }
  assert.equal((await call('POST', '/api/vault/cards', card)).status, 200)
  assert.equal(stored, 1)
  assert.equal(app.vault.list().length, 1)
})

test('unexpected TypeError and RangeError remain 500 without exposing internal details', async (t) => {
  const { app, call } = await setup(t)
  for (const ErrorType of [TypeError, RangeError, Error]) {
    app.agents.list = () => { throw new ErrorType('FAKE_SECRET_internal_property') }
    const response = await call('GET', '/api/agents')
    assert.equal(response.status, 500)
    assert.equal((await response.json() as any).error, say('http.errorInterno'))
  }
})

test('C122: a refused key leaves every other setting and history unchanged', async (t) => {
  const { app, auth, call } = await setup(t)
  auth.authenticate = () => ({ who: { kind: 'device', deviceId: 'dev_fake', name: 'FAKE iPhone', publicKey: null } })
  app.db.setSetting('mac.whileLocked', 'stop')
  const before = await (await call('GET', '/api/settings')).json()
  for (const body of [
    { notificationsLevel: 'pocos', macWhileLocked: 'background' },
    { notificationsLevel: 'pocos', keepAwake: 'always', keepDisplayAwake: true },
  ]) {
    assert.equal((await call('PATCH', '/api/settings', body)).status, 403)
    assert.deepEqual(await (await call('GET', '/api/settings')).json(), before)
    assert.deepEqual(settingsHistory(app), [])
  }
  assert.equal((await call('PATCH', '/api/settings', { attentionMaxPerDay: 9, notificationsLevel: 'pocos' })).status, 200)
  assert.deepEqual(settingsHistory(app).reverse().map(({ name, old, value }) => [name, old, value]), [
    ['attentionMaxPerDay', 4, 9], ['notificationsLevel', 'normal', 'pocos'], ['attentionMaxPerDay', 9, 2],
  ])
})

test('C122: choosing the engine and its voice/model together keeps registry order', async (t) => {
  const { app, call } = await setup(t)
  // Only simulate connected choices: all normalization, persistence and history use the real services.
  app.media.ttsChoices = () => ['mac', 'openai']
  app.media.chooseTts({ engine: 'mac' })
  const response = await call('PATCH', '/api/settings', { voiceEngine: 'openai', voiceName: 'coral', voiceModel: 'gpt-4o-mini-tts' })
  assert.equal(response.status, 200)
  const settings = await response.json() as any
  assert.equal(settings.voiceEngine, 'openai')
  assert.equal(settings.voiceName, 'coral')
  assert.equal(settings.voiceModel, 'gpt-4o-mini-tts')
  assert.deepEqual(settingsHistory(app).reverse().map(({ name }) => name), ['voiceEngine', 'voiceName', 'voiceModel'])
})
