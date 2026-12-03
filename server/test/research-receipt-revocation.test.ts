import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { App } from '../src/app.ts'
import { QueueStore } from '../src/agents/queue-store.ts'
import { PROVIDERS } from '../src/providers/catalog.ts'
import type { ChatMessage, Provider } from '../src/providers/types.ts'
import { readResearchCheckpoint, saveResearchCheckpoint } from '../src/services/research-checkpoints.ts'
import type { ResearchSnapshot } from '../src/tools/research-snapshot.ts'
import { webTools } from '../src/tools/web.ts'
import { until } from './support/wait.ts'

process.env.FARO_SECRETS = 'file'

const stale = 'The trial used twenty samples of blue stoneware.'
const committed = 'A result was already committed.'
const url = 'https://example.org/stoneware'
const call = { id: 'reading', name: 'web_search', arguments: JSON.stringify({ query: 'blue stoneware' }) }
const excerpt = 'The first public report used glazed stoneware.'
const correctionText = 'Use only the evidence already read.'

function queueAcceptedCorrection(app: App, room: string, queue: QueueStore, target: string) {
  // This is the on-disk state after the send and steer endpoints have both acknowledged the correction.
  const msg = app.conversations.add(room, {
    role: 'user',
    source: 'iphone',
    content: correctionText,
    meta: {
      delivery: 'queue',
      queued: true,
      steering: 'requested',
      steerTarget: target,
      instructionRevoked: true,
    },
  })
  const row = queue.add(room, {
    kind: 'person',
    input: { source: 'iphone', text: correctionText, messageId: msg.id, delivery: 'queue', steerTarget: target },
    opts: { depth: 0, instructionRevoked: true },
  })
  assert.ok(row)
  return msg.id
}

