import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resumeDrafts } from '../src/api/drafts-resume.ts'

const NOW = 1_000

test('after a reconnect the reply on screen is the server\'s whole draft, not ours with a hole', () => {
  const local = { c1: { messageId: 'm1', text: 'Hola, Ma', reasoning: '', tools: [], at: 5 } }
  const server = { c1: { messageId: 'm1', text: 'Hola, Marta. Te cuento lo que encontré', reasoning: 'pienso', tools: ['web_search'] } }
  assert.deepEqual(resumeDrafts(local, server, ['c1'], NOW), { c1: { messageId: 'm1', text: 'Hola, Marta. Te cuento lo que encontré', reasoning: 'pienso', tools: ['web_search'], at: NOW } })
})

test('a reply saved while we were away leaves no tail: running without a draft is an empty one, not running is none', () => {
  const local = {
    saved: { messageId: 'm1', text: 'un trozo viejo', reasoning: '', tools: [], at: 5 },
    over: { messageId: 'm9', text: 'otro trozo', reasoning: '', tools: [], at: 6 },
  }
  const out = resumeDrafts(local, {}, ['saved'], NOW)
  assert.deepEqual(out, { saved: { text: '', reasoning: '', tools: [], at: 5 } })
})

test('a conversation we had nothing for gets its draft too, and background passes are never shown', () => {
  const server = { c2: { messageId: 'm2', text: 'nuevo', reasoning: '', tools: [] }, bg: { messageId: 'm3', text: 'vigía', reasoning: '', tools: [] } }
  const out = resumeDrafts({}, server, ['c2', 'bg'], NOW, (id) => id === 'bg')
  assert.deepEqual(Object.keys(out), ['c2'])
  assert.equal(out.c2?.text, 'nuevo')
})

test('a server that sends no drafts leaves ours alone; a malformed draft is not shown as text', () => {
  const local = { c1: { messageId: 'm1', text: 'sigo', reasoning: '', tools: [], at: 5 } }
  assert.equal(resumeDrafts(local, undefined, ['c1'], NOW), local)
  assert.equal(resumeDrafts(local, [], ['c1'], NOW), local)
  const out = resumeDrafts({}, { c1: { messageId: 'm1', text: { html: '<b>x</b>' }, reasoning: 7, tools: ['ok', 3] }, c2: 'no' }, ['c1', 'c2'], NOW)
  assert.deepEqual(out.c1, { messageId: 'm1', text: '', reasoning: '', tools: ['ok'], at: NOW })
  assert.deepEqual(out.c2, { text: '', reasoning: '', tools: [], at: NOW })
})

test('the store takes the drafts from ready (wiring)', () => {
  const src = readFileSync(new URL('../src/api/store.ts', import.meta.url), 'utf8')
  assert.match(src, /case 'ready':[\s\S]{0,400}resumeDrafts\(s\.drafts, e\.drafts/)
})
