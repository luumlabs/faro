import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * A site of the agents' browser that asks for a client certificate: the desktop holds the request and sends a
 * `certificate` message; the server shows a card (a permission) naming the site and the certificate, and tells the
 * desktop her answer. Nothing is allowed until she says so: «Ahora no», no answer, or a window with no conversation
 * is a no. The desktop is a fake socket.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')
const { setLanguage } = await import('../src/i18n/index.ts')

class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    this.emit('message', JSON.stringify({ id: msg.id, result: { ok: true } }))
  }
  close() {}
  /** The desktop's question about a site's request. */
  ask(sessionKey: string, host = 'sede.example.gob', name = 'NOMBRE APELLIDO - 12345678Z', id = 'cert_1') {
    this.emit('message', JSON.stringify({ type: 'certificate', id, sessionKey, host, name }))
  }
  answers() { return this.sent.filter((m) => m.op === 'certificate_answer').map((m) => m.params) }
}

async function until(check: () => boolean) {
  for (let n = 0; n < 200; n++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition timeout')
}

function fixture(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-certificado-'))
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('ui.language', 'es')
  setLanguage('es')
  const agent = app.agents.create({ template: 'main', name: 'Luz', role: 'main', provider: 'fake-certificado', model: 'fixture' })
  const conversation = app.conversations.create(agent.id)
  const desktop = new FakeDesktop()
  app.bridge.attach(desktop as any)
  t.after(async () => {
    for (const approval of app.approvals.list('pending')) app.approvals.expire(approval.id, 'stop')
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  return { app, agent, conversation, desktop }
}

test('a site asking for a client certificate shows her a card with the site and the certificate, and her yes is told to the desktop', async (t) => {
  const { app, conversation, desktop } = fixture(t)
  desktop.ask(conversation.id)
  await until(() => app.approvals.list('pending').length === 1)
  const [card] = app.approvals.list('pending')
  assert.equal(card!.tool, 'browser_client_certificate')
  assert.equal(card!.conversationId, conversation.id)
  assert.match(card!.title, /NOMBRE APELLIDO - 12345678Z/)
  assert.match(card!.title, /sede\.example\.gob/)
  assert.deepEqual(card!.details, { Sitio: 'sede.example.gob', Certificado: 'NOMBRE APELLIDO - 12345678Z' })
  assert.equal(card!.always?.offered, false, 'the desktop remembers her yes for the site: no standing rule')
  // Until she answers, nothing is told to the desktop: the request waits.
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(desktop.answers(), [])
  app.approvals.decide(card!.id, 'approve', { by: 'desktop', strong: false })
  await until(() => desktop.answers().length === 1)
  assert.deepEqual(desktop.answers(), [{ id: 'cert_1', allow: true }])
})

test('«Ahora no» on the card tells the desktop no, and a window with no conversation is a no without a card', async (t) => {
  const { app, conversation, desktop } = fixture(t)
  desktop.ask(conversation.id, 'banco.example', 'Persona', 'cert_a')
  await until(() => app.approvals.list('pending').length === 1)
  app.approvals.decide(app.approvals.list('pending')[0]!.id, 'deny', { by: 'desktop', strong: false })
  await until(() => desktop.answers().length === 1)
  assert.deepEqual(desktop.answers(), [{ id: 'cert_a', allow: false }])
  desktop.ask('no-such-conversation', 'banco.example', 'Persona', 'cert_b')
  await until(() => desktop.answers().length === 2)
  assert.deepEqual(desktop.answers()[1], { id: 'cert_b', allow: false })
  assert.equal(app.approvals.list('pending').length, 0)
})

test('a card that expires without her answer is a no for the desktop', async (t) => {
  const { app, conversation, desktop } = fixture(t)
  desktop.ask(conversation.id, 'tarde.example', 'Persona', 'cert_late')
  await until(() => app.approvals.list('pending').length === 1)
  app.approvals.expire(app.approvals.list('pending')[0]!.id, 'stop')
  await until(() => desktop.answers().length === 1)
  assert.deepEqual(desktop.answers(), [{ id: 'cert_late', allow: false }])
})
