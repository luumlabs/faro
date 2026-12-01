/*
 * The live picture in the conversation (chat/Live.tsx, chat/WorkLine.tsx, chat/Handoff.tsx), by its rules without a
 * screen (components/chat/live.ts) and against the server's real routes and bridge:
 *
 *  - it shows by itself under the line of the turn that is running — never behind the opened steps, never for a
 *    finished turn, one per conversation;
 *  - «Tomar el control» → she holds the window (a plain request, the window stays hidden) → «Devolver el control»
 *    gives back the very hold she saw;
 *  - nothing in the interface can put Faro's browser window on the Mac's screen;
 *  - on the phone the keyboard never leaves what she types in out of sight, the page she drives takes the room the
 *    thread has, and the keyboard left up by the message she sent does not cover the picture;
 *  - while she holds a window there is always exactly one way to give it back on screen.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { BrowserBridge } from '../../server/src/services/bridge.ts'
import { browserRoutes } from '../../server/src/api/browser.ts'
import { applyControl, heldWhy, type ControlEntry } from '../src/api/browser-control.ts'
import { revealBy } from '../src/api/keyboard.ts'
import { turnSurface } from '../src/api/live-preview.ts'
import { holdCard, LIVE_FOLD_MS, LIVE_GRACE_MS, liveRoom, liveShown, liveShownWait, lowersKeyboard, returnBrowser, takeBrowser, takenSurface, turnLive, type LiveShown } from '../src/components/chat/live.ts'

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const row = (name: string, state = 'done') => ({ step: { name }, state })

test('the picture shows by itself from the first step in the browser or in an app, only for the running turn', () => {
  const steps = [row('web_search'), row('browser_open', 'running')]
  assert.equal(turnLive({ live: true, surface: turnSurface(steps), handoff: false, taken: undefined }), 'browser')
  assert.equal(turnLive({ live: true, surface: turnSurface([row('mac_open_app', 'running')]), handoff: false, taken: undefined }), 'computer')
  assert.equal(turnLive({ live: true, surface: turnSurface([row('web_search', 'running')]), handoff: false, taken: undefined }), undefined, 'nothing to look at')
  // A finished turn keeps its one line of words: its picture is gone, whatever it did.
  assert.equal(turnLive({ live: false, surface: 'browser', handoff: false, taken: undefined }), undefined)
  assert.equal(turnLive({ live: false, surface: undefined, handoff: false, taken: 'browser' }), undefined)
})

test('the picture leaves as soon as Faro stops using the page, not when the turn ends: a grace, a slow fold, and it is gone', () => {
  const T = 1_000_000
  const using = (rows: { step: { name: string }; state: string }[], answering = false, extra: { handoff?: boolean; taken?: 'browser' | 'computer' } = {}) =>
    turnLive({ live: true, surface: turnSurface(rows, answering), handoff: !!extra.handoff, taken: extra.taken })
  let shown: LiveShown | undefined
  const at = (ms: number, wanted: ReturnType<typeof using>, o: { live?: boolean; cut?: boolean } = {}) => (shown = liveShown(shown, { wanted, live: o.live ?? true, cut: o.cut ?? false, now: T + ms }))

  // In the browser: there, whole, for as long as it is — also between two steps in it, however long Faro thinks.
  assert.deepEqual(at(0, using([row('browser_open', 'running')])), { surface: 'browser' })
  assert.deepEqual(at(60_000, using([row('browser_open'), row('browser_click')])), { surface: 'browser' })
  assert.equal(liveShownWait(shown, T + 60_000), undefined, 'nothing is counted while it is in use')
  // Faro goes on to another tool: the picture stays through the grace…
  const elsewhere = [row('browser_open'), row('browser_click'), row('memory_search', 'running')]
  assert.deepEqual(at(61_000, using(elsewhere)), { surface: 'browser', idleSince: T + 61_000 })
  assert.equal(liveShownWait(shown, T + 61_000), LIVE_GRACE_MS)
  assert.deepEqual(at(61_000 + LIVE_GRACE_MS - 1, using(elsewhere)), { surface: 'browser', idleSince: T + 61_000 })
  // …and a step back in the browser inside it keeps it there, without a blink.
  assert.deepEqual(at(62_000, using([...elsewhere.slice(0, 2), row('memory_search'), row('browser_snapshot', 'running')])), { surface: 'browser' })
  // It writes its answer: after the grace it folds, slowly, and then it is gone — while the turn still runs.
  const done = [row('browser_open'), row('browser_click')]
  assert.deepEqual(at(70_000, using(done, true)), { surface: 'browser', idleSince: T + 70_000 })
  assert.deepEqual(at(70_000 + LIVE_GRACE_MS, using(done, true)), { surface: 'browser', idleSince: T + 70_000, foldSince: T + 70_000 + LIVE_GRACE_MS })
  assert.equal(liveShownWait(shown, T + 70_000 + LIVE_GRACE_MS), LIVE_FOLD_MS)
  assert.equal(at(70_000 + LIVE_GRACE_MS + LIVE_FOLD_MS - 1, using(done, true))?.foldSince, T + 70_000 + LIVE_GRACE_MS, 'still folding')
  assert.equal(at(70_000 + LIVE_GRACE_MS + LIVE_FOLD_MS, using(done, true)), undefined)
  assert.equal(liveShownWait(shown, T + 80_000), undefined)

  // The turn ends with the picture up: no grace is owed, it folds at once (also half way through a grace).
  shown = { surface: 'computer' }
  assert.deepEqual(at(0, undefined, { live: false }), { surface: 'computer', idleSince: T, foldSince: T })
  assert.equal(at(LIVE_FOLD_MS, undefined, { live: false }), undefined)
  shown = { surface: 'browser', idleSince: T }
  assert.deepEqual(at(1500, undefined, { live: false }), { surface: 'browser', idleSince: T, foldSince: T + 1500 })
  // Used again while it folds: whole again.
  assert.deepEqual(at(1600, 'browser'), { surface: 'browser' })

  // What she holds stays, whatever Faro goes on to do; «Te toca» takes the page without a second picture folding beside its card.
  assert.equal(using(done, true, { taken: 'browser' }), 'browser')
  assert.equal(using(elsewhere, false, { taken: 'computer' }), 'computer')
  shown = { surface: 'browser' }
  assert.equal(at(0, using([row('browser_handoff', 'waiting')], false, { handoff: true }), { cut: true }), undefined)
  // A turn that never used anything has nothing to fold.
  shown = undefined
  assert.equal(at(0, undefined), undefined)
  assert.equal(at(0, undefined, { live: false }), undefined)
})

test('the line folds the picture in its own box, cut only while it folds, and tells the thread nothing: the page keeps its place by itself', () => {
  const line = src('chat/WorkLine.tsx')
  assert.match(line, /useLiveShown\(turnLive\(\{ live, surface: live \? turnSurface\(rows, !working\) : undefined, handoff, taken \}\), live, handoff\)/)
  assert.match(line, /<div className=\{`live-fold\$\{surface\.foldSince !== undefined \? ' away' : ''\}`\}>\s*<LiveView conversationId=\{conversationId\} surface=\{surface\.surface\} \/>/)
  const css = src('styles/live.css')
  const fold = css.slice(css.indexOf('.live-fold {'), css.indexOf('/* Dentro del turno la imagen ya está'))
  assert.match(fold, /\.live-fold \{[^}]*grid-template-rows: 1fr;[^}]*transition:\s*grid-template-rows var\(--calm\) var\(--ease\),\s*opacity var\(--calm\) var\(--ease\);/)
  assert.match(fold, /\.live-fold\.away \{[^}]*grid-template-rows: 0fr;[^}]*opacity: 0;[^}]*pointer-events: none;/)
  // Whole, nothing clips it (its header sticks to the top of the thread); folding, it is cut to its shrinking box.
  assert.doesNotMatch(fold.slice(0, fold.indexOf('.live-fold.away')), /overflow/)
  assert.match(fold, /\.live-fold\.away > \.live-turn \{[^}]*min-height: 0;[^}]*overflow: hidden;/)
  // The fold outlasts its transition (tokens.css --calm), so the picture is never taken away half folded.
  const calm = Number(/--calm: (\d+)ms/.exec(src('styles/tokens.css'))![1])
  assert.ok(calm > 0 && calm < LIVE_FOLD_MS)
})

test('the line draws it outside the opened steps: she does not open anything to see it', () => {
  const line = src('chat/WorkLine.tsx')
  const view = line.indexOf('<LiveView ')
  const steps = line.indexOf('className="work-open"')
  assert.ok(view > 0 && steps > 0)
  assert.ok(view < steps, 'before the steps, not inside them')
  assert.equal(/\{open && canOpen && \([^]*<LiveView /.test(line), false)
  // …and only the live stretch of the running turn is `live` (chat/Thread.tsx): one picture per conversation.
  assert.match(src('chat/Thread.tsx'), /live=\{live && i === last\}/)
})

test('«Te toca» has the picture while Faro asked for her hand; a window she took stays under its turn', () => {
  assert.equal(turnLive({ live: true, surface: 'browser', handoff: true, taken: undefined }), undefined, 'the card shows the page then')
  assert.equal(turnLive({ live: true, surface: undefined, handoff: false, taken: 'browser' }), 'browser', 'Faro went on to something else: her stage stays')
  assert.equal(turnLive({ live: true, surface: 'browser', handoff: false, taken: 'computer' }), 'computer', 'what she holds comes first: its way back is on its picture')
  // What she holds, as the server says it: her take of the browser, or of the Mac; never a handoff.
  const person = { holder: 'person' as const, reason: 'person' as const, waiting: false, since: 1 }
  assert.equal(takenSurface({ control: { c1: person }, macHeld: null }, 'c1'), 'browser')
  assert.equal(takenSurface({ control: { c1: { ...person, reason: 'handoff' } }, macHeld: null }, 'c1'), undefined)
  assert.equal(takenSurface({ control: {}, macHeld: 'c1' }, 'c1'), 'computer')
  assert.equal(takenSurface({ control: {}, macHeld: 'c2' }, 'c1'), undefined, 'the Mac is held in another conversation')
  // The card under the thread and the turn's picture are never both there.
  assert.equal(holdCard({ running: true, handoff: false, taken: true }), false)
  assert.equal(holdCard({ running: false, handoff: false, taken: true }), true, 'the turn is over and she still holds it: there is a way to give it back')
  assert.equal(holdCard({ running: true, handoff: true, taken: false }), true)
  assert.equal(holdCard({ running: false, handoff: false, taken: false }), false)
})

/** The server's real routes and bridge, with a desktop that answers as agent-browser.ts does. */
function fixture() {
  const bridge = new BrowserBridge()
  const desktop = new EventEmitter() as any
  desktop.readyState = 1
  desktop.close = () => {}
  desktop.sent = [] as any[]
  let n = 0
  let held: string | undefined
  const key = 'cnv_fixture'
  desktop.send = (raw: string) => {
    const msg = JSON.parse(raw)
    desktop.sent.push(msg)
    if (msg.op === 'take') {
      held = `fixture-control-${++n}-take`
      desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: key, holder: 'person', controlId: held, reason: 'person' }))
      desktop.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'person', controlId: held } }))
    } else if (msg.op === 'handback') {
      const controlId = held
      held = undefined
      desktop.emit('message', JSON.stringify({ type: 'control', sessionKey: key, holder: 'agent', controlId, how: 'done', source: 'live', reason: 'person' }))
      desktop.emit('message', JSON.stringify({ id: msg.id, result: { ok: true, holder: 'agent', controlId } }))
    } else if (msg.id) desktop.emit('message', JSON.stringify({ id: msg.id, result: { ok: true } }))
  }
  bridge.attach(desktop)
  const routes = browserRoutes({ bridge } as any)
  const post = async <T,>(path: string, body?: unknown): Promise<T> => {
    const route = routes.find((r) => path.endsWith(r.path.slice(r.path.lastIndexOf('/'))))!
    // No `who` and no `prove`: taking the window is a plain request (Face ID is for money and saved passwords).
    return (await route.handler({ params: { key }, body, query: new URLSearchParams() })) as T
  }
  return { bridge, desktop, key, post }
}

