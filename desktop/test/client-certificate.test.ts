import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CertificateAsks, certificateHost, certificateName, clientCertificateHandler, declineClientCertificate } from '../src/client-certificate.ts'

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('a request for a client certificate stops Electron from taking the first one and answers with none', () => {
  const calls: unknown[][] = []
  let prevented = 0
  declineClientCertificate({ preventDefault: () => prevented++ }, {}, 'https://site.example/', [{ subjectName: 'a person' }], (...args) => calls.push(args))
  assert.equal(prevented, 1)
  assert.deepEqual(calls, [[]])
})

function request(handler: ReturnType<typeof clientCertificateHandler>, contents: unknown, list: unknown[] = [{ subjectName: 'a person' }, { subjectName: 'another' }]) {
  const calls: unknown[][] = []
  let prevented = 0
  handler({ preventDefault: () => prevented++ }, contents, 'https://sede.example/', list, (...args) => calls.push(args))
  return { calls: () => calls, prevented: () => prevented }
}

test('Faro\'s own windows get none; the agents\' browser waits for her answer, and nothing is sent until she says yes', async () => {
  const agentView = { agent: true }
  let answer!: (allow: boolean) => void
  const asked: [string, unknown[]][] = []
  const handler = clientCertificateHandler((contents) => contents === agentView ? (url, list) => { asked.push([url, list]); return new Promise<boolean>((resolve) => (answer = resolve)) } : undefined)
  const own = request(handler, { agent: false })
  assert.deepEqual([own.prevented(), own.calls()], [1, [[]]])
  assert.equal(asked.length, 0, 'Faro\'s own windows never ask')
  const waiting = request(handler, agentView)
  await tick()
  assert.equal(waiting.prevented(), 1, 'Electron does not pick the first certificate by itself')
  assert.deepEqual(waiting.calls(), [], 'nothing is sent while the question is open')
  assert.equal(asked[0]![0], 'https://sede.example/')
  answer(true)
  await tick()
  assert.deepEqual(waiting.calls(), [[{ subjectName: 'a person' }]])
})

test('«Ahora no», or a question that fails, answers with no certificate; a request with nothing to choose from asks nobody', async () => {
  const agentView = {}
  for (const result of [() => Promise.resolve(false), () => Promise.reject(new Error('server away'))]) {
    const denied = request(clientCertificateHandler(() => () => result()), agentView)
    await tick()
    assert.deepEqual([denied.prevented(), denied.calls()], [1, [[]]])
  }
  let asked = 0
  const empty = request(clientCertificateHandler(() => () => { asked++; return Promise.resolve(true) }), agentView, [])
  await tick()
  assert.deepEqual([asked, empty.prevented(), empty.calls()], [0, 1, [[]]])
})

test('the question names the site and the certificate by what the request says', () => {
  assert.equal(certificateHost('https://Sede.Example.gob:8443/path?q=1'), 'sede.example.gob:8443')
  assert.equal(certificateHost('not a url'), '')
  assert.equal(certificateName({ subjectName: 'NOMBRE  APELLIDO\n12345678Z', issuerName: 'CA' }), 'NOMBRE APELLIDO 12345678Z')
  assert.equal(certificateName({ subjectName: '', issuerName: 'FNMT' }), 'FNMT')
  assert.equal(certificateName(undefined), '')
})

test('a question goes to the server, waits for her card, and what she allowed for a site is remembered for it', async () => {
  const sent: Record<string, unknown>[] = []
  const asks = new CertificateAsks((m) => (sent.push(m), true))
  const first = asks.ask('persist:agent-a', 'chat-1', 'sede.example', 'Persona')
  const sameSite = asks.ask('persist:agent-a', 'chat-1', 'sede.example', 'Persona')
  assert.equal(sent.length, 1, 'a page and its images share one question')
  assert.deepEqual({ ...sent[0], id: '-' }, { type: 'certificate', id: '-', sessionKey: 'chat-1', host: 'sede.example', name: 'Persona' })
  let settled = false
  void first.then(() => (settled = true))
  await tick()
  assert.equal(settled, false, 'nothing until she answers')
  assert.deepEqual(asks.answer({ id: 'other', allow: true }), { ok: false })
  assert.deepEqual(asks.answer({ id: sent[0]!.id, allow: true }), { ok: true })
  assert.deepEqual(await Promise.all([first, sameSite]), [true, true])
  // Asked again: remembered, no new card; another site, or another agent's profile, is asked.
  assert.equal(await asks.ask('persist:agent-a', 'chat-2', 'sede.example', 'Persona'), true)
  assert.equal(sent.length, 1)
  void asks.ask('persist:agent-a', 'chat-1', 'otra.example', 'Persona')
  void asks.ask('persist:agent-b', 'chat-9', 'sede.example', 'Persona')
  assert.equal(sent.length, 3)
  // Clearing the profile forgets it.
  asks.forget('persist:agent-a')
  void asks.ask('persist:agent-a', 'chat-1', 'sede.example', 'Persona')
  assert.equal(sent.length, 4)
})

