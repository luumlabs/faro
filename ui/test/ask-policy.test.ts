import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askContract, choiceAllowed, choiceOnly, mergeAskRevision, protectsConversation, readChoice, reviewedVaultChoice, vaultReviewRequired } from '../src/api/ask-policy.ts'
import { readVaultEditReview } from '../../shared/vault-edit-review.ts'
import { createDrafts, type DraftStorage } from '../src/api/drafts.ts'

const ordinary = { id: 'fixture', status: 'open', conversationId: 'chat', options: [{ id: 'o1' }], updatedAt: '2026-11-07T12:00:00.000Z' }
const privateAsk = { ...ordinary, replyPolicy: 'choice_only' as const, originConversationId: 'origin', options: [{ id: 'private-v1-ready' }, { id: 'private-v1-wait' }] }
const review = { token: '12345678-1234-1234-1234-123456789abc', changes: [{ itemId: 'synthetic', name: 'Personal account', username: 'sample@example.test', currentSites: ['old.example.test'], newName: 'Travel account', sites: ['new.example.test'] }] }
const vaultAsk = { ...ordinary, vaultEdit: review, options: [{ id: 'vault-apply' }, { id: 'vault-decline' }] }

test('vault decisions require a full rendered review and its original token for either action', () => {
  for (const option of ['vault-apply', 'vault-decline']) {
    assert.equal(reviewedVaultChoice(vaultAsk, { option }, review.token), true)
    assert.equal(reviewedVaultChoice(vaultAsk, { option }), false)
    assert.equal(reviewedVaultChoice(vaultAsk, { option }, '87654321-1234-1234-1234-123456789abc'), false)
    assert.equal(reviewedVaultChoice({ ...vaultAsk, vaultEdit: undefined }, { option }, review.token), false)
    assert.equal(reviewedVaultChoice({ ...vaultAsk, status: 'expired' }, { option }, review.token), false)
  }
})

test('vault review cannot be postponed or answered with text, and does not block chat drafts', () => {
  assert.equal(vaultReviewRequired(vaultAsk), true)
  assert.equal(vaultReviewRequired({ ...vaultAsk, vaultEdit: undefined }), true)
  assert.equal(choiceOnly(vaultAsk as { replyPolicy?: 'choice_only' }), false)
  assert.equal(protectsConversation(vaultAsk, 'chat'), false)
  for (const c of [{ later: true as const }, { text: 'Yes' }, { option: 'o1' }]) assert.equal(choiceAllowed(vaultAsk, c), false)
  assert.equal(choiceAllowed({ ...vaultAsk, options: [...vaultAsk.options, { id: 'o1' }] }, { option: 'o1' }), false)
})

test('a revised token or visible field cancels the old UI activity; an answer echo does not', () => {
  assert.notEqual(askContract(vaultAsk), askContract({ ...vaultAsk, vaultEdit: { ...review, token: '87654321-1234-1234-1234-123456789abc' } }))
  assert.notEqual(askContract(vaultAsk), askContract({ ...vaultAsk, vaultEdit: { ...review, changes: [{ ...review.changes[0], sites: ['changed.example.test'] }] } }))
  assert.equal(askContract(vaultAsk), askContract({ ...vaultAsk, status: 'answered' }))
})

test('a partial or legacy GET cannot strip a known vault review, nor reopen a closed one', () => {
  assert.equal(mergeAskRevision(vaultAsk, { ...vaultAsk, vaultEdit: undefined } as unknown as typeof vaultAsk), vaultAsk)
  assert.equal(mergeAskRevision(vaultAsk, ordinary), vaultAsk)
  const closed = { ...vaultAsk, status: 'answered', updatedAt: '2026-11-07T12:01:00.000Z' }
  assert.equal(mergeAskRevision(closed, vaultAsk), closed)
  assert.equal(mergeAskRevision(vaultAsk, closed), closed)
  const withdrawn = { ...vaultAsk, status: 'withdrawn' }
  assert.equal(mergeAskRevision(withdrawn, closed), withdrawn)
})

test('review parser retains long historical names and every site, rejects incomplete and duplicate items', () => {
  const long = { ...review, changes: [{ ...review.changes[0], name: 'A'.repeat(1000), sites: Array.from({ length: 20 }, (_, i) => `${i}.${'x'.repeat(230)}.example.test`) }] }
  assert.deepEqual(readVaultEditReview(long), long)
  for (const invalid of [null, {}, { ...review, token: '1234' }, { ...review, changes: [] }, { ...review, changes: [review.changes[0], review.changes[0]] }, { ...review, changes: [{ ...review.changes[0], sites: [] }] }]) assert.equal(readVaultEditReview(invalid), undefined)
})

test('legacy ordinary questions still accept postal and product codes and ordinary prose', () => {
  assert.equal(choiceOnly(ordinary as { replyPolicy?: 'choice_only' }), false)
  for (const text of ['10001', 'A-401-B', 'Prefiero el azul']) assert.equal(choiceAllowed(ordinary, readChoice({ text })!), true)
  assert.equal(choiceAllowed(ordinary, { later: true }), true)
})

