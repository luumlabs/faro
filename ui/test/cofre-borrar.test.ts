import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import * as policy from '../src/api/ask-policy.ts'
import * as vaultChat from '../../shared/vault-chat.ts'
import * as vaultReview from '../../shared/vault-edit-review.ts'
import * as glyphs from '../../shared/agent-glyphs.ts'
import * as words from '../src/words.ts'
import { readVaultEditReview, vaultApplies } from '../../shared/vault-edit-review.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

/*
 * Borrar fichas del Cofre desde el chat (16 nov), por este lado: la tarjeta trae entero lo que se borraría (nunca un
 * secreto), «Borrar esta» es un botón de la tarjeta y va firmado desde el iPhone como «Aplicar». Valores inventados.
 */

const TOKEN = '12345678-1234-1234-1234-123456789abc'
const plain = (x: unknown) => JSON.parse(JSON.stringify(x))
const removal = (over: Record<string, unknown> = {}) => ({ itemId: 'vlt_a', name: 'Correo 3', username: 'fixture@example.test', currentSites: ['mail.example'], remove: true as const, savedAt: '2026-03-01T09:00:00.000Z', ...over })
const edit = { itemId: 'vlt_c', name: 'Tienda', username: null, currentSites: ['shop.example'], newName: 'Compras' }

test('the review reads a deletion and a card that asks her to pick, and nothing that mixes them up', () => {
  const one = { token: TOKEN, changes: [removal()] }
  assert.deepEqual(readVaultEditReview(one), one)
  const pass = { token: TOKEN, changes: [removal({ pass: true })] }
  assert.deepEqual(readVaultEditReview(pass), pass)
  const pick = { token: TOKEN, pick: true, changes: [removal(), removal({ itemId: 'vlt_b', name: 'Correo 4', savedAt: '2026-03-02T09:00:00.000Z' })] }
  assert.deepEqual(readVaultEditReview(pick), pick)
  assert.ok(readVaultEditReview({ token: TOKEN, changes: [edit, removal()] }), 'one card can rename one entry and delete another')
  for (const bad of [
    { token: TOKEN, changes: [removal({ newName: 'Otro' })] },
    { token: TOKEN, changes: [removal({ sites: ['x.example'] })] },
    { token: TOKEN, changes: [removal({ remove: 'yes' })] },
    { token: TOKEN, changes: [removal({ savedAt: 'ayer' })] },
    { token: TOKEN, changes: [{ ...edit, pass: true }] },
    { token: TOKEN, pick: true, changes: [removal()] },
    { token: TOKEN, pick: true, changes: [removal(), edit] },
    { token: TOKEN, pick: 'yes', changes: [removal(), removal({ itemId: 'vlt_b' })] },
  ]) assert.equal(readVaultEditReview(bad), undefined, JSON.stringify(bad))
})

const pickAsk = { id: 'ask_1', status: 'open', conversationId: 'cnv_1', options: [{ id: 'vault-pick-0' }, { id: 'vault-pick-1' }, { id: 'vault-decline' }], vaultEdit: { token: TOKEN, pick: true as const, changes: [removal(), removal({ itemId: 'vlt_b' })] } }

test('each «Borrar esta» is a decision of the card alone, and every button that deletes takes her proof', () => {
  assert.equal(policy.isVaultOption('vault-pick-1'), true)
  assert.equal(policy.choiceAllowed(pickAsk, { option: 'vault-pick-1' }), true)
  assert.equal(policy.choiceAllowed(pickAsk, { option: 'vault-apply' }), false, 'not an option of a card that asks her to pick')
  assert.equal(policy.choiceAllowed(pickAsk, { text: 'la primera' }), false)
  assert.equal(policy.choiceAllowed(pickAsk, { later: true }), false)
  assert.equal(policy.reviewedVaultChoice(pickAsk, { option: 'vault-pick-0' }, TOKEN), true)
  assert.equal(policy.reviewedVaultChoice(pickAsk, { option: 'vault-pick-0' }), false)
  for (const option of ['vault-apply', 'vault-pick-0', 'vault-pick-12']) assert.equal(vaultApplies(option), true, option)
  for (const option of ['vault-decline', 'vault-pick-', 'vault-pick-123', ['vault-pick-0'], undefined]) assert.equal(vaultApplies(option), false, String(option))
})

