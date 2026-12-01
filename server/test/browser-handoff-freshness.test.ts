import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTools } from '../src/tools/browser.ts'
import type { Tool } from '../src/tools/types.ts'

const handoff = browserTools.find(t => t.name === 'browser_handoff')! as Tool<{ motivo: string; reason: string }>
const args = { motivo: 'persona', reason: 'Prueba la página.' }

function fixture() {
  const human = { id: 'h1', role: 'user', source: 'iphone', conversationId: 'chat', content: 'Abre https://example.com y dame el control para revisar el formulario.' }
  const messages = [human], calls: { op: string; args: any }[] = [], notices: any[] = []
  const abort = new AbortController()
  const page = { url: 'https://example.com/benign', documentId: 'doc1', password: false, text: 'A benign page', elements: '' }
  let held: any
  const ctx: any = {
    conversationId: 'chat', humanMessageId: human.id, agent: { id: 'a' }, signal: abort.signal, tainted: true,
    app: {
      policy: { autonomy: () => 'auto' },
      conversations: { message: (id: string) => messages.find(m => m.id === id), messages: () => messages },
      db: { setting: (_k: string, fallback: any) => fallback, all: () => [] },
      notifications: { send: (n: any) => notices.push(n), markRead: () => {} },
      bridge: {
        control: () => held,
        call: async (op: string, parameters: any) => {
          calls.push({ op, args: parameters })
          if (op === 'takeover') {
            if (parameters.expectedDocumentId !== page.documentId) throw new Error('document changed at host')
            return { controlId: 'new-acquisition' }
          }
          return { ...page }
        },
        handoff: () => calls.push({ op: 'handoff', args: {} }),
        waitForHandback: async () => 'timeout',
      },
    },
  }
  return { ctx, page, abort, calls, notices, human, messages, hold: (value: any) => { held = value } }
}

test('a handoff rechecks the current site and pins the native acquisition to its document', async () => {
  const f = fixture()
  f.ctx.action = await handoff.describe(args, f.ctx)
  f.calls.length = 0
  const result = await handoff.run(args, f.ctx)
  const transfers = f.calls.filter(c => c.op === 'takeover')
  assert.equal(transfers.length, 1)
  assert.equal(transfers[0]!.args.expectedDocumentId, 'doc1')
  assert.ok(f.calls.filter(c => ['location', 'snapshot'].includes(c.op)).every(c => c.args.noReopen === true))
  assert.equal(f.notices.length, 1)
  assert.equal(result.endTurn, true)
  assert.match(result.content, /todavía lo tiene/)
})

test('navigation to an unknown password site after describe never receives control or the old site notice', async () => {
  const f = fixture()
  f.ctx.action = await handoff.describe(args, f.ctx)
  Object.assign(f.page, { url: 'https://unrelated.invalid/login', documentId: 'doc2', password: true })
  f.calls.length = 0
  await assert.rejects(() => handoff.run(args, f.ctx), /No le paso el control/)
  assert.equal(f.calls.filter(c => c.op === 'takeover').length, 0)
  assert.equal(f.notices.length, 0)
})

test('navigation during the fresh page reading is refused even on the same site', async () => {
  const f = fixture()
  f.ctx.action = await handoff.describe(args, f.ctx)
  const call = f.ctx.app.bridge.call
  f.ctx.app.bridge.call = async (op: string, parameters: any) => {
    const result = await call(op, parameters)
    if (op === 'snapshot') f.page.documentId = 'doc2'
    return result
  }
  f.calls.length = 0
  await assert.rejects(() => handoff.run(args, f.ctx), /La página cambió/)
  assert.equal(f.calls.filter(c => c.op === 'takeover').length, 0)
  assert.equal(f.notices.length, 0)
})

test('navigation after the final read is still fenced by the host acquisition document', async () => {
  const f = fixture()
  f.ctx.action = await handoff.describe(args, f.ctx)
  const call = f.ctx.app.bridge.call
  f.ctx.app.bridge.call = async (op: string, parameters: any) => {
    if (op === 'takeover') f.page.documentId = 'doc2'
    return call(op, parameters)
  }
  await assert.rejects(() => handoff.run(args, f.ctx), /document changed at host/)
  assert.equal(f.notices.length, 0)
  assert.equal(f.calls.filter(c => c.op === 'handoff').length, 0)
})