test('take → the stage is hers → give back: a plain request each way, for the hold she saw', async () => {
  const { bridge, desktop, key, post } = fixture()
  let control: Record<string, ControlEntry> = {}
  const { bus } = await import('../../server/src/bus.ts')
  const off = bus.subscribe((e: any) => {
    if (e.type === 'browser.control') control = applyControl(control, e)
  })
  try {
    assert.equal(heldWhy(control, key), undefined)
    await takeBrowser(post, key)
    assert.deepEqual(desktop.sent.filter((m: any) => m.op).map((m: any) => m.op), ['take'])
    // Nothing in the request asks for the window to be shown: there is no such thing to ask for.
    assert.deepEqual(Object.keys(desktop.sent[0].params), ['sessionKey'])
    assert.equal(heldWhy(control, key), 'person', 'she holds it: the same picture is now the stage')
    assert.equal(turnLive({ live: true, surface: 'browser', handoff: false, taken: 'browser' }), 'browser')
    const controlId = control[key]!.controlId
    assert.ok(controlId)
    // Taking it again while she holds it answers with the same hold and asks the desktop nothing.
    await takeBrowser(post, key)
    assert.equal(desktop.sent.filter((m: any) => m.op === 'take').length, 1)
    // A hold that is not the one she saw is never given back by her button.
    await assert.rejects(returnBrowser(post, key, 'fixture-control-other'))
    assert.equal(bridge.isHeld(key), true)
    await returnBrowser(post, key, controlId)
    assert.equal(heldWhy(control, key), undefined, 'Faro has it again')
    assert.equal(bridge.isHeld(key), false)
  } finally {
    off()
  }
})