/** asks.ts with its neighbours replaced: the server answers what it is told and keeps what it got, plain or signed. */
function asksModule(server: { ask: any; answered?: any; posted: { path: string; body: any }[]; signed: { path: string; body: any }[] }) {
  let state: any = { asks: [], agents: [] }
  const module = { exports: {} as any }
  const code = transformSync(readFileSync(new URL('../src/api/asks.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'cjs' }).code
  class ApiError extends Error {
    status = 0
  }
  const answer = (body: any) => server.answered ?? { ...server.ask, status: 'answered', answer: { option: body.option ?? null, label: 'x', text: null, at: new Date().toISOString() } }
  const deps: Record<string, unknown> = {
    './client': { ApiError },
    './store': {
      api: () => ({
        get: async () => server.ask,
        post: async (path: string, body: any) => {
          server.posted.push({ path, body })
          return answer(body)
        },
        signed: async (_method: string, path: string, body: any) => {
          server.signed.push({ path, body })
          return answer(body)
        },
      }),
      bump: () => {},
      getState: () => state,
      hasClient: () => true,
      setState: (f: any) => (state = { ...state, ...(typeof f === 'function' ? f(state) : f) }),
    },
    '../i18n/index.ts': { t: (k: string) => k },
    '../fmt': { weekday: () => 'lun' },
    './ask-policy': policy,
    './drafts': { blockedConversations: () => [], setBlockedConversations: () => {} },
    '../../../shared/vault-chat.ts': vaultChat,
    '../../../shared/vault-edit-review.ts': vaultReview,
    '../../../shared/agent-glyphs.ts': glyphs,
    '../words': words,
  }
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => deps[name] ?? {}, URLSearchParams, Date, JSON, console })
  return { asks: module.exports }
}

const rawPick = () => ({
  id: 'ask_1',
  agentId: 'agt_faro',
  conversationId: 'cnv_1',
  question: '¿Cuál borro del Cofre?',
  why: 'Varias fichas encajan con lo que pediste.',
  options: [
    { id: 'vault-pick-0', label: 'Borrar «Correo 3»', then: '', recommended: false },
    { id: 'vault-pick-1', label: 'Borrar «Correo 4»', then: '', recommended: false },
    { id: 'vault-decline', label: 'Ninguna', then: '', recommended: false },
  ],
  status: 'open',
  nivel: 'ahora',
  createdAt: '2026-11-16T09:00:00.000Z',
  updatedAt: '2026-11-16T09:00:00.000Z',
  expiresAt: '2026-11-16T21:00:00.000Z',
  vaultEdit: { token: TOKEN, pick: true, changes: [removal(), removal({ itemId: 'vlt_b', name: 'Correo 4', savedAt: '2026-03-02T09:00:00.000Z', pass: true })] },
})

test('what the server sends of a deletion reaches the card whole, and «Borrar esta» goes signed with the seal she saw', async () => {
  const server: { ask: any; answered?: any; posted: { path: string; body: any }[]; signed: { path: string; body: any }[] } = { ask: rawPick(), posted: [], signed: [] }
  const { asks } = asksModule(server)
  const rendered = asks.readAsk(rawPick())
  assert.deepEqual(plain(rendered.vaultEdit), rawPick().vaultEdit)
  // Whatever else a payload carried does not reach the store.
  assert.equal(asks.readAsk({ ...rawPick(), vaultEdit: { ...rawPick().vaultEdit, changes: rawPick().vaultEdit.changes.map((c) => ({ ...c, password: 'never' })) } }).vaultEdit.changes.some((c: any) => 'password' in c), false)
  asks.upsertAsk(rendered)
  await asks.answerAsk('ask_1', { option: 'vault-pick-1' }, rendered.vaultEdit.token)
  assert.deepEqual(plain(server.signed), [{ path: '/api/asks/ask_1/answer', body: { option: 'vault-pick-1', vaultEditToken: TOKEN } }])
  assert.equal(server.posted.length, 0)
})

test('the card draws each entry to delete with its own button when she has to pick, and says what Proton Pass keeps', () => {
  const card = readFileSync(new URL('../src/ui/AskCard.tsx', import.meta.url), 'utf8')
  assert.match(card, /choiceCard\.vaultPickThis/)
  assert.match(card, /choiceCard\.vaultFromPass/)
  assert.match(card, /choiceCard\.vaultRemoveForGood/)
  // When it was saved, with the hour: two alike saved the same day are told apart by it (16 Nov review).
  assert.match(card, /dayShort\(c\.savedAt\)[^\n]*clock\(c\.savedAt\)/)
  for (const key of ['vaultPickThis', 'vaultFromPass', 'vaultRemoveForGood', 'vaultSavedAt', 'vaultRemoved']) {
    assert.ok((es as any).choiceCard[key], `es ${key}`)
    assert.ok((en as any).choiceCard[key], `en ${key}`)
  }
})
