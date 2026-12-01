import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Her verification codes through the Mac's own API (services/codes.ts, api/http.ts), as any of her apps reaches it:
 *  - while a page waits for a code, what she writes in the chat goes to its field only when it can be nothing but a
 *    code; «ok 15» or «room 101» are her words to Faro, and reach it;
 *  - a code typed in the box under a card says which wait it answers: one that took its place meanwhile does not get it.
 * No model runs here: the turn a message would start is only recorded. Every code and site is invented.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { closeCodeWait, codeWaiting, openCodeWait } = await import('../src/services/codes.ts')

const ADMIN = 'a'.repeat(32)

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-codigos-http-'))
  const app = new App({ dataDir: dir })
  const auth = new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32), proxy: 'p'.repeat(43) })
  const handle = createApi(app, auth, { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  // What would start a turn of the model: only recorded.
  const sent: string[] = []
  app.runtime.send = ((_id: string, input: { text: string }) => {
    sent.push(input.text)
    return { messageId: 'msg_registrado', queued: false }
  }) as any
  const agent = app.agents.create({ template: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
  const c = app.conversations.create(agent.id)
  t.after(async () => {
    closeCodeWait(c.id)
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/conversations/${c.id}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
    return { status: r.status, body: (await r.json()) as any }
  }
  return { app, c, sent, post }
}

test('while a page waits for a code, her short replies in the chat reach Faro as her words; a code goes to the field, masked in her bubble', async (t) => {
  const { app, c, sent, post } = await setup(t)
  let got: string | undefined
  const w = openCodeWait(c.id, { kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: false }, (code) => (got = code))
  for (const text of ['ok 15', 'en 10', 'vale 20', 'room 101', 'tengo 2fa']) {
    const r = await post('/messages', { text })
    assert.equal(r.status, 200, text)
    assert.notEqual(r.body.code, true, text)
  }
  assert.deepEqual(sent, ['ok 15', 'en 10', 'vale 20', 'room 101', 'tengo 2fa'], 'every one reached Faro')
  assert.equal(got, undefined, 'none went into the page')
  assert.equal(codeWaiting(c.id)?.id, w.id, 'the page still waits')
  const r = await post('/messages', { text: '482 913' })
  assert.deepEqual(r.body, { code: true, queued: false })
  assert.equal(got, '482913')
  assert.deepEqual(sent.length, 5, 'the code never reached Faro')
  const last = app.conversations.messages(c.id).at(-1)!
  assert.deepEqual([last.source, last.content], ['code', '••••••'])
})

test('a code typed for one wait is refused when another took its place; for the one that waits, it goes', async (t) => {
  const { c, post } = await setup(t)
  let a: string | undefined
  let b: string | undefined
  const first = openCodeWait(c.id, { kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: false }, (code) => (a = code))
  first.close()
  const second = openCodeWait(c.id, { kind: 'field', surface: 'browser', place: 'otro.example', looking: false }, (code) => (b = code))
  const refused = await post('/code', { code: '482913', wait: first.id })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /otro\.example/)
  assert.deepEqual([a, b], [undefined, undefined])
  const ok = await post('/code', { code: '482913', wait: second.id })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { id: second.id, kind: 'field', surface: 'browser', place: 'otro.example', web: true })
  assert.equal(b, '482913')
})

test('a code sent to the box’s address without the wait it answers is refused: it goes to no page, and no bubble is left', async (t) => {
  const { app, c, post } = await setup(t)
  let got: string | undefined
  const w = openCodeWait(c.id, { kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: false }, (code) => (got = code))
  for (const body of [{ code: '482913' }, { code: '482913', wait: '' }, { code: '482913', wait: 42 }]) {
    const r = await post('/code', body)
    assert.equal(r.status, 422, JSON.stringify(body))
    assert.match(r.body.error, /casilla/)
  }
  assert.equal(got, undefined, 'nothing went into the page')
  assert.equal(codeWaiting(c.id)?.id, w.id, 'the page still waits')
  assert.equal(app.conversations.messages(c.id).length, 0, 'no masked bubble')
  const ok = await post('/code', { code: '482913', wait: w.id })
  assert.equal(ok.status, 200)
  assert.equal(got, '482913')
})