test('nothing in the interface can put Faro\'s browser window on the Mac\'s screen', () => {
  for (const file of ['chat/Handoff.tsx', 'chat/Live.tsx', 'chat/WorkLine.tsx', 'api/platform.ts']) {
    assert.equal(/showBrowser/.test(src(file)), false, file)
  }
  // The card offers the page itself and the way back, on the Mac as on the iPhone: no «Abrir», no «Hacerlo aquí».
  const card = src('chat/Handoff.tsx')
  assert.equal(/chat\.abrir|chat\.hacerloAqui/.test(card), false)
  for (const lang of ['es', 'en']) assert.equal(/^\s+(abrir|hacerloAqui):/m.test(src(`i18n/${lang}/chat.ts`)), false, lang)
})

test('the phone: what she types in stays in the room the keyboard leaves', () => {
  // The room: from under the page's own bar (roof) to the composer riding the keyboard (floor).
  const roof = 110
  const floor = 430
  assert.equal(revealBy({ top: 200, bottom: 201 }, roof, floor), 0, 'already in view: the page does not move')
  assert.equal(revealBy({ top: 520, bottom: 521 }, roof, floor), 91, 'under the keyboard: it comes up just enough')
  assert.equal(revealBy({ top: 40, bottom: 41 }, roof, floor), -230, 'carried above the room: it comes back down to its middle')
  assert.equal(revealBy({ top: 120, bottom: 700 }, roof, floor), 10, 'a tall field shows its first lines')
  // While she types the thread does not chase its own end (that is what carried the page out of sight).
  const live = src('chat/Live.tsx')
  assert.match(live, /function useTypingHolds\(typing: boolean\)[^]*follow\.letGo\(\)[^]*follow\.toEnd\(true\)/)
  assert.equal(live.match(/useTypingHolds\(typing\)/g)?.length, 2, 'the page and the Mac alike')
})

