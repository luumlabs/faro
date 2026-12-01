/*
 * Watching a live view: each view owns its subscription, the server hears one aggregate per window, and
 * taking or giving back control never stops the stream in between.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LiveWatches } from '../src/api/live-watch.ts'
import { turnSurface } from '../src/api/live-preview.ts'
import { liveCursor } from '../../shared/live-cursor.ts'

for (const type of ['watch', 'computer.watch'] as const)
  test(`${type}: closing one view preserves another's, reconnect does not duplicate owners`, () => {
    const messages: any[] = []
    const w = new LiveWatches((m) => messages.push(m), type)
    w.set('chat', 'peek', true)
    w.set('chat', 'stage', true, true)
    w.set('chat', 'stage', false)
    assert.equal(messages.at(-1).on, true)
    assert.equal(messages.at(-1).drive, false)
    w.replay()
    w.set('chat', 'peek', true)
    w.set('chat', 'peek', false)
    assert.equal(messages.at(-1).on, false)
    w.replay()
    assert.equal(messages.at(-1).on, false)
  })

test('taking and returning control updates the same subscription: never an «off» in between', () => {
  const messages: any[] = []
  const w = new LiveWatches((m) => messages.push(m), 'watch')
  // What chat/Live.tsx's stage says as she takes the window and gives it back.
  w.set('chat', 'stage', true, false)
  w.set('chat', 'stage', true, true)
  w.set('chat', 'stage', true, false)
  assert.deepEqual(messages.map((m) => [m.on, m.drive]), [[true, false], [true, true], [true, false]])
  w.set('chat', 'stage', false)
  assert.deepEqual([messages.at(-1).on, messages.at(-1).drive], [false, false])
})

test('a picture that leaves the screen releases only its own watch; the window is named by its conversation', () => {
  const messages: any[] = []
  const w = new LiveWatches((m) => messages.push(m), 'watch')
  w.set('a', 'peek', true)
  w.set('b', 'stage', true, true)
  w.set('a', 'peek', false)
  assert.deepEqual(messages.at(-1), { type: 'watch', sessionKey: 'a', on: false, drive: false, private: false })
  // After a reconnect only what is still on screen is asked for again, with its driving.
  messages.length = 0
  w.replay()
  assert.deepEqual(messages, [{ type: 'watch', sessionKey: 'b', on: true, drive: true, private: false }])
  w.clear()
  messages.length = 0
  w.replay()
  assert.equal(messages.length, 0)
})

test('the picture under the line follows the surface Faro is on now, and never an operation that was cancelled', () => {
  const row = (name: string, state = 'running') => ({ step: { name }, state })
  assert.equal(turnSurface([row('web_search', 'done')]), undefined)
  assert.equal(turnSurface([row('browser_open', 'done'), row('browser_click')]), 'browser')
  assert.equal(turnSurface([row('browser_open', 'done'), row('mac_click')]), 'computer')
  assert.equal(turnSurface([row('mac_click', 'done'), row('mac_apps')]), 'computer', 'listing apps is not a window to look at')
  assert.equal(turnSurface([row('mac_click', 'done'), row('browser_open', 'stopped')]), undefined)
  assert.equal(turnSurface([row('browser_open', 'declined')]), undefined)
})

test('cursor validates finite bounded coordinates and drops arbitrary metadata', () => {
  assert.equal(liveCursor({ x: NaN, y: 0, sequence: 1, pressed: true }), undefined)
  assert.equal(liveCursor({ x: 2, y: 0, sequence: 1, pressed: true }), undefined)
  assert.deepEqual(liveCursor({ x: 0.2, y: 0.3, sequence: 4, pressed: true, secret: 'FAKE-private' }), { x: 0.2, y: 0.3, sequence: 4, pressed: true })
})
