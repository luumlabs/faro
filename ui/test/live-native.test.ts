/*
 * One window of the Mac, watched and used from another of her devices (the rules live in
 * components/chat/live.ts as NativeSession and this runs them with
 * deferred HTTP, live events and a clock it controls). No native app, network, pixels or personal data are used.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { computerSrc, NativeSession, ownSentence, ownsControl, returnMac } from '../src/components/chat/live.ts'

const frame = (id = 'fresh', extra: any = {}) => ({ type: 'computer.frame', sessionKey: 'chat', available: true, frameId: id, data: `SYNTHETIC_${id}`, width: 100, height: 100, holder: 'agent', canInput: false, locked: false, ...extra })
const mine = { holder: 'person', canInput: true, canReturn: true }

function mount(thumbnail = true) {
  let time = 1000
  let ids = 0
  const listeners = new Set<(e: any) => void>()
  const statusListeners = new Set<(s: string) => void>()
  const visibility = new Set<() => void>()
  const timers = new Map<number, { fn: () => void; at: number; interval: number }>()
  let timerId = 0
  const requests: { method: string; path: string; body: any; resolve: (v: any) => void; reject: (e: any) => void }[] = []
  const watches: any[][] = []
  const defer = (method: string, path: string, body?: any) => new Promise<any>((resolve, reject) => requests.push({ method, path, body, resolve, reject }))
  const client = {
    status: 'online',
    get: (path: string) => defer('GET', path),
    post: (path: string, body?: unknown) => defer('POST', path, body),
    on: (fn: (e: any) => void) => (listeners.add(fn), () => void listeners.delete(fn)),
    onStatus: (fn: (s: string) => void) => (statusListeners.add(fn), () => void statusListeners.delete(fn)),
    watchComputer: (...args: any[]) => void watches.push(args),
  }
  const doc = { hidden: false }
  const schedule = (fn: () => void, ms: number, interval = 0) => {
    const id = ++timerId
    timers.set(id, { fn, at: time + ms, interval })
    return id
  }
  const session = new NativeSession(
    {
      client,
      hidden: () => doc.hidden,
      onVisibility: (fn) => (visibility.add(fn), () => void visibility.delete(fn)),
      now: () => time,
      setTimeout: (fn, ms) => schedule(fn, ms),
      clearTimeout: (id) => void timers.delete(id),
      setInterval: (fn, ms) => schedule(fn, ms, ms),
      clearInterval: (id) => void timers.delete(id),
      newId: () => `request-${++ids}`,
      words: { failed: 'FAILED', busy: 'BUSY', long: 'LONG' },
    },
    'chat',
    'owner',
    { thumbnail },
  )
  let resets = 0
  session.onReset = () => void resets++
  session.start()
  return {
    session,
    requests,
    watches,
    get view() {
      return session.view()
    },
    get resets() {
      return resets
    },
    posts: () => requests.filter((r) => r.method === 'POST'),
    emit: (event: any) => {
      for (const listener of [...listeners]) listener(event)
    },
    advance: (ms: number) => {
      const end = time + ms
      for (;;) {
        const entry = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!entry) break
        const [id, timer] = entry
        time = timer.at
        if (timer.interval) timer.at += timer.interval
        else timers.delete(id)
        timer.fn()
      }
      time = end
    },
    settle: async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve()
    },
    status: (s: string) => {
      client.status = s
      for (const fn of [...statusListeners]) fn(s)
    },
    hide: (value: boolean) => {
      doc.hidden = value
      for (const fn of [...visibility]) fn()
    },
    timers: () => timers.size,
  }
}

test('one explicit handoff action waits for status, takes once, and needs a confirmed fresh frame before input', async () => {
  const ui = mount(false)
  ui.session.takeWhenReady()
  assert.equal(ui.posts().length, 0)
  ui.requests[0]!.resolve({ available: true, holder: 'agent' })
  await ui.settle()
  assert.deepEqual(ui.posts().map((r) => r.path), ['/api/computer/chat/take'])
  ui.session.send({ t: 'text', text: 'SYNTHETIC' })
  assert.equal(ui.posts().length, 1, 'opening and taking never sends input')
  ui.posts()[0]!.resolve({ available: true, ...mine })
  await ui.settle()
  assert.equal(ui.view.held, true)
  assert.equal(ui.view.drive, false, 'a take ack is not a fresh frame')
  ui.emit(frame('after_take', mine))
  assert.equal(ui.view.drive, true)
  ui.session.send({ t: 'key', key: 'Tab' })
  await ui.settle()
  assert.equal(ui.posts()[1]!.path, '/api/computer/chat/input')
  assert.equal(ui.posts()[1]!.body.frameId, 'after_take')
  ui.emit(frame('next', mine))
  assert.equal(ui.posts().filter((r) => r.path.endsWith('/take')).length, 1)
})

test('handoff take intent cannot survive leaving, reconnecting, a timeout, a lock or a refusal', async () => {
  for (const leave of ['stop', 'hide', 'offline', 'timeout', 'locked', 'unavailable', 'error'] as const) {
    const ui = mount(false)
    ui.session.takeWhenReady()
    if (leave === 'stop') { ui.session.stop(); ui.session.start() }
    if (leave === 'hide') { ui.hide(true); ui.hide(false) }
    if (leave === 'offline') { ui.status('offline'); ui.status('online') }
    if (leave === 'timeout') ui.advance(8000)
    if (leave === 'locked') ui.emit(frame('locked', { locked: true }))
    if (leave === 'unavailable') ui.emit({ type: 'computer.frame', sessionKey: 'chat', available: false })
    if (leave === 'error') ui.requests[0]!.reject(Error('offline'))
    await ui.settle()
    ui.requests[0]!.resolve({ available: true, holder: 'agent' })
    ui.emit(frame('later'))
    await ui.settle()
    assert.equal(ui.posts().length, 0, leave + ' must not take control later')
    ui.session.stop()
  }
})

test('a refused handoff take stays visible and never retries itself; another explicit take still works', async () => {
  const ui = mount(false)
  ui.session.takeWhenReady()
  ui.emit(frame())
  ui.posts()[0]!.reject({ message: 'REFUSED', ownWords: true })
  await ui.settle()
  assert.ok(ui.view.error)
  ui.emit(frame('later'))
  assert.equal(ui.posts().length, 1)
  const retry = ui.session.action('take')
  ui.posts()[1]!.resolve({ available: true, ...mine })
  assert.equal(await retry, true)
  ui.emit(frame('confirmed_retry', mine))
  assert.equal(ui.view.drive, true)
})

test('a view asks for the window once, waits a finite eight seconds, and a hung answer no longer counts', async () => {
  const ui = mount()
  assert.equal(ui.requests[0]!.path, '/api/computer/chat')
  assert.deepEqual(ui.watches.at(-1), ['chat', true, 'owner'])
  assert.equal(ui.view.waiting, false)
  assert.equal(ui.view.frame, null)
  ui.advance(8000)
  assert.equal(ui.view.waiting, true)
  ui.requests[0]!.resolve({ available: false, holder: 'agent', error: 'TOO_LATE' })
  await ui.settle()
  assert.equal(ui.view.error, '')
  assert.equal(ui.view.status, null)
  ui.emit(frame())
  assert.equal(ui.session.view().frame?.frameId, 'fresh')
  assert.equal(ui.view.waiting, false)
})

test('newer frames, «no window» and specific errors win over a late first answer', async () => {
  for (const event of [frame(), { type: 'computer.frame', sessionKey: 'chat', available: false, holder: 'agent' }, { type: 'computer.frame', sessionKey: 'chat', error: 'SPECIFIC_CAPTURE_FAILURE', holder: 'agent' }]) {
    const ui = mount()
    ui.emit(event)
    ui.requests[0]!.reject(Error('generic GET failure'))
    await ui.settle()
    assert.notEqual(ui.view.error, 'FAILED')
    if ('data' in event) assert.ok(ui.view.frame)
    else if ('error' in event) assert.equal(ui.view.error, 'SPECIFIC_CAPTURE_FAILURE')
    else assert.equal(ui.view.status?.available, false)
  }
  const ui = mount()
  ui.emit(frame())
  ui.requests[0]!.resolve({ available: false, holder: 'agent' })
  await ui.settle()
  assert.ok(ui.view.frame, 'a picture that arrived is not taken away by an older answer')
  ui.emit({ type: 'computer.frame', sessionKey: 'chat', available: false, holder: 'agent' })
  assert.equal(ui.view.frame, null)
  assert.equal(ui.view.status?.available, false)
})

test('private pictures never reach a small preview, an old picture is not called fresh, and hiding or reconnecting starts clean', async () => {
  const ui = mount(true)
  ui.emit(frame())
  ui.advance(6000)
  assert.ok(ui.view.frame)
  assert.equal(ui.view.fresh, false)
  ui.emit(frame('private', { private: true, holder: 'person' }))
  assert.equal(ui.view.frame, null)
  assert.equal(ui.view.privateView, true)
  ui.emit({ type: 'computer.frame', sessionKey: 'chat', error: 'OLD_ERROR' })
  ui.status('offline')
  assert.equal(ui.view.online, false)
  ui.status('online')
  assert.equal(ui.view.error, '')
  assert.equal(ui.requests.length, 2)
  ui.emit(frame('reconnected'))
  ui.hide(true)
  assert.equal(ui.view.frame, null, 'nothing of the window stays on a hidden page')
  assert.deepEqual(ui.watches.at(-1), ['chat', false, 'owner'])
  ui.requests[1]!.resolve({ available: false, holder: 'agent', error: 'OLD_HIDDEN_REQUEST' })
  await ui.settle()
  ui.hide(false)
  assert.equal(ui.view.error, '')
  assert.equal(ui.requests.length, 3)
  ui.emit(frame('visible'))
  assert.equal(ui.session.view().frame?.frameId, 'visible')
})

test('another conversation\'s frames are not this view\'s, and a view that left takes nothing in', async () => {
  const ui = mount()
  ui.emit(frame('other', { sessionKey: 'other' }))
  assert.equal(ui.view.frame, null)
  ui.emit(frame('old'))
  ui.session.stop()
  assert.equal(ui.view.frame, null)
  ui.requests[0]!.resolve({ available: false, holder: 'person', error: 'OLD_SESSION' })
  await ui.settle()
  ui.emit(frame('after-leaving'))
  assert.equal(ui.view.frame, null)
  assert.equal(ui.view.error, '')
})

test('closing a view releases its watch and its timers, and never gives the Mac back', async () => {
  const ui = mount(false)
  ui.emit(frame('held', mine))
  assert.equal(ui.view.held, true)
  ui.session.stop()
  assert.deepEqual(ui.watches.at(-1), ['chat', false, 'owner'])
  assert.equal(ui.posts().length, 0)
  assert.equal(ui.timers(), 0)
  // It can be opened again (the card's picture is shown a second time).
  ui.session.start()
  assert.deepEqual(ui.watches.at(-1), ['chat', true, 'owner'])
  assert.equal(ui.requests.filter((r) => r.method === 'GET').length, 2)
})

test('a locked Mac cannot be taken or typed on, but can always be given back', async () => {
  const ui = mount(false)
  ui.emit(frame('locked', { locked: true, holder: 'agent', canInput: false }))
  assert.equal(await ui.session.action('take'), false)
  assert.equal(ui.posts().length, 0)
  ui.emit(frame('held', { locked: true, holder: 'person', canInput: false, canReturn: true }))
  assert.equal(ui.view.held, true)
  assert.equal(ui.view.drive, false)
  ui.session.send({ t: 'key', key: 'Enter' })
  await ui.settle()
  assert.equal(ui.posts().length, 0)
  ui.emit({ type: 'computer.frame', sessionKey: 'chat', available: false, holder: 'person', locked: true, canInput: false, canReturn: true })
  assert.equal(ui.view.held, true, 'giving the Mac back must not need a picture')
  const giving = ui.session.action('return')
  await ui.settle()
  assert.equal(ui.posts().at(-1)!.path, '/api/computer/chat/return')
  ui.posts().at(-1)!.resolve({ available: true, holder: 'agent', canInput: false, canReturn: false })
  assert.equal(await giving, true)
  assert.equal(ui.view.held, false)
})

test('a lock that arrives without a picture stops input at once and does not make the old picture new', async () => {
  const ui = mount(false)
  ui.emit(frame('human', mine))
  assert.equal(ui.view.drive, true)
  ui.advance(4000)
  const before = ui.resets
  ui.emit({ type: 'computer.frame', sessionKey: 'chat', available: true, holder: 'person', canInput: false, canReturn: true, locked: true })
  assert.equal(ui.view.drive, false)
  assert.ok(ui.resets > before, 'what she was typing is dropped')
  assert.ok(ui.view.frame)
  assert.equal(ui.view.held, true)
  ui.session.send({ t: 'key', key: 'Enter' })
  await ui.settle()
  assert.equal(ui.posts().length, 0)
  ui.emit({ type: 'computer.frame', sessionKey: 'chat', available: true, holder: 'person', canInput: true, canReturn: true, locked: false })
  ui.advance(2000)
  assert.equal(ui.view.fresh, false)
  assert.equal(ui.view.drive, false, 'an unlocked Mac with a stale picture is still not touched')
})

test('a late answer to «take» cannot undo a newer holder, nor replace the Mac\'s own error', async () => {
  for (const fail of [false, true]) {
    const ui = mount(false)
    ui.emit(frame())
    const taking = ui.session.action('take')
    await ui.settle()
    assert.equal(ui.view.busy, true)
    const post = ui.posts().at(-1)!
    assert.equal(post.path, '/api/computer/chat/take')
    ui.emit(frame('human', mine))
    if (fail) {
      ui.emit({ type: 'computer.frame', sessionKey: 'chat', error: 'SPECIFIC_NATIVE_ERROR' })
      post.reject(Error('old generic action failure'))
    } else post.resolve({ available: true, holder: 'agent', canInput: false })
    await taking
    assert.equal(ui.view.held, true)
    assert.equal(ui.view.busy, false)
    if (fail) assert.equal(ui.view.error, 'SPECIFIC_NATIVE_ERROR')
    else {
      assert.ok(ui.view.frame)
      assert.equal(ui.view.drive, true)
      ui.advance(6000)
      assert.equal(ui.view.drive, false)
    }
    assert.notEqual(ui.view.error, 'FAILED')
  }
})

test('a refusal says the server\'s sentence when it is a refusal, and a fixed one otherwise', async () => {
  for (const [error, shown] of [[Object.assign(Error('La Mac está en otra conversación.'), { status: 409 }), 'La Mac está en otra conversación.'], [Object.assign(Error('TypeError: fetch failed at 10.0.0.1'), { status: undefined }), 'FAILED']] as const) {
    const ui = mount(false)
    ui.emit(frame())
    const taking = ui.session.action('take')
    await ui.settle()
    ui.posts().at(-1)!.reject(error)
    assert.equal(await taking, false)
    assert.equal(ui.view.error, shown)
    assert.equal(ui.view.held, false)
  }
})

test('another of her devices can look and take the Mac, but cannot give it back or type under the other\'s hold', async () => {
  const ui = mount(false)
  ui.emit(frame('elsewhere', { holder: 'person', canInput: false, canReturn: false }))
  assert.equal(ui.view.elsewhere, true)
  assert.equal(ui.view.held, false)
  assert.equal(ui.view.drive, false)
  assert.equal(ownsControl(ui.view.status), false)
  assert.equal(await ui.session.action('return'), false)
  assert.equal(await ui.session.action('stop'), false, 'stopping from here would end a hold that is not this app\'s')
  ui.session.send({ t: 'text', text: 'SYNTHETIC' })
  await ui.settle()
  assert.equal(ui.posts().length, 0)
  const taking = ui.session.action('take')
  await ui.settle()
  assert.equal(ui.posts().at(-1)!.path, '/api/computer/chat/take')
  ui.posts().at(-1)!.resolve({ available: true, holder: 'person', canReturn: true, canInput: true, locked: false })
  assert.equal(await taking, true)
  ui.emit(frame('mine', mine))
  assert.equal(ui.view.held, true)
  assert.equal(ui.view.drive, true)
  ui.emit({ type: 'computer.frame', sessionKey: 'chat', holder: 'person', canInput: false, canReturn: false })
  assert.equal(ui.view.elsewhere, true)
  assert.equal(ui.view.drive, false)
})

test('each gesture is one request tied to the picture she touched; one whose result is unknown is never sent again', async () => {
  const ui = mount(false)
  ui.emit(frame('f1', mine))
  ui.session.send({ t: 'click', x: 0.5, y: 0.5, button: 'left' })
  ui.session.send({ t: 'text', text: 'SYNTHETIC' })
  await ui.settle()
  // In order, one at a time: the second waits for the first.
  assert.equal(ui.posts().length, 1)
  assert.deepEqual(ui.posts()[0]!.body, { requestId: 'request-1', frameId: 'f1', events: [{ t: 'click', x: 0.5, y: 0.5, button: 'left' }] })
  assert.equal(ui.posts()[0]!.path, '/api/computer/chat/input')
  ui.posts()[0]!.reject(Error('uncertain'))
  await ui.settle()
  assert.equal(ui.view.error, 'FAILED')
  assert.equal(ui.view.drive, false)
  assert.equal(ui.posts().length, 1, 'neither the failed gesture nor the one queued behind it goes out')
  // A new picture and a new gesture work again, under a new request id.
  ui.emit(frame('f2', mine))
  ui.session.send({ t: 'key', key: 'Enter' })
  await ui.settle()
  assert.deepEqual(ui.posts().at(-1)!.body, { requestId: 'request-3', frameId: 'f2', events: [{ t: 'key', key: 'Enter' }] })
})

test('faster than the Mac can follow: the queue stops with a sentence instead of piling up; too long a text is not sent', async () => {
  const ui = mount(false)
  ui.emit(frame('f1', mine))
  for (let i = 0; i < 9; i++) ui.session.send({ t: 'key', key: 'Tab' })
  await ui.settle()
  assert.equal(ui.view.error, 'BUSY')
  assert.equal(ui.posts().length, 0, 'what was queued in the flood is dropped with it, not sent late')
  const other = mount(false)
  other.emit(frame('f1', mine))
  other.session.send({ t: 'text', text: 'x'.repeat(4001) })
  await other.settle()
  assert.equal(other.view.error, 'LONG')
  assert.equal(other.posts().length, 0)
})

test('«Listo, sigue» without a picture: the Mac\'s own hold is taken and then given back, and nothing is claimed that did not happen', async () => {
  const calls: string[] = []
  const client = (status: any, taken: any = { available: true, holder: 'person', canReturn: true }) => ({
    get: async (path: string) => (calls.push(`GET ${path}`), status),
    post: async (path: string) => (calls.push(`POST ${path}`), path.endsWith('/take') ? taken : { available: true, holder: 'agent' }),
  })
  // Faro's mac_handoff waits on the Mac's lease: an app ends it only by holding that lease first.
  assert.deepEqual(await returnMac(client({ available: true, holder: 'agent' }) as any, 'cnv a'), { available: true, holder: 'agent' })
  assert.deepEqual(calls, ['GET /api/computer/cnv%20a', 'POST /api/computer/cnv%20a/take', 'POST /api/computer/cnv%20a/return'])
  calls.length = 0
  await returnMac(client({ available: true, holder: 'person', canReturn: true }) as any, 'chat')
  assert.deepEqual(calls, ['GET /api/computer/chat', 'POST /api/computer/chat/return'], 'already this app\'s: no second take')
  calls.length = 0
  // Held from another device: taking it here is what makes giving it back possible.
  await returnMac(client({ available: true, holder: 'person', canReturn: false }) as any, 'chat')
  assert.deepEqual(calls, ['GET /api/computer/chat', 'POST /api/computer/chat/take', 'POST /api/computer/chat/return'])
  calls.length = 0
  await assert.rejects(returnMac(client({ available: true, holder: 'agent' }, { available: true, holder: 'agent', canReturn: false }) as any, 'chat'))
  assert.deepEqual(calls, ['GET /api/computer/chat', 'POST /api/computer/chat/take'], 'a take that did not take is not followed by a return')
  const refusing = { get: async () => ({ available: false, holder: 'agent' }), post: async () => Promise.reject(Object.assign(Error('No hay ninguna ventana.'), { status: 409 })) }
  await assert.rejects(returnMac(refusing as any, 'chat'), /No hay ninguna ventana/)
})

test('a refusal is said as it came only when it is a sentence of Faro: the server\'s 409 or 403, or Face ID\'s', () => {
  const withStatus = (message: string, status: number) => Object.assign(new Error(message), { status })
  assert.equal(ownSentence(withStatus('Otra conversación está usando la Mac.', 409)), 'Otra conversación está usando la Mac.')
  assert.equal(ownSentence(withStatus('Esto necesita tu Face ID.', 403)), 'Esto necesita tu Face ID.')
  assert.equal(ownSentence(Object.assign(new Error('Face ID cancelado.'), { name: 'FaceIdError' })), 'Face ID cancelado.')
  // A lost connection, a server fault or a browser's own words are not hers to read.
  assert.equal(ownSentence(new TypeError('Failed to fetch')), null)
  assert.equal(ownSentence(withStatus('Internal error at /Users/x', 500)), null)
  assert.equal(ownSentence('texto suelto'), null)
  assert.equal(ownSentence(withStatus('', 409)), null)
})

test('a Mac frame is shown as the type it says it is (a JPEG), and a frame that says none is the PNG older servers sent', () => {
  const ui = mount()
  ui.emit(frame('jpeg', { mime: 'image/jpeg' }))
  assert.equal(ui.view.frame?.mime, 'image/jpeg')
  assert.equal(computerSrc(ui.view.frame!), 'data:image/jpeg;base64,SYNTHETIC_jpeg')
  ui.emit(frame('old'))
  assert.equal(ui.view.frame?.mime, 'image/png')
  assert.equal(computerSrc(ui.view.frame!), 'data:image/png;base64,SYNTHETIC_old')
  // Nothing but the two image types the helper sends reaches the picture's address.
  ui.emit(frame('odd', { mime: 'text/html' }))
  assert.equal(ui.view.frame?.mime, 'image/png')
  // The view paints that address, not a fixed type (the picture is a JPEG now).
  const view = readFileSync(new URL('../src/chat/Live.tsx', import.meta.url), 'utf8')
  assert.match(view, /src=\{computerSrc\(frame\)\}/)
  assert.doesNotMatch(view, /data:image\/png/)
})

test('a flood of wheel events and typed letters rides on few requests: the ones waiting join, and nothing is lost or sent out of order', async () => {
  const ui = mount(false)
  ui.emit(frame('f1', mine))
  ui.session.send({ t: 'scroll', dx: 0, dy: 10, x: 0.5, y: 0.5 })
  ui.session.send({ t: 'scroll', dx: 0, dy: 10, x: 0.5, y: 0.5 })
  ui.session.send({ t: 'scroll', dx: 3, dy: 10, x: 0.6, y: 0.6 })
  await ui.settle()
  // The first went out alone (nothing was waiting); the first request is still in flight while sixty more arrive.
  for (let i = 0; i < 60; i++) ui.session.send({ t: 'scroll', dx: 0, dy: 1 })
  ui.session.send({ t: 'text', text: 'ho' })
  ui.session.send({ t: 'text', text: 'la' })
  ui.session.send({ t: 'text', text: '!' })
  assert.ok(!ui.view.error, 'no «busy» while scrolling')
  assert.equal(ui.posts().length, 1)
  assert.deepEqual(ui.posts()[0]!.body.events, [{ t: 'scroll', dx: 3, dy: 30, x: 0.6, y: 0.6 }], 'the three that were waiting went as one')
  ui.posts()[0]!.resolve({ ok: true })
  await ui.settle()
  assert.deepEqual(ui.posts()[1]!.body.events, [{ t: 'scroll', dx: 0, dy: 60 }], 'sixty scrolls that arrived meanwhile went as one')
  ui.posts()[1]!.resolve({ ok: true })
  await ui.settle()
  assert.deepEqual(ui.posts()[2]!.body.events, [{ t: 'text', text: 'hola!' }], 'letters typed meanwhile went as one text, after the scroll')
  assert.equal(ui.posts().length, 3)
})
