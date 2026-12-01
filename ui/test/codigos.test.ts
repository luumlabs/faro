import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyCodeWait, codePlace, codesFrom } from '../src/api/codes.ts'
import { group, type ChatMessage } from '../src/components/chat/turn.ts'
import { words } from '../src/components/chat/steps.ts'
import { codeGiven, codeInChat } from '../../shared/code-given.ts'

/*
 * Her verification codes in the apps (16 Nov 2026): a page or an app of Faro's waits for one, every app shows a box
 * for it, and a code she writes in the chat goes there instead of to Faro. Only where it waits is ever on this
 * screen: a code never comes back from the Mac, and her bubble shows it masked. Every value here is invented.
 */

test('what waits for a code, as the Mac says it: by conversation, replaced whole on connect, kept current by its event', () => {
  const codes = codesFrom([
    { conversationId: 'c1', id: 'w1', kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', looking: true, since: 1 },
    { conversationId: 'c2', id: 'w2', kind: 'handoff', surface: 'mac', place: 'Acme', looking: false, since: 2 },
    { id: 'sin-conversacion', place: 'x' },
    null,
  ])
  assert.deepEqual(Object.keys(codes), ['c1', 'c2'])
  assert.deepEqual(codes.c1, { id: 'w1', kind: 'field', surface: 'browser', place: 'cuenta.ejemplo.com', web: true, looking: true, since: 1 })
  assert.equal(codes.c2!.web, false, 'an app of hers')
  assert.equal(codes.c2!.kind, 'handoff')
  assert.deepEqual(codesFrom('nada'), {})
  // A box opens, another replaces it, and it closes.
  const opened = applyCodeWait({}, { type: 'code.waiting', conversationId: 'c3', wait: { id: 'w3', kind: 'field', surface: 'browser', place: 'otro.example', looking: false, since: 3 } })
  assert.equal(opened.c3!.place, 'otro.example')
  const closed = applyCodeWait(opened, { type: 'code.waiting', conversationId: 'c3', wait: null })
  assert.deepEqual(closed, {})
  assert.equal(applyCodeWait(opened, { type: 'code.waiting' }), opened, 'an event with no conversation changes nothing')
})

test('where a code goes, as the box names it: a site as it is, an app by its name (an id by its last part)', () => {
  assert.equal(codePlace({ surface: 'browser', place: 'cuenta.ejemplo.com' }), 'cuenta.ejemplo.com')
  assert.equal(codePlace({ surface: 'mac', place: 'Acme' }), 'Acme')
  assert.equal(codePlace({ surface: 'mac', place: 'com.ejemplo.Acme' }), 'Acme')
  // A page of her own browser on the Mac: its site, as it is.
  assert.equal(codePlace({ surface: 'mac', place: 'cuenta.ejemplo.com', web: true }), 'cuenta.ejemplo.com')
  assert.equal(codesFrom([{ conversationId: 'c4', id: 'w4', kind: 'handoff', surface: 'mac', place: 'cuenta.ejemplo.com', web: true, looking: false, since: 4 }]).c4!.web, true)
})

test('a code in the chat is one only when it is nothing else: the composer and the Mac read it the same way', () => {
  assert.equal(codeGiven('482 913'), '482913')
  assert.equal(codeGiven('el código es X7K9-Q2'), 'X7K9Q2')
  assert.equal(codeGiven('sigue con lo que estabas haciendo'), undefined)
  // Written in the chat, her short replies stay hers while a code waits; the box under the card takes any code.
  for (const said of ['ok 15', 'room 101', 'tengo 2fa', 'gato1234']) assert.equal(codeInChat(said), undefined, said)
  assert.equal(codeInChat('482 913'), '482913')
  assert.equal(codeGiven('x7k9q2'), 'x7k9q2')
  assert.equal(codeInChat('x7k9q2'), undefined)
})

test('her bubble with a code she gave is hers in the thread, masked, though nothing reads it as her words', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 16, 18, 0, s)).toISOString()
  const msg = (seq: number, over: Partial<ChatMessage>): ChatMessage => ({ id: `m${seq}`, seq, conversationId: 'c', role: 'user', content: '', reasoning: '', source: 'mac', hidden: false, createdAt: at(seq), ...over })
  const turns = group([msg(1, { content: 'Entra en mi cuenta' }), msg(2, { role: 'assistant', source: 'agent', content: 'Voy.' }), msg(3, { source: 'code', content: '••••••', codePlace: 'cuenta.ejemplo.com' })])
  assert.deepEqual(turns.map((t) => t.kind), ['user', 'agent', 'user'])
  assert.equal(turns[2]!.messages[0]!.content, '••••••')
})

test('the step that waits for a code says so, and never what it is', () => {
  const [kind, said] = words('browser_code', { ref: 'e3' })
  assert.equal(kind, 'code')
  assert.equal(words('mac_code')[0], 'code')
  assert.ok(said.doing && said.did)
})