test('«Ahora no», an unreachable server and an answer that never comes are a no that is not remembered', async () => {
  const sent: Record<string, unknown>[] = []
  const asks = new CertificateAsks((m) => (sent.push(m), true), 20)
  const denied = asks.ask('p', 'chat', 'sede.example', 'Persona')
  asks.answer({ id: sent[0]!.id, allow: false })
  assert.equal(await denied, false)
  // The desktop's own limit: nobody answered.
  assert.equal(await asks.ask('p', 'chat', 'sede.example', 'Persona'), false)
  assert.equal(sent.length, 2, 'a no is asked again next time')
  const away = new CertificateAsks(() => false)
  assert.equal(await away.ask('p', 'chat', 'sede.example', 'Persona'), false)
  assert.equal(await away.ask('p', '', 'sede.example', 'Persona'), false, 'a request with no conversation to ask in is a no')
})

test('main.ts and the agents\' browser wire it: the app-level event asks, her answer reaches it, clearing a profile forgets it', () => {
  const read = (file: string) => readFileSync(join(import.meta.dirname, '..', 'src', file), 'utf8')
  assert.match(read('main.ts'), /app\.on\('select-client-certificate', clientCertificateHandler\(\(contents\) => browser\?\.certificateAsker\(contents\)\)\)/)
  const agent = read('agent-browser.ts')
  assert.match(agent, /if \(op === 'certificate_answer'\) return this\.certificateAsks\(\)\.answer\(p\)/)
  assert.match(agent, /this\.certificates\?\.forget\(partition\)/)
})

test('page subresources cannot flood certificate cards across hosts; allowed sites and duplicate requests still work', { timeout: 1500 }, async () => {
  const sent: any[] = []; let now = 1000
  const asks = new CertificateAsks(m => (sent.push(m), true), 150000, () => now)
  const pending = [0, 1, 2].map(i => asks.ask('profile', 'page', `host-${i}.example`, 'Person'))
  assert.equal(await asks.ask('profile', 'other-page', 'overflow.example', 'Person'), false)
  assert.equal(sent.length, 3)
  const duplicate = asks.ask('profile', 'page', 'host-0.example', 'Person')
  for (const m of sent) asks.answer({ id: m.id, allow: true })
  assert.deepEqual(await Promise.all([...pending, duplicate]), [true, true, true, true])
  for (let i = 3; i < 5; i++) { const p = asks.ask('profile', 'page', `host-${i}.example`, 'Person'); asks.answer({ id: sent.at(-1).id, allow: false }); assert.equal(await p, false) }
  assert.equal(await asks.ask('profile', 'page', 'rate-overflow.example', 'Person'), false)
  assert.equal(sent.length, 5)
  assert.equal(await asks.ask('profile', 'page', 'host-0.example', 'Person'), true)
  now += 60000
  const later = asks.ask('profile', 'page', 'later.example', 'Person')
  assert.equal(sent.length, 6); asks.answer({ id: sent.at(-1).id, allow: true }); assert.equal(await later, true)
})

test('clearing a profile settles its pending certificate questions, rejects late answers and resets its own request history', async () => {
  const sent: Record<string, unknown>[] = []
  const asks = new CertificateAsks(m => (sent.push(m), true))
  const old = asks.ask('profile', 'same-chat', 'old.example', 'Fixture')
  const duplicate = asks.ask('profile', 'other-chat', 'old.example', 'Fixture')
  const other = asks.ask('other-profile', 'same-chat', 'other.example', 'Fixture')
  const [oldId, otherId] = sent.map(m => m.id)
  asks.forget('profile')
  assert.deepEqual(asks.answer({ id: oldId, allow: true }), { ok: false }, 'an erased profile cannot acquire a grant from its old card')
  assert.deepEqual(await Promise.all([old, duplicate]), [false, false])
  assert.deepEqual(asks.answer({ id: otherId, allow: true }), { ok: true })
  assert.equal(await other, true, 'another profile keeps its question')
  for (let i = 0; i < 5; i++) {
    const next = asks.ask('profile', 'same-chat', `fresh-${i}.example`, 'Fixture')
    assert.equal(sent.at(-1)!.host, `fresh-${i}.example`)
    asks.answer({ id: sent.at(-1)!.id, allow: false })
    assert.equal(await next, false)
  }
})
