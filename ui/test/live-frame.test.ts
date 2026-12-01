/*
 * Which picture she is touching (the rule lives in components/chat/live.ts as FrameFence). A decoded image — not a frame's metadata, not a stream heartbeat — is the
 * authority for her gestures: a tap is sent only to the document, viewport and hold the picture on screen shows.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LIVE_FRAME_MAX_AGE } from '../src/api/live-preview.ts'
import { FrameFence, livePlace, liveSite, pageMoved, resetKeys, sentence, viewportSize, type FenceFrame } from '../src/components/chat/live.ts'

function mount() {
  let sequence = 0
  let time = 1000
  const fence = new FrameFence(() => `viewport-${++sequence}`, () => time)
  const image = { currentSrc: '', naturalWidth: 0, naturalHeight: 0, complete: false }
  let frame: FenceFrame = { received: time, viewId: 'a', data: 'PIXELS-A', mime: 'image/png', imageW: 1280, imageH: 800, controlId: 'hold-a' }
  let controlId = 'hold-a'
  // One render's answer: it speaks for the frame and the hold of that render, as the view's binding does.
  const bind = () => {
    const f = frame
    const c = controlId
    return { isCurrent: () => fence.isCurrent(f, image, c), get ready() { return fence.isCurrent(f, image, c) }, resize: () => fence.resize() }
  }
  let binding = bind()
  const render = (next?: Partial<FenceFrame>) => {
    if (next) frame = { ...frame, ...next }
    // The view's layout effect: a new frame is confirmed at once when the image already holds its pixels.
    fence.confirm(frame, image)
    binding = bind()
    return binding
  }
  const load = () => {
    Object.assign(image, { currentSrc: `data:${frame.mime};base64,${frame.data}`, naturalWidth: frame.imageW, naturalHeight: frame.imageH, complete: true })
    render()
  }
  render()
  return { render, load, image, advance: (ms: number) => { time += ms }, now: () => time, hold: (id: string) => { controlId = id; render() }, get binding() { return binding } }
}

test('a resize fences input immediately and only a matching decoded image restores it; A → B → A gets a new generation', () => {
  const ui = mount()
  assert.equal(ui.binding.ready, false)
  ui.load()
  assert.equal(ui.binding.ready, true)
  const old = ui.binding
  const requested = old.resize()
  assert.equal(old.isCurrent(), false, 'The resize fences input before anything is drawn again')
  ui.render({ viewId: 'b', viewportId: requested, data: 'PIXELS-B', imageW: 393, imageH: 640 })
  assert.equal(ui.binding.ready, false, 'Metadata arriving does not mean the image decoded')
  ui.load()
  assert.equal(ui.binding.ready, true)
  const back = ui.binding.resize()
  ui.render({ viewId: 'a-new-generation', viewportId: back, data: 'PIXELS-A', imageW: 1280, imageH: 800 })
  assert.equal(ui.binding.ready, false)
  ui.load()
  assert.equal(ui.binding.ready, true)
  assert.equal(old.isCurrent(), false, 'Equal original dimensions cannot revive the original authority')
})

test('the picture her finger comes down on is the one drawn, not the newest frame that arrived', () => {
  const fence = new FrameFence(() => 'viewport', () => 1000)
  const image = { currentSrc: '', naturalWidth: 0, naturalHeight: 0, complete: false }
  const frame = (frameId: string | undefined, data: string): FenceFrame => ({ received: 1000, viewId: 'a', frameId, data, mime: 'image/png', imageW: 1280, imageH: 800 })
  const draw = (f: FenceFrame) => Object.assign(image, { currentSrc: `data:${f.mime};base64,${f.data}`, naturalWidth: f.imageW, naturalHeight: f.imageH, complete: true })
  const first = frame('f1', 'PIXELS-1')
  assert.equal(fence.shown(first, image), undefined, 'nothing is drawn yet')
  assert.equal(fence.shown(first, null), undefined)
  draw(first)
  fence.confirm(first, image)
  assert.equal(fence.shown(first, image), 'f1')
  // The page scrolled: the next frame has arrived, its pixels are still decoding. What she sees is still f1.
  const second = frame('f2', 'PIXELS-2')
  Object.assign(image, { complete: false })
  assert.equal(fence.shown(second, image), 'f1')
  draw(second)
  assert.equal(fence.shown(second, image), 'f2', 'drawn, even before its load event is delivered')
  // The same pixels sent again under a new name (the page is still; the earlier one was taken mid-scroll): the new name.
  assert.equal(fence.shown(frame('f3', 'PIXELS-2'), image), 'f3')
  // A frame with no name of its own names nothing.
  const unnamed = frame(undefined, 'PIXELS-4')
  draw(unnamed)
  fence.confirm(unnamed, image)
  assert.equal(fence.shown(unnamed, image), undefined)
})

test('cached identical pixels can acknowledge a new generation without an image load event', () => {
  const ui = mount()
  ui.load()
  const old = ui.binding
  ui.render({ viewId: 'new-generation-same-pixels' })
  assert.equal(ui.binding.ready, true)
  assert.equal(old.isCurrent(), false)
})

test('wrong decoded dimensions, another image source and another hold cannot authorize input', () => {
  const ui = mount()
  ui.load()
  ui.image.naturalWidth = 1
  ui.render()
  assert.equal(ui.binding.ready, false)
  ui.load()
  ui.image.currentSrc = 'data:image/png;base64,DIFFERENT'
  ui.render()
  assert.equal(ui.binding.ready, false)
  ui.load()
  ui.hold('hold-b')
  assert.equal(ui.binding.ready, false)
  ui.render({ controlId: 'hold-b', viewId: 'holder-b-view' })
  assert.equal(ui.binding.ready, true)
})

test('a loaded same-document frame before its load event keeps a gesture alive, while unknown sources still fail', () => {
  const ui = mount()
  ui.load()
  ui.render({ data: 'PIXELS-NEXT', received: ui.now() + 1 })
  // The image's own source may advance before its load event is delivered.
  Object.assign(ui.image, { currentSrc: 'data:image/png;base64,PIXELS-NEXT', complete: true })
  assert.equal(ui.binding.isCurrent(), true)
  ui.render()
  assert.equal(ui.binding.ready, true, 'a render in between must not cancel the gesture')
  ui.image.currentSrc = 'data:image/png;base64,UNBOUND'
  assert.equal(ui.binding.isCurrent(), false)
})

test('loaded pixels cannot authorize another viewport, document or hold before they are confirmed as that one', () => {
  for (const change of [{ viewId: 'new-document' }, { viewId: 'new-geometry', viewportId: 'new-viewport' }, { viewId: 'new-control', controlId: 'hold-b' }]) {
    const ui = mount()
    ui.load()
    // The frame's metadata is ahead of the picture: the image still shows the earlier pixels.
    ui.render({ ...change, data: 'PIXELS-NEXT' })
    assert.equal(ui.binding.isCurrent(), false, JSON.stringify(change))
  }
})

test('frames that did not decode cannot renew old pixels, but a fresh capture of the same pixels can', () => {
  const ui = mount()
  ui.load()
  ui.advance(LIVE_FRAME_MAX_AGE - 1)
  ui.render({ data: 'NOT-DECODED', received: ui.now() })
  assert.equal(ui.binding.isCurrent(), true, 'the last decoded image remains usable within its age')
  ui.advance(2)
  ui.render({ received: ui.now() })
  assert.equal(ui.binding.isCurrent(), false, 'new frame metadata cannot rejuvenate old decoded pixels')
  ui.render({ data: 'PIXELS-A', received: ui.now() })
  assert.equal(ui.binding.ready, true, 'an actual new capture of identical, already decoded pixels renews authority')
})

test('a frame without a document id, or with no time of arrival, never becomes the authority', () => {
  const fence = new FrameFence(() => 'v', () => 1000)
  const image = { currentSrc: 'data:image/png;base64,P', naturalWidth: 10, naturalHeight: 10, complete: true }
  assert.equal(fence.confirm({ data: 'P', mime: 'image/png', imageW: 10, imageH: 10, received: 1000 }, image), false)
  assert.equal(fence.confirm({ viewId: 'a', data: 'P', mime: 'image/png', imageW: 10, imageH: 10 }, image), false)
  assert.equal(fence.confirm({ viewId: 'a', data: 'P', mime: 'image/png', imageW: 10, imageH: 10, received: 1000 }, null), false)
  assert.equal(fence.isCurrent(undefined, image, undefined), false)
  assert.equal(fence.confirm({ viewId: 'a', data: 'P', mime: 'image/png', imageW: 10, imageH: 10, received: 1000 }, image), true)
})

test('the site named beside the page is the address the window is on, never anything the page wrote', () => {
  assert.deepEqual(liveSite('https://www.banco.example/login?next=/cuentas', 'otro.example'), { site: 'banco.example', secure: true })
  assert.deepEqual(liveSite('http://banco.example/', undefined), { site: 'banco.example', secure: false })
  // Before any frame: the site the server noted at the handoff — said, but not called secure.
  assert.deepEqual(liveSite(undefined, 'www.banco.example'), { site: 'banco.example', secure: false })
  assert.deepEqual(liveSite(undefined, 'https://banco.example/x'), { site: 'banco.example', secure: false })
  assert.deepEqual(liveSite(undefined, undefined), { secure: false })
  // A page that is there and has no host is «página sin dirección»: it never borrows the site noted at the
  // handoff (the judge's proof: liveSite('about:blank', 'banco.es') said banco.es).
  for (const url of ['about:blank', 'about:srcdoc', 'blob:https://banco.es/0b1c', 'data:text/html,<h1>Tu banco</h1>', 'javascript:void 0', 'file:///tmp/x.html', 'no es una dirección']) {
    assert.deepEqual(liveSite(url, 'banco.es'), { secure: false, blank: true }, url)
    assert.deepEqual(liveSite(url, undefined), { secure: false, blank: true }, url)
  }
  // The host is the address's own, however it is dressed: what is before the «@», or in the path, is not it.
  assert.equal(liveSite('https://banco.es@evil.example/login', undefined).site, 'evil.example')
  assert.equal(liveSite('https://evil.example/banco.es/login', 'banco.es').site, 'evil.example')
  assert.equal(liveSite('http://xn--pypal-4ve.com/', undefined).site, 'xn--pypal-4ve.com')
  assert.deepEqual(liveSite(undefined, 'javascript:alert(1)'), { secure: false })
  // The function has no way to be given a title: a page calling itself «Tu banco» changes nothing.
  assert.equal(liveSite.length, 2)
})

test('what Faro asks of her reads as a sentence; the page size asked for is the picture\'s own', () => {
  assert.equal(sentence('  escribe el código   que te llegó '), 'Escribe el código que te llegó.')
  assert.equal(sentence('¿Entras tú?'), '¿Entras tú?')
  assert.equal(sentence('   '), '')
  assert.deepEqual(viewportSize(349.6, 480.2), { width: 350, height: 480 })
  assert.equal(viewportSize(80, 480), undefined, 'a picture not laid out yet declares nothing')
  assert.equal(viewportSize(NaN, 480), undefined)
})

test('the page moved to another site while she typed: known on both sides and different', () => {
  assert.equal(livePlace(undefined), undefined)
  assert.equal(livePlace(''), undefined)
  assert.equal(livePlace('https://www.banco.es/login'), 'banco.es')
  assert.equal(livePlace('about:blank'), '')
  assert.equal(livePlace('blob:https://banco.es/1'), '')
  const moved = (a: string | undefined, b: string | undefined) => pageMoved(livePlace(a), livePlace(b))
  assert.equal(moved('https://banco.es/login', 'https://banco.es/cuentas?x=1'), false)
  assert.equal(moved('https://banco.es/login', 'https://www.banco.es/'), false)
  assert.equal(moved('https://banco.es/login', 'https://evil.example/login'), true)
  assert.equal(moved('https://banco.es/login', 'https://login.banco.es/'), true, 'another host, even of the same owner')
  assert.equal(moved('https://banco.es/login', 'https://banco.es.evil.example/login'), true)
  assert.equal(moved('https://banco.es/login', 'about:blank'), true)
  assert.equal(moved('about:blank', 'https://banco.es/'), true)
  assert.equal(moved('about:blank', 'data:text/html,x'), false)
  // Before the first picture, or while one is on its way, nothing is known to have moved.
  assert.equal(moved(undefined, 'https://banco.es/'), false)
  assert.equal(moved('https://banco.es/', undefined), false)
})

test('the hidden field is let go whole: no composition left open, nothing in it, no focus', () => {
  // An IME was half-way («にほ») when her hold ended: before, `composing` stayed true and the field piled up text.
  const blurs: string[] = []
  const field = { value: ' にほ', blur() { blurs.push(this.value); this.value += 'ん' } }
  const composing = { current: true }
  resetKeys(field, composing, ' ')
  assert.equal(composing.current, false)
  // Emptied before it loses the focus, and again after (what leaving it committed goes too).
  assert.deepEqual(blurs, [' '])
  assert.equal(field.value, ' ')
  // Without a field (the view is gone) the composition is still closed.
  const open = { current: true }
  resetKeys(null, open, ' ')
  assert.equal(open.current, false)
})