test('private questions accept only a current option, never text, stale options or hiding the exit', () => {
  for (const c of [{ text: 'fixture password words' }, { text: '1234' }, { option: 'o1' }, { later: true as const }]) {
    assert.equal(choiceAllowed(privateAsk, c), false)
  }
  for (const option of ['private-v1-ready', 'private-v1-wait']) assert.equal(choiceAllowed(privateAsk, { option }), true)
  assert.equal(choiceAllowed({ ...privateAsk, status: 'answered' }, { option: 'private-v1-ready' }), false)
})

test('choice payloads reject hybrids before choosing the option branch', () => {
  for (const c of [{ option: 'private-v1-ready', text: 'fixture words' }, { later: true, text: 'fixture words' }, { text: 'a', extra: 1 }, {}, null, [], { text: ' ' }, { option: '' }, { later: false }]) assert.equal(readChoice(c), null)
  assert.deepEqual(readChoice({ text: '  ordinary words  ' }), { text: 'ordinary words' })
})

test('private scope includes origin and deferred open cards, but ends when server closes the card', () => {
  for (const id of ['chat', 'origin']) assert.equal(protectsConversation(privateAsk, id), true)
  for (const id of ['other', null, undefined]) assert.equal(protectsConversation(privateAsk, id), false)
  for (const status of ['answered', 'withdrawn', 'expired']) assert.equal(protectsConversation({ ...privateAsk, status }, 'chat'), false)
  assert.equal(protectsConversation(ordinary, 'chat'), false)
})

test('old GET and answer echoes never revoke policy; older private state cannot reopen a closed card', () => {
  const stale = { ...ordinary, updatedAt: '2026-11-07T13:00:00.000Z' }
  assert.equal(mergeAskRevision(privateAsk, stale), privateAsk)
  assert.equal(mergeAskRevision(stale, privateAsk), privateAsk)
  const closed = { ...privateAsk, status: 'answered', updatedAt: '2026-11-07T12:01:00.000Z' }
  assert.equal(mergeAskRevision(closed, privateAsk), closed)
  assert.equal(mergeAskRevision(privateAsk, closed), closed)
})

test('the UI contract changes on remediation or option replacement, not an answer echo', () => {
  assert.notEqual(askContract(ordinary), askContract(privateAsk))
  assert.notEqual(askContract(privateAsk), askContract({ ...privateAsk, options: [{ id: 'replacement' }] }))
  assert.equal(askContract(privateAsk), askContract({ ...privateAsk, status: 'answered' }))
})

function memoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v) }, removeItem: (k) => { map.delete(k) }, key: (i) => [...map.keys()][i] ?? null, get length() { return map.size } }
}

test('a policy transition removes disk and pending drafts only in affected chats', () => {
  const s = memoryStorage(), d = createDrafts({ storage: () => s })
  d.writeDraft('chat', false, 'fixture passphrase with multiple words')
  d.flushDrafts()
  d.writeDraft('origin', false, 'pending fixture words')
  d.writeDraft('other', false, 'ordinary draft')
  d.setBlockedConversations(['chat', 'origin'])
  d.flushDrafts()
  assert.equal(d.readDraft('chat'), '')
  assert.equal(d.readDraft('origin'), '')
  assert.equal(d.readDraft('other'), 'ordinary draft')
  assert.equal(s.map.has('faro.draft.chat'), false)
  assert.equal(s.map.has('faro.draft.origin'), false)
  assert.ok(!JSON.stringify([...s.map]).includes('fixture'))
})

test('private policy survives reload before asks load, and cannot rehydrate or persist a new draft', () => {
  const s = memoryStorage(), d = createDrafts({ storage: () => s })
  d.setBlockedConversations(['chat'])
  // An old client may have left a copy before the current policy was known.
  s.setItem('faro.draft.chat', JSON.stringify({ t: 'synthetic words', at: Date.now() }))
  const reload = createDrafts({ storage: () => s })
  assert.equal(reload.readDraft('chat'), '')
  reload.writeDraft('chat', false, 'new synthetic words')
  reload.flushDrafts()
  assert.equal(s.map.has('faro.draft.chat'), false)
  reload.setBlockedConversations([])
  reload.writeDraft('chat', false, 'ordinary message after explicit exit')
  reload.flushDrafts()
  assert.equal(reload.readDraft('chat'), 'ordinary message after explicit exit')
})

test('private policy also clears the storage-unavailable memory fallback', () => {
  const d = createDrafts({ storage: () => null })
  d.writeDraft('chat', false, 'memory fixture')
  d.flushDrafts()
  d.setBlockedConversations(['chat'])
  d.setBlockedConversations([])
  assert.equal(d.readDraft('chat'), '')
})
