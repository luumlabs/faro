import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, useRef } from 'react'
import { FakeElement, FakeEvent, installDom, settle } from './support/dom.ts'
import { load } from './support/render.ts'
import { withWindowAsks } from './support/window.ts'

/*
 * The thread of a conversation scrolls only down and up. Dragging a selection to the edge of the screen can nudge it
 * sideways on WebKit and Chromium, and the chat would sit off to one side with its words cut: the thread puts itself
 * back (chat/follow.ts). Her vertical scroll is left alone.
 */

const { useFollowEnd } = await load<{ useFollowEnd: (o: object) => { onScroll: () => void } }>('src/chat/follow.ts')
const dom = installDom()
withWindowAsks(dom)
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

function Thread() {
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const tail = useRef<HTMLDivElement>(null)
  const { onScroll } = useFollowEnd({ scroller, content, tail, hold: false, resetKey: 'cnv' })
  return createElement('div', { ref: scroller, className: 'thread', onScroll }, createElement('div', { ref: content, className: 'thread-in' }), createElement('div', { ref: tail }))
}

async function mount(t: TestContext) {
  const host = dom.document.body.appendChild(dom.document.createElement('div'))
  const root = createRoot(host as unknown as Element)
  flushSync(() => root.render(createElement(Thread)))
  await settle()
  t.after(() => {
    root.unmount()
    host.parentNode?.removeChild(host)
  })
  return host.querySelector('.thread')!
}
const scroll = (el: FakeElement) => el.dispatchEvent(new FakeEvent('scroll', { bubbles: false, cancelable: false }))

test('a selection dragged to the edge that moves the thread sideways is put back, and only that', async (t) => {
  const thread = await mount(t)
  Object.assign(thread, { scrollHeight: 2000, clientHeight: 600 })
  thread.scrollTop = 1400
  thread.scrollLeft = 24
  scroll(thread)
  assert.equal(thread.scrollLeft, 0, 'back in its column')
  assert.equal(thread.scrollTop, 1400, 'where she was reading is not touched')
})

test('a scroll that is only vertical changes nothing sideways', async (t) => {
  const thread = await mount(t)
  Object.assign(thread, { scrollHeight: 2000, clientHeight: 600 })
  thread.scrollTop = 900
  scroll(thread)
  assert.equal(thread.scrollLeft, 0)
  assert.equal(thread.scrollTop, 900)
})