test('a recovering search revalidates its original owner before committing the returned page', async t => {
  const requests: ChatMessage[][] = []
  const provider: Provider = {
    id: 'test-research-receipt',
    label: 'QA',
    auth: 'none',
    defaultBaseUrl: 'http://qa.invalid',
    description: '',
    cacheStrategy: '',
    async *chat(request) {
      requests.push(request.messages)
      yield {
        type: 'done',
        finishReason: 'stop',
        usage: { input: 10, output: 2, cachedInput: 0 },
        message: { role: 'assistant', content: 'Finished' },
      }
    },
    async models() {
      return [{ id: 'qa', tools: true, vision: false }]
    },
  }
  PROVIDERS.push(provider)
  t.after(() => {
    PROVIDERS.splice(PROVIDERS.indexOf(provider), 1)
  })

  for (const event of [
    'forget',
    'delete call',
    'another receipt',
    'accepted correction before restart',
  ] as const) {
    await t.test(event, async sub => {
      requests.length = 0
      const dir = mkdtempSync(join(tmpdir(), 'faro-research-receipt-'))
      sub.after(() => rmSync(dir, { recursive: true, force: true }))
      const old = new App({ dataDir: dir, realMac: false })
      const agent = old.agents.create({
        template: 'main',
        role: 'main',
        provider: provider.id,
        model: 'qa',
        reasoning: 'off',
      })
      old.db.setSetting('turn.burstMs', 0)
      old.db.setSetting('skills.enabled', false)
      old.db.setSetting('memory.reflectDelayMs', 3_600_000)
      const room = old.conversations.create(agent.id).id
      const question = old.conversations.add(room, {
        role: 'user',
        source: 'iphone',
        content: 'Research the public trial.',
      })
      const owner = old.conversations.add(room, {
        role: 'assistant',
        source: 'agent',
        content: '',
        toolCalls: [call],
      })
      const address = { messageSeq: owner.seq, callId: call.id }
      const initial: ResearchSnapshot = {
        version: 1,
        requestKey: 'd'.repeat(64),
        stage: 'discovery',
        resumed: false,
        questionCount: 1,
        hits: [],
        attempts: [],
        readings: [],
      }
      assert.ok(saveResearchCheckpoint(old.db, room, owner.seq, call.id, initial))
      const pendingUrl = 'https://example.org/second-report'
      assert.ok(
        saveResearchCheckpoint(old.db, room, owner.seq, call.id, {
          ...initial,
          stage: 'reading',
          hits: [url, pendingUrl].map(sourceUrl => ({
            hit: { url: sourceUrl, title: 'Public report', snippet: '', source: 'wikipedia' },
            questions: [0],
          })),
          attempts: [url, pendingUrl].map(sourceUrl => ({ url: sourceUrl, status: 'started' })),
          readings: [{ requestedUrl: url, url, title: 'First report', excerpt, question: 0 }],
        }),
      )
      const queue = new QueueStore(old.db)
      const row = queue.add(room, {
        kind: 'person',
        input: { text: question.content, source: 'iphone', messageId: question.id, pendingResearch: address },
        opts: { depth: 0 },
      })
      assert.ok(row)
      queue.started(row)
      const correction =
        event === 'accepted correction before restart' ? queueAcceptedCorrection(old, room, queue, row) : undefined
      old.db.close()

      const app = new App({ dataDir: dir, realMac: false })
      const page = Promise.withResolvers<void>()
      let searches = 0
      const tool = webTools.find(tool => tool.name === call.name)!
      sub.mock.method(tool, 'run', async () => {
        searches++
        await page.promise
        return { content: stale, searchUrls: [url], tainted: true }
      })
      try {
        app.runtime.recover()
        if (correction) {
          page.resolve()
          await until(
            () => requests.length > 0 && !app.runtime.isRunning(room),
            5000,
            'the corrected turn to finish',
          )
          assert.equal(searches, 0, 'a correction accepted before restart takes priority over the pending search')
          assert.equal(requests.length, 1)
          const messages = requests[0]!
          assert.equal(
            messages.filter(msg => msg.role === 'user' && msg.content.includes(correctionText)).length,
            1,
          )
          const receipts = messages.filter(msg => msg.role === 'tool' && msg.toolCallId === call.id)
          assert.equal(receipts.length, 1)
          assert.ok(receipts[0]!.content.includes(excerpt))
          assert.ok(!receipts[0]!.content.includes(stale), 'the suspended page was never read')
          const meta = app.conversations.message(correction)?.meta
          assert.equal(meta?.steering, 'incorporated')
          assert.equal(meta?.queued, undefined)
          assert.equal(meta?.instructionRevoked, true)
          assert.equal(readResearchCheckpoint(app.db, room, owner.seq, call.id), undefined)
          return
        }
        await until(() => searches === 1, 5000, 'the restored search to start reading')
        if (event === 'forget') {
          const memory = app.memory.remember({
            content: stale,
            kind: 'fact',
            importance: 3,
            origin: 'stated',
            learnedBy: agent.id,
          })
          app.memory.forget(memory.id)
        } else if (event === 'delete call') {
          app.db.run('DELETE FROM messages WHERE id = ?', owner.id)
        } else {
          app.conversations.add(room, {
            role: 'tool',
            source: 'tool',
            toolName: call.name,
            toolCallId: call.id,
            content: committed,
          })
        }
        assert.equal(readResearchCheckpoint(app.db, room, owner.seq, call.id), undefined)
        page.resolve()
        await until(
          () => !app.runtime.isRunning(room) && requests.length > 0,
          5000,
          'the model to receive its continuation',
        )
        const receipts = app.db.all<{ content: string; meta: string | null }>(
          "SELECT content, meta FROM messages WHERE conversation_id = ? AND role = 'tool' AND tool_call_id = ?",
          room,
          call.id,
        )
        if (event === 'delete call') assert.deepEqual(receipts, [])
        else if (event === 'another receipt')
          assert.deepEqual(
            receipts.map(row => row.content),
            [committed],
          )
        else assert.equal(receipts.length, 1, 'an unresolved call needs a neutral terminal receipt')
        for (const value of [JSON.stringify(receipts), JSON.stringify(requests)]) {
          assert.ok(!value.includes(stale), 'revoked evidence must not enter SQLite or model history')
          assert.ok(!value.includes(url), 'revoked source URL must not enter SQLite or model history')
        }
      } finally {
        page.resolve()
        await app.stop()
      }
    })
  }
})
