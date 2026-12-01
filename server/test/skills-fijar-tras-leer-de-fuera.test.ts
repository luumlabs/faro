import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from './support/wait.ts'

/*
 * She asks, in a chat that already read a page, to pin (or let go of) one of the agent's skills: the real turn, the real
 * tool. Fixing and letting go carry no content, so they are not left for the review at the end (which never pins): the
 * model is told it was done, and it was (audit «runtime», second round). Content from a page still waits for the review.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

type Reply = { text?: string; calls?: { name: string; args: unknown }[] }
let script: (req: ChatRequest) => Reply = () => ({ text: 'ok' })
const requests: ChatRequest[] = []
let calls = 0

PROVIDERS.push({
  id: 'fake-fijar',
  label: 'Fake fijar',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push({ ...req, messages: [...req.messages] })
    const r = script(req)
    const k = ++calls
    yield {
      type: 'done',
      finishReason: r.calls?.length ? 'tool_calls' : 'stop',
      usage: { input: 10, output: 2, cachedInput: 0 },
      message: { role: 'assistant', content: r.text ?? '', toolCalls: r.calls?.map((c, i) => ({ id: `fij_${k}_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: false }]
  },
})

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const SKILL = '---\nname: compras-demo\ndescription: Cuando pida usar compras-demo.\n---\n# Compras\n## Cuándo usarla\nCuando pida compras.\n## Pasos\n- Comprueba el total antes de pagar siempre.\n'

async function inAChatThatReadAPage(ops: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-fijar-'))
  dirs.push(dir)
  requests.length = 0
  const app = new App({ dataDir: dir, realMac: false })
  app.db.setSetting('memory.model', { provider: 'fake-fijar', model: 'm' })
  app.db.setSetting('memory.reflectDelayMs', 3_600_000)
  app.db.setSetting('skills.reviewDelayMs', 3_600_000)
  app.db.setSetting('turn.burstMs', 0)
  const agent = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'fake-fijar', model: 'm', reasoning: 'off' } as any)
  app.agents.update(agent.id, { provider: 'fake-fijar', model: 'm', reasoning: 'off' } as any)
  const row = app.skills.store.insert({ agentId: agent.id, name: 'compras-demo', category: null, title: 'Compras', description: 'Cuando pida usar compras-demo.', content: SKILL, origin: 'review', sensitiveCategory: null })
  const c = app.conversations.create(agent.id)
  app.conversations.update(c.id, { tainted: true })
  script = (req) => (req.messages.at(-1)!.role === 'user' ? { calls: [{ name: 'skill_manage', args: { operations: ops } }] } : { text: 'Hecho' })
  try {
    app.runtime.send(c.id, { text: 'Fija la habilidad compras-demo para que nadie la toque', source: 'mac' })
    await until(() => !app.runtime.isRunning(c.id) && requests.length >= 2)
    return {
      told: requests[1]!.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n'),
      pinned: app.skills.store.get(row.id)!.pinned,
      content: app.skills.store.get(row.id)!.content,
      due: app.db.get<{ d: number }>('SELECT skill_review_due AS d FROM conversations WHERE id = ?', c.id)!.d,
    }
  } finally {
    app.skills.stop()
    await app.skills.idle()
    app.db.close()
  }
}

test('T3: asked to pin a skill in a chat that read a page, the agent pins it for real and is told so, not that it is «noted»', async () => {
  const r = await inAChatThatReadAPage([{ action: 'pin', name: 'compras-demo' }])
  assert.match(r.told, /Fijada «compras-demo»/)
  assert.doesNotMatch(r.told, /Anotado/)
  assert.equal(r.pinned, true)
  assert.equal(r.due, 0, 'nothing is owed to the review')
})

test('T3: what carries content from that chat still waits for the review, and is told so', async () => {
  const r = await inAChatThatReadAPage([{ action: 'patch', name: 'compras-demo', old_string: 'Comprueba', new_string: 'Mira' }])
  assert.match(r.told, /Anotado para aprenderlo/)
  assert.equal(r.content, SKILL, 'nothing was written')
  assert.equal(r.pinned, false)
  assert.equal(r.due, 1)
})
