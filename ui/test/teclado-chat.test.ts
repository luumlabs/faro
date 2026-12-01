import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chatLift, COMPOSER_OPEN_PAD, ridePlan } from '../src/api/keyboard.ts'

/*
 * The chat rides the iPhone's keyboard without being laid out while it moves (api/keyboard.ts `rideChats`): it
 * slides, and layout changes once. These pin the arithmetic and that no stylesheet animates the chat's size again.
 */

test('how far the chat stands above its resting place: the keyboard, less the room the composer gives back', () => {
  // 14 px + 34 px of home indicator at rest, 8 px with the keyboard up.
  assert.equal(chatLift(336, 48), 336 - (48 - COMPOSER_OPEN_PAD))
  assert.equal(chatLift(0, 48), 0)
  // A keyboard shorter than what the composer gives back lifts nothing (never a negative lift).
  assert.equal(chatLift(20, 48), 0)
  // A composer that rests no lower than its open padding gives nothing back.
  assert.equal(chatLift(300, 4), 300)
})

test('rising: slide first and lay out on landing; falling: lay out first, slid so nothing moves, then slide down', () => {
  assert.deepEqual(ridePlan(0, 296), { first: 'slide', slide: 296, scroll: 296 })
  assert.deepEqual(ridePlan(296, 0), { first: 'layout', slide: 296, scroll: -296 })
  // The keyboard grows (the emoji keyboard) or shrinks a little while up.
  assert.deepEqual(ridePlan(296, 340), { first: 'slide', slide: 44, scroll: 44 })
  assert.deepEqual(ridePlan(340, 296), { first: 'layout', slide: 44, scroll: -44 })
  // Turned back before it landed (layout never changed): it slides back to where it was, and nothing scrolls.
  assert.deepEqual(ridePlan(0, 0), { first: 'slide', slide: 0, scroll: 0 })
})

test('the chat is never laid out on every frame of the keyboard: only `translate` is animated with it', () => {
  const css = readFileSync(new URL('../src/styles/chat.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(css, /transition:[^;]*padding[^;]*var\(--kb/)
  assert.match(css, /:root\[data-phone\] \.chat \{\s*padding-bottom: var\(--kb-pad, 0px\);\s*\}/)
  assert.match(css, /translate: 0 calc\(-1 \* var\(--kb-shift, 0px\)\);\s*transition: translate var\(--kb-shift-dur, 0ms\) var\(--kb-ease, ease\);/)
  assert.match(css, /html\.kb-landed \.composer-wrap \{\s*padding-bottom: 8px;/)
})

test('Cmd or Ctrl+Return sends on the phone and the iPad; Return alone writes a line there and sends on the Mac', async () => {
  const { sendsOnKey } = await import('../src/components/chat/composer-keys.ts')
  const key = (o: Partial<Record<'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'isComposing', any>>) => ({ key: 'Enter', shiftKey: false, metaKey: false, ctrlKey: false, isComposing: false, ...o })
  assert.equal(sendsOnKey(key({}), false), true)
  assert.equal(sendsOnKey(key({ shiftKey: true }), false), false)
  assert.equal(sendsOnKey(key({ isComposing: true }), false), false)
  assert.equal(sendsOnKey(key({}), true), false, 'the on-screen return key writes a new line')
  assert.equal(sendsOnKey(key({ metaKey: true }), true), true)
  assert.equal(sendsOnKey(key({ ctrlKey: true }), true), true)
  assert.equal(sendsOnKey(key({ metaKey: true, isComposing: true }), true), false)
  assert.equal(sendsOnKey(key({ key: 'a', metaKey: true }), true), false)
})
