// What the trunk sends and shows: the Mac decides which branch she answers from what she saw (`seenSeq`), so the
// composer says what that was; in the trunk, «Detener» and a question that takes only its buttons are any of its
// branches'; and a reconnect reads again the earlier pages she had opened instead of dropping them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as merging from '../src/api/messages-merge.ts'
import { readBackTo, runningOnTrunk, trunkGroups, trunkIds, trunkSeen, type StreamPage } from '../src/components/chat/trunk.ts'
import type { Message } from '../src/api/store.ts'

const message = (conversationId: string, id: string, seq: number, extra: Partial<Message> = {}) =>
  ({ conversationId, id, seq, role: 'user', content: id, ...extra }) as Message

test('what she saw last on her trunk is its newest stored message, not her bubble still on its way', () => {
  const page: StreamPage = { messages: [message('trunk', 'hola', 3), message('kyoto', 'pregunta', 9, { role: 'assistant' })], branches: [{ id: 'kyoto', title: 'Kioto' }], trunkId: 'trunk', hasMore: false }
  const groups = trunkGroups(page, { kyoto: [message('kyoto', 'local:en-camino', 9, { requestId: 'r1' })] }, 'trunk')
  assert.equal(trunkSeen(groups), 9)
  assert.equal(trunkSeen(undefined), undefined)
})

test('visiting a branch with a completed task never makes its archived result the latest trunk message', () => {
  const direct = message('garden', 'question', 12)
  const filed = message('garden', 'task-output', 19, { role: 'assistant', source: 'task-result' })
  const page: StreamPage = { messages: [direct], branches: [{ id: 'garden', title: 'Huerto' }], trunkId: 'main', hasMore: false }
  for (const messages of [page.messages, [direct, filed]]) {
    const groups = trunkGroups({ ...page, messages }, { garden: [direct, filed] }, 'main')
    assert.deepEqual(groups.flatMap(group => group.rows.map(m => m.id)), ['question'])
    assert.equal(trunkSeen(groups), 12)
  }
})

test('in the trunk, «Detener» stops the branch at work lowest on it, and only the trunk\'s', () => {
  const page: StreamPage = { messages: [message('garden', 'a', 1), message('kyoto', 'b', 2), message('trunk', 'c', 3)], branches: [{ id: 'garden', title: 'Huerto' }, { id: 'kyoto', title: 'Kioto' }], trunkId: 'trunk', hasMore: false }
  const groups = trunkGroups(page, {}, 'trunk')
  const ids = trunkIds(page, groups)
  assert.equal(runningOnTrunk(groups, ids, { garden: 'faro', kyoto: 'faro' }), 'kyoto')
  assert.equal(runningOnTrunk(groups, ids, { garden: 'faro', 'task-of-a-routine': 'faro' }), 'garden')
  assert.equal(runningOnTrunk(groups, ids, { 'another-agent': 'x' }), undefined)
  // Before the trunk's page arrives, the conversation on screen is still there to stop (and to lock).
  const early = trunkIds(undefined, undefined, 'kyoto')
  assert.deepEqual([...early], ['kyoto'])
  assert.equal(runningOnTrunk(undefined, early, { kyoto: 'faro' }), 'kyoto')
})

test('a reconnect reads again the earlier pages she had opened, up to the first message she had', async () => {
  const page = (from: number, to: number, hasMore: boolean): StreamPage => ({
    messages: Array.from({ length: to - from + 1 }, (_, i) => message('trunk', `m${from + i}`, from + i)), branches: [], trunkId: 'trunk', hasMore,
  })
  const asked: number[] = []
  const before = async (seq: number) => { asked.push(seq); return page(Math.max(1, seq - 80), seq - 1, seq - 80 > 1) }
  const back = await readBackTo(page(200, 279, true), 41, before)
  assert.deepEqual(asked, [200, 120])
  assert.equal(back?.messages[0]?.seq, 40)
  assert.equal(back?.messages.at(-1)?.seq, 279)
  assert.ok(back?.messages.every((m, i, all) => i === 0 || m.seq === all[i - 1]!.seq + 1), 'nothing missing or repeated')
  // Nothing opened further up, or a read given up: the latest page alone, or nothing.
  assert.equal((await readBackTo(page(200, 279, true), undefined, before))?.messages[0]?.seq, 200)
  assert.equal(await readBackTo(page(200, 279, true), 41, async () => undefined), undefined)
})

