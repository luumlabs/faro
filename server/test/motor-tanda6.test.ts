import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* Frente «motor», sexta tanda: lo que ella decidió tras la segunda auditoría (una imagen que el proveedor rechaza, recuperar la base de una copia). */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { OVERSIZED_RESULT_CHARS, REFUSED_PICTURE, refusedPictures } = await import('../src/agents/runtime.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[]; error?: Error }
let script: (req: ChatRequest) => Reply | Promise<Reply> = () => ({ text: 'Vale' })
const requests: ChatRequest[] = []
let calls = 0

PROVIDERS.push({
  id: 'fake-mt6',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(JSON.parse(JSON.stringify({ ...req, signal: undefined, onRetry: undefined })))
    const r = await script(req)
    if (r.error) throw r.error
    const n = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 100, output: 10, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `m${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: true }]
  },
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(f: () => boolean, ms = 4000) {
  const end = Date.now() + ms
  while (!f() && Date.now() < end) await sleep(10)
  assert.ok(f(), 'until: timed out')
}

function setup(dir = mkdtempSync(join(tmpdir(), 'faro-mt6-'))) {
  requests.length = 0
  script = () => ({ text: 'Vale' })
  const app = new App({ dataDir: dir })
  app.db.setSetting('memory.model', { provider: 'fake-mt6', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  const faro = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-mt6', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(faro.id)
  // A PNG header in front, so it is a picture every provider would be sent.
  const png = (bytes: number) => {
    const data = Buffer.alloc(bytes, 7)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
    return app.conversations.saveImage(data, 'image/png')
  }
  const cleanup = async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { app, dir, faro, chat, png, cleanup }
}

const pictures = (r: ChatRequest) => r.messages.flatMap((m) => m.images ?? [])
const refusal = (message: string, status = 400) => Object.assign(new Error(message), { status })

// ── A picture the provider refuses (A030) ──

test('a picture the provider refuses for its size: that request is tried once more with a note where it was, the chat answers, and what is stored keeps the picture (A030)', async () => {
  const { app, chat, png, cleanup } = setup()
  const big = png(4_200_000)
  const small = png(2_000)
  // Anthropic's words for a picture over its 5 MB: only the one over it is out of the second try.
  script = (req) => (pictures(req).some((i) => i.data.length > 5_242_880) ? { error: refusal(`messages.0.content.1.image.source.base64: image exceeds 5 MB maximum: 5600000 bytes > 5242880 bytes`) } : { text: 'Veo la foto pequeña.' })
  app.runtime.send(chat.id, { text: 'Mira estas fotos', images: [big, small], source: 'mac' })
  await until(() => !app.runtime.isRunning(chat.id))
  assert.equal(requests.length, 2, 'refused once, tried once more')
  assert.equal(pictures(requests[0]!).length, 2)
  assert.equal(pictures(requests[1]!).length, 1, 'only the refused picture is out of the second try')
  assert.ok(pictures(requests[1]!)[0]!.data.length < 10_000, 'the small one is still sent')
  assert.ok(JSON.stringify(requests[1]!.messages).includes(REFUSED_PICTURE), 'a note where it was')
  const msgs = app.conversations.messages(chat.id)
  assert.equal(msgs.at(-1)!.content, 'Veo la foto pequeña.', 'the chat answers')
  assert.equal(msgs.find((m: any) => m.content === 'Mira estas fotos')!.images!.length, 2, 'what is stored keeps both pictures')
  // The next message carries the picture again: the provider decides each time.
  app.runtime.send(chat.id, { text: '¿Y ahora?', source: 'mac' })
  await until(() => requests.length === 4 && !app.runtime.isRunning(chat.id))
  assert.equal(pictures(requests[2]!).length, 2, 'the next request carries both again')
  await cleanup()
})

test('a request refused for its pictures that is refused again without them ends with the error, after a single second try (A030)', async () => {
  const { app, chat, png, cleanup } = setup()
  script = () => ({ error: refusal('Could not process image') })
  app.runtime.send(chat.id, { text: 'Mira esto', images: [png(2_000)], source: 'mac' })
  await until(() => !app.runtime.isRunning(chat.id))
  assert.equal(requests.length, 2, 'one second try, no more')
  assert.equal(pictures(requests[1]!).length, 0)
  assert.equal(app.conversations.messages(chat.id).at(-1)!.source, 'error')
  await cleanup()
})

test('which refusals are about pictures: their size or format, or a request too big while it carries them; never a context over its tokens or a key (A030)', () => {
  const history = [{ role: 'user' as const, content: 'x', images: [{ mime: 'image/png', data: 'a'.repeat(100) }, { mime: 'image/heic', data: 'b'.repeat(100) }] }]
  const plain = [{ role: 'user' as const, content: 'x' }]
  assert.equal(refusedPictures(refusal('Request payload size exceeds the limit: 20971520 bytes.'), history)?.size, 2, 'Gemini: the whole request')
  assert.equal(refusedPictures(refusal('Request Entity Too Large', 413), history)?.size, 2)
  assert.equal(refusedPictures(refusal('You uploaded an unsupported image. Please make sure your image has of one the following formats: png, jpeg, gif, webp.'), history)?.size, 1, 'the one in an uncommon format')
  assert.equal(refusedPictures(refusal('Invalid image.'), plain), undefined, 'nothing to take out')
  assert.equal(refusedPictures(refusal('prompt is too long: 250000 tokens > 200000 maximum'), history), undefined, 'a context over its tokens')
  assert.equal(refusedPictures(refusal('Request too large for model in organization on tokens per min (TPM): Limit 6000', 413), history), undefined)
  assert.equal(refusedPictures(refusal('invalid x-api-key', 401), history), undefined)
  assert.equal(refusedPictures(refusal('image exceeds 5 MB maximum', 500), history), undefined, 'a server failure is not a refusal')
})

/** A chat that already read a document far bigger than what is sent of a tool result once cut. */
function readBigDocument(app: any, chatId: string) {
  app.conversations.add(chatId, { role: 'user', content: 'Lee el documento', source: 'mac' })
  app.conversations.add(chatId, { role: 'assistant', content: '', toolCalls: [{ id: 'doc1', name: 'memory_search', arguments: '{}' }], source: 'agent' })
  app.conversations.add(chatId, { role: 'tool', content: 'x'.repeat(200_000), toolCallId: 'doc1', toolName: 'memory_search', source: 'tool' })
  app.conversations.add(chatId, { role: 'assistant', content: 'Leído.', source: 'agent' })
}
const longest = (r: ChatRequest) => Math.max(0, ...r.messages.filter((m) => m.role === 'tool').map((m) => String(m.content).length))

test('a request refused as too large without naming a picture is tried first with its big tool results cut, and her photo stays in it (A030)', async () => {
  const { app, chat, png, cleanup } = setup()
  readBigDocument(app, chat.id)
  script = (req) => (longest(req) > OVERSIZED_RESULT_CHARS + 1_000 ? { error: refusal('Request Entity Too Large', 413) } : { text: 'Veo la foto.' })
  app.runtime.send(chat.id, { text: 'Mira esta foto', images: [png(2_000)], source: 'mac' })
  await until(() => !app.runtime.isRunning(chat.id))
  assert.deepEqual(requests.map((r) => pictures(r).length), [1, 1], 'her photo is in both')
  assert.ok(longest(requests[1]!) < OVERSIZED_RESULT_CHARS + 1_000, 'the second try has the results cut')
  assert.ok(!JSON.stringify(requests[1]!.messages).includes(REFUSED_PICTURE))
  assert.equal(app.conversations.messages(chat.id).at(-1)!.content, 'Veo la foto.')
  await cleanup()
})

test('a request still refused as too large once its results are cut is tried once more without its pictures (A030)', async () => {
  const { app, chat, png, cleanup } = setup()
  readBigDocument(app, chat.id)
  script = (req) => (pictures(req).length ? { error: refusal('Request Entity Too Large', 413) } : { text: 'Sin la foto.' })
  app.runtime.send(chat.id, { text: 'Mira esta foto', images: [png(2_000)], source: 'mac' })
  await until(() => !app.runtime.isRunning(chat.id))
  assert.deepEqual(requests.map((r) => pictures(r).length), [1, 1, 0])
  assert.ok(JSON.stringify(requests[2]!.messages).includes(REFUSED_PICTURE))
  assert.equal(app.conversations.messages(chat.id).at(-1)!.content, 'Sin la foto.')
  await cleanup()
})

test('a refusal that names the refused picture by its size takes only that one, measured as sent or once read (A030)', () => {
  const b64 = (decoded: number) => 'A'.repeat(Math.ceil(decoded / 3) * 4)
  const refused = { mime: 'image/png', data: b64(6_300_000) }
  const under = { mime: 'image/png', data: b64(4_500_000) }
  const history = [{ role: 'user' as const, content: 'x', images: [refused, under] }]
  // Measured once read: the one under the limit, longer than it only as base64, stays.
  const sizes = (out?: Set<{ data: string }>) => [...(out ?? [])].map((i) => i.data.length)
  assert.deepEqual(sizes(refusedPictures(refusal('image exceeds 5 MB maximum: 6300000 bytes > 5242880 bytes'), history)), [refused.data.length])
  // Measured as sent (Anthropic's base64).
  assert.deepEqual(sizes(refusedPictures(refusal(`image exceeds 5 MB maximum: ${refused.data.length} bytes > 5242880 bytes`), history)), [refused.data.length])
  // No size of its own: every one over the limit as sent, so none that went over is missed.
  assert.equal(refusedPictures(refusal('image exceeds 5 MB maximum'), history)!.size, 2)
})

// ── A database recovered from a copy (A134) ──

test('recovered from a copy: a one-off task due after it runs, told to check first whether it was done, and the notice names it with what else comes back from the copy (A134)', async () => {
  const { writeFileSync } = await import('node:fs')
  const { CHECK_FIRST } = await import('../src/agents/runtime.ts')
  const first = setup()
  const { app, faro, chat, dir } = first
  const at = new Date(Date.now() + 1_500).toISOString()
  const once = app.tasks.create({ agentId: faro.id, title: 'Mandar el informe', instructions: 'Manda el informe a Ana', schedule: { type: 'once', at } })
  app.tasks.create({ agentId: faro.id, title: 'Correos de Ana', instructions: 'Contesta a Ana', schedule: { type: 'watch', command: 'echo', minutes: 10 }, watch: { seen: ['k0'] } } as any)
  // What waited when the copy was made: a message of hers in a queue, a step she approved, a task between agents.
  app.conversations.update(chat.id, { title: 'Cena del viernes' })
  app.db.run("INSERT INTO run_queue (id, conversation_id, kind, input, opts, state, created_at) VALUES ('q1', ?, 'person', ?, '{}', 'queued', ?)", chat.id, JSON.stringify({ text: 'Reserva para cuatro', source: 'mac' }), new Date().toISOString())
  app.db.run(
    "INSERT INTO approvals (id, agent_id, conversation_id, tool, category, tier, title, action_hash, status, decided_by, decided_at, expires_at, created_at, step, step_state) VALUES ('apr_copia', ?, ?, 'audit_send', 'messages', 2, 'Enviar a Luis', 'h', 'approved', 'mac', ?, ?, ?, ?, 'queued')",
    faro.id, chat.id, new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString(), JSON.stringify({ tool: 'audit_send', args: {}, key: 'k', depth: 0, background: false, tainted: false, cap: null }),
  )
  const thread = app.agentTasks.threadFor(faro.id, faro.id)
  app.agentTasks.create({ thread, parentId: null, requesterAgentId: faro.id, workerAgentId: faro.id, originConversationId: chat.id, originRunId: null, title: 'Buscar restaurante', instructions: 'Busca', mode: 'notify', onDone: 'resume', priority: 1, depth: 1, chain: [], cap: [], tainted: false, incognito: false, unattended: false, budgetUsd: 0.1, dedupeKey: 'k-copia' } as any)
  await app.backups.backup('antes')
  app.db.close()
  // Its time comes after the copy was made, and the file is damaged before Faro looks again.
  await until(() => Date.now() > Date.parse(at) + 50, 5_000)
  writeFileSync(join(dir, 'faro.db'), 'esto ya no es una base de datos '.repeat(400))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })

  const again = setup(dir)
  assert.ok(again.app.db.recovered?.restoredFrom, 'restored from the copy')
  const notice = again.app.notifications.list().find((x) => x.title === 'Recuperé tus datos de una copia')!
  assert.match(notice.body, /comprobando antes si ya se hicieron: «Mandar el informe»/)
  for (const name of ['Cena del viernes', 'Enviar a Luis', 'Buscar restaurante']) assert.ok(notice.body.includes(`«${name}»`), `the notice names what comes back: ${name}`)
  assert.match(notice.body, /vigilancias[^.]*«Correos de Ana»/)
  // Still due: the next beat runs it.
  const task = again.app.tasks.get(once.id)
  assert.equal(task.enabled, true, 'not switched off')
  assert.ok(again.app.tasks.due().some((t) => t.id === once.id), 'due')
  assert.deepEqual(again.app.db.setting(CHECK_FIRST, []), [once.id])
  await again.app.runtime.runTask(task)
  const order = String(requests.at(-1)!.messages.filter((m) => m.role === 'user').at(-1)!.content)
  assert.match(order, /Manda el informe a Ana/)
  assert.match(order, /Puede que ya se hiciera antes de recuperar la base: comprueba antes de repetirla\./)
  assert.deepEqual(again.app.db.setting(CHECK_FIRST, []), [], 'told once: its run is done')
  assert.equal(again.app.tasks.get(once.id).enabled, false, 'a one-off task, done')
  await again.cleanup()
})