test('while she holds the browser or the Mac there is exactly one way back on screen, running or not', () => {
  for (const running of [true, false]) {
    for (const handoff of [true, false]) {
      for (const taken of ['browser', 'computer', undefined] as const) {
        if (!handoff && !taken) continue
        // The running turn's line is live (chat/Thread.tsx: the last agent row while the run is under way).
        const picture = turnLive({ live: running, surface: undefined, handoff, taken: running ? taken : undefined })
        const card = holdCard({ running, handoff, taken: !!taken })
        assert.equal(!!picture !== card, true, JSON.stringify({ running, handoff, taken }))
      }
    }
  }
  // Both carry the control itself: «Devolver el control» under the picture, and on the card.
  assert.match(src('chat/Live.tsx'), /function LiveActs[^]*onClick=\{onReturn\}[^]*chat\.devolverElControl/)
  assert.match(src('chat/Handoff.tsx'), /returnBrowser\(api\(\)\.post, conversationId, controlId\)/)
})

test('the phone: the page she drives takes the room the thread has, and keeps its size under the keyboard', () => {
  const down = { height: 0, moving: false }
  assert.equal(liveRoom(undefined, 682, down), 682, 'the thread\'s own height, keyboard down')
  assert.equal(liveRoom(682, 640.4, down), 640, 'the room changed (a rotation, a taller composer): followed')
  // The keyboard comes up: the thread shrinks, the page does not (a page resized under the keyboard is laid out again
  // as she types, and the field that takes her keys is switched off while its picture changes size).
  assert.equal(liveRoom(682, 426, { height: 336, moving: true }), 682)
  assert.equal(liveRoom(682, 426, { height: 336, moving: false }), 682)
  assert.equal(liveRoom(682, 540, { height: 0, moving: true }), 682, 'on its way down: not yet')
  assert.equal(liveRoom(682, 682, down), 682)
  // Taken with the keyboard already up: what there is, until it goes down.
  assert.equal(liveRoom(undefined, 426, { height: 336, moving: false }), 426)
  assert.equal(liveRoom(undefined, 0, down), undefined, 'nothing measured yet')
  // The room reaches the stylesheet as --live-room, only while she drives it on the phone; the stage is what is
  // left of it, with no height of its own in pixels, and a line of status never changes that height.
  const live = src('chat/Live.tsx')
  assert.match(live, /className=\{`live\$\{phone && held \? ' fill' : ''\}`\}/)
  assert.match(live, /const fill = mobileLayout && held\n\s+const room = useLiveRoom\(turn, fill\)/)
  assert.match(live, /'--live-room': `\$\{room\}px`/)
  assert.match(src('chat/Handoff.tsx'), /const fill = mobileLayout && here\n\s+const room = useLiveRoom\(card, fill\)/)
  const css = src('styles/live.css')
  assert.match(css, /\.live-turn\.fill,\n\.ask\.handoff\.fill \{[^}]*min-height: calc\(var\(--live-room, 34rem\) - 28px - 36px\);/)
  assert.match(css, /\.live\.fill > \.live-stage\.phone \{\n\s+flex: 1 0 20rem;\n\s+height: auto;/)
  assert.match(css, /\.live\.fill > \.live-note \{\n\s+position: absolute;/)
})

test('the phone: the keyboard left up by the message she sent goes down when the picture appears, never while she writes', () => {
  assert.equal(lowersKeyboard({ touch: true, inComposer: true, draft: '' }), true)
  assert.equal(lowersKeyboard({ touch: true, inComposer: true, draft: '  \n' }), true)
  assert.equal(lowersKeyboard({ touch: true, inComposer: true, draft: 'y de paso' }), false, 'she is already writing something new')
  assert.equal(lowersKeyboard({ touch: true, inComposer: false, draft: '' }), false, 'another field (a private form) keeps its keyboard')
  assert.equal(lowersKeyboard({ touch: false, inComposer: true, draft: '' }), false, 'the Mac keeps the focus where it is')
  // Once, when the picture mounts under the running turn.
  assert.match(src('chat/Live.tsx'), /export const LiveView = memo\(function LiveView[^]*useEffect\(\(\) => \{[^]*lowersKeyboard\(\{ touch: mobileLayout, inComposer: !!field\.closest\('\.composer'\), draft: field\.value \}\)\) field\.blur\(\)\n\s+\}, \[\]\)/)
})