/** The real store module, with its rendering-free dependencies (as ui/test/auditoria4-chat.test.ts loads it). */
function store() {
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/api/store.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code
  const noop = () => {}
  const dependencies: Record<string, unknown> = {
    './motion': { rafCoalesce: (f: any) => Object.assign(f, { cancel: noop, flush: noop }) },
    './messages-merge': merging,
    './drafts.ts': { releaseUnsent: noop },
    '../i18n/index.ts': { t: (key: string) => key },
    '../../../shared/vault-chat.ts': { isVaultSecretText: () => false, isOneTimeCodeText: () => false },
  }
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => dependencies[name] ?? {}, crypto: { randomUUID: () => 'fixture-request' }, setTimeout, clearTimeout, AbortController, Date, URL })
  return module.exports
}

test('words written in the trunk say so and what she saw; an older Mac still gets the conversation on screen', async () => {
  const s = store()
  const sent: { path: string; body: any }[] = []
  s.attachClient({ close() {}, onStatus() {}, on() {}, connect() {}, waitForReady: async () => true,
    post: async (path: string, body: any) => { sent.push({ path, body }); return { messageId: 'stored', conversationId: 'kyoto' } } })
  const r = await s.sendRoutedMessage('trunk', { text: 'En un ryokan', images: [] }, { trunk: true, seenSeq: 42 })
  assert.equal(r.ok, true)
  assert.equal(r.conversationId, 'kyoto')
  assert.equal(sent[0]?.path, '/api/faro/messages')
  assert.equal(sent[0]?.body.trunk, true)
  assert.equal(sent[0]?.body.seenSeq, 42)
  assert.equal(sent[0]?.body.currentBranchId, 'trunk')
  // Pinned to a branch: no trunk to decide from.
  await s.sendRoutedMessage('garden', { text: 'sí', images: [] }, { pinnedBranchId: 'garden' })
  assert.equal(sent[1]?.body.trunk, undefined)
  assert.equal(sent[1]?.body.branchId, 'garden')
  s.detachClient()
})

test('two branches at work at once show as two turns, not cut into alternating stretches; Faro writing hours later begins its own', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString()
  const row = (conversationId: string, id: string, seq: number, role: Message['role'], min: number) => message(conversationId, id, seq, { role, createdAt: at(min) })
  const page: StreamPage = {
    messages: [
      row('kyoto', 'k-asks', 1, 'user', 0), row('kyoto', 'k-step', 2, 'assistant', 0),
      row('garden', 'g-asks', 3, 'user', 1), row('kyoto', 'k-read', 4, 'tool', 1),
      row('garden', 'g-answer', 5, 'assistant', 2), row('kyoto', 'k-answer', 6, 'assistant', 3),
      // Three hours later, Faro writes in the trip on its own.
      row('kyoto', 'k-later', 7, 'assistant', 180),
    ],
    branches: [{ id: 'kyoto', title: 'Kioto' }, { id: 'garden', title: 'Huerto' }], trunkId: 'trunk', hasMore: false,
  }
  const groups = trunkGroups(page, {}, 'trunk')
  // The garden's turn ended first; the trip's, still moving, comes last, and Faro's later words join it.
  assert.deepEqual(groups.filter((g) => g.rows.length).map((g) => [g.id, g.rows.map((m) => m.id)]), [
    ['garden', ['g-asks', 'g-answer']],
    ['kyoto', ['k-asks', 'k-step', 'k-read', 'k-answer', 'k-later']],
  ])
  // What moved last is at the bottom: the branch the Mac weighs her trunk words against (trunkSeen).
  const bottom = groups.filter((g) => g.rows.length).at(-1)!
  assert.equal(bottom.rows.at(-1)?.seq, trunkSeen(groups))
})

test('a continuation of a turn (her yes to a card, Faro\'s answer) comes to the bottom, under another branch\'s later turn', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString()
  const row = (conversationId: string, id: string, seq: number, role: Message['role'], min: number, hidden = false) => message(conversationId, id, seq, { role, createdAt: at(min), hidden })
  const page: StreamPage = {
    messages: [
      row('kyoto', 'k-asks', 1, 'user', 0), row('kyoto', 'k-asked', 2, 'assistant', 0),
      row('garden', 'g-asks', 3, 'user', 1), row('garden', 'g-answer', 4, 'assistant', 1),
      row('kyoto', 'k-yes', 5, 'user', 2, true), row('kyoto', 'k-done', 6, 'assistant', 3),
    ],
    branches: [{ id: 'kyoto', title: 'Kioto' }, { id: 'garden', title: 'Huerto' }], trunkId: 'trunk', hasMore: false,
  }
  const groups = trunkGroups(page, {}, 'trunk').filter((g) => g.rows.length)
  assert.deepEqual(groups.map((g) => g.id), ['garden', 'kyoto'])
  assert.equal(groups.at(-1)?.rows.at(-1)?.id, 'k-done')
})