test('Stop or a newer human during acquisition releases only its returned controlId without Done or notice', async () => {
  for (const stopped of [true, false]) {
    const f = fixture()
    f.ctx.action = await handoff.describe(args, f.ctx)
    const call = f.ctx.app.bridge.call
    f.ctx.app.bridge.call = async (op: string, parameters: any) => {
      const result = await call(op, parameters)
      if (op === 'takeover') {
        if (stopped) f.abort.abort(new Error('Stopped'))
        else f.messages.push({ ...f.human, id: 'h2', content: 'Sigue tú.' })
        // Simulate a newer acquisition while the reply is in flight; cleanup must not target it.
        f.hold({ reason: 'person', controlId: 'newer-human-acquisition' })
      }
      return result
    }
    await assert.rejects(() => handoff.run(args, f.ctx))
    assert.deepEqual(f.calls.filter(c => c.op === 'release').map(c => c.args), [{ sessionKey: 'chat', controlId: 'new-acquisition' }])
    assert.equal(f.calls.filter(c => ['handoff', 'handback'].includes(c.op)).length, 0)
    assert.equal(f.notices.length, 0)
  }
})

test('an existing human hold is waited on without reopening, reacquiring or adding another notice', async () => {
  const f = fixture()
  f.hold({ reason: 'handoff', controlId: 'already-hers' })
  const result = await handoff.run(args, f.ctx)
  assert.equal(f.calls.filter(c => ['location', 'takeover', 'release'].includes(c.op)).length, 0)
  assert.equal(f.notices.length, 0)
  assert.equal(result.endTurn, true)
})

test('missing host document identity or acquisition identity never creates a success notice', async () => {
  for (const missing of ['document', 'control']) {
    const f = fixture()
    const call = f.ctx.app.bridge.call
    f.ctx.app.bridge.call = async (op: string, parameters: any) => {
      if (missing === 'document' && op === 'location') return { url: f.page.url }
      if (missing === 'control' && op === 'takeover') return { ok: true }
      return call(op, parameters)
    }
    if (missing === 'document') await assert.rejects(() => handoff.run(args, f.ctx), /No pude/)
    else assert.equal((await handoff.run(args, f.ctx)).endTurn, true)
    assert.equal(f.notices.length, 0)
    assert.equal(f.calls.filter(c => c.op === 'handoff').length, 0)
  }
})

test('a window closed before the unknown-site password check is never reopened by that text read', async () => {
  const f = fixture()
  f.page.url = 'https://unfamiliar.invalid/page'
  const call = f.ctx.app.bridge.call
  let reopened = 0
  f.ctx.app.bridge.call = async (op: string, parameters: any) => {
    if (op === 'text') {
      if (parameters.noReopen) throw new Error('window closed before password check')
      reopened++
      f.page.documentId = 'reopened-document'
    }
    return call(op, parameters)
  }
  await assert.rejects(() => handoff.run(args, f.ctx))
  assert.equal(reopened, 0)
  assert.equal(f.calls.filter(c => c.op === 'takeover').length, 0)
  assert.equal(f.notices.length, 0)
})

test('a window closed after explicit Done ends the turn without reopening, for new and existing holds', async () => {
  for (const alreadyHeld of [false, true]) {
    const f = fixture()
    if (alreadyHeld) f.hold({ reason: 'person', controlId: 'already-hers' })
    let closed = false, reopened = 0
    const call = f.ctx.app.bridge.call
    f.ctx.app.bridge.call = async (op: string, parameters: any) => {
      if (closed && op === 'snapshot') {
        if (parameters.noReopen) throw new Error('window closed after Done')
        reopened++
      }
      return call(op, parameters)
    }
    f.ctx.app.bridge.waitForHandback = async () => { closed = true; return 'returned' }
    const result = await handoff.run(args, f.ctx)
    assert.equal(reopened, 0)
    assert.equal(result.endTurn, true)
    assert.match(result.content, /no pude leer/)
    assert.doesNotMatch(result.content, /Vuelve a leer la página con browser_snapshot/)
  }
})
