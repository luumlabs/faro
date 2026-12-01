/*
 * «Listo, sigue» answers for the hold the card was drawn with (carried from ui/test/browser-handback-actions.test.ts;
 * the action is now components/chat/live.ts `returnBrowser`, run here against the server's real route and bridge).
 * She can only confirm what she saw: a hold that arrived after the card was drawn is never given back by its button.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { BrowserBridge } from '../../server/src/services/bridge.ts'
import { browserRoutes } from '../../server/src/api/browser.ts'
import { returnBrowser } from '../src/components/chat/live.ts'

function fixture() {
  const bridge = new BrowserBridge()
  const desktop = new EventEmitter() as any
  desktop.readyState = 1
  desktop.close = () => {}
  desktop.sent = []
  desktop.send = (raw: string) => desktop.sent.push(JSON.parse(raw))
  bridge.attach(desktop)
  const key = 'cnv_fixture'
  const control = (controlId: string) => desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: key, holder: 'person', controlId, reason: 'handoff' }))
  const route = browserRoutes({ bridge } as any).find((r) => r.path.endsWith('/return'))!
  const posts: { path: string; body: any }[] = []
  const post = async <T,>(path: string, body?: unknown): Promise<T> => {
    posts.push({ path, body })
    return (await route.handler({ params: { key }, body, query: new URLSearchParams() })) as T
  }
  return { bridge, desktop, key, control, posts, post }
}

test('the button drawn for one hold cannot give back a newer one', async () => {
  const { bridge, desktop, key, control, posts, post } = fixture()
  const first = 'fixture-control-first'
  const next = 'fixture-control-newer'
  control(first)
  // The card was drawn with the first hold; a newer one arrives before her tap, and she has not seen it.
  control(next)
  await assert.rejects(returnBrowser(post, key, first))
  assert.equal(posts[0]!.path, '/api/browser/cnv_fixture/return')
  assert.deepEqual(posts[0]!.body, { controlId: first })
  assert.equal(bridge.control(key)?.controlId, next, 'she still holds the window')
  assert.equal(desktop.sent.filter((m: any) => m.op === 'handback').length, 0)
})

test('a card drawn before any hold id was known cannot give anything back', async () => {
  const { bridge, desktop, key, control, post } = fixture()
  control('fixture-control-first')
  await assert.rejects(returnBrowser(post, key, undefined))
  assert.ok(bridge.control(key))
  assert.equal(desktop.sent.filter((m: any) => m.op === 'handback').length, 0)
})

test('the card binds the hold when it is drawn, and drops her pending input before asking', () => {
  const card = readFileSync(new URL('../src/chat/Handoff.tsx', import.meta.url), 'utf8')
  // The hold comes from the render (a hook's value), not from the store at the moment of the click.
  assert.match(card, /const controlId = control\?\.controlId\n/)
  assert.ok(!/getState\(\)/.test(card), 'nothing in the card reads the store at click time')
  const giveBack = card.slice(card.indexOf('const giveBack = async () => {'), card.indexOf('const label ='))
  assert.ok(giveBack.indexOf('stage.current?.cancel()') > 0 && giveBack.indexOf('stage.current?.cancel()') < giveBack.indexOf('returnBrowser(api().post, conversationId, controlId)'))
})

test('«Te toca» can be answered in her own words: the message goes first, then the control', () => {
  // «Listo, sigue» alone told Faro nothing («no me llega el código», «ya entré, pero pide otra cosa»). The line under
  // the button sends her words and gives the control back; sent after the control, Faro could act before reading them.
  const card = readFileSync(new URL('../src/chat/Handoff.tsx', import.meta.url), 'utf8')
  const say = card.slice(card.indexOf('function Say('), card.indexOf('/** The Mac she took from the live picture'))
  assert.match(say, /if \(!\(await sendMessage\(conversationId, \{ text: words, images: \[\] \}\)\)\) return\n\s*setText\(''\)\n\s*await giveBack\(\)/)
  // Only while Faro waits on her: a window she took herself has the composer, which already starts a turn.
  assert.match(card, /\{turn && <Say conversationId=\{conversationId\} busy=\{busy\} giveBack=\{giveBack\} \/>\}/)
  assert.match(card, /<Say conversationId=\{conversationId\} busy=\{busy \|\| view\.busy\} giveBack=\{giveBack\} \/>/)
})
