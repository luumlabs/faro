import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { browserPreview, closedByPage, KEEPS_PICTURE, refusedPage, STREAM_STATES, turnSurface } from '../src/api/live-preview.ts'
import { livePopup } from '../../shared/live-popup.ts'
import es from '../src/i18n/es/chat.ts'
import en from '../src/i18n/en/chat.ts'

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

const row = (name: string, state = 'done') => ({ step: { name }, state })
test('mail journey replaces the native app preview when it moves to the browser, and back', () => {
  const journey = [row('mac_ui'), row('browser_open'), row('browser_click', 'running')]
  assert.equal(turnSurface(journey), 'browser')
  assert.equal(turnSurface([...journey, row('mac_screenshot')]), 'computer')
  assert.equal(turnSurface([row('mac_health'), row('web_search')]), undefined)
})
test('the picture is of what Faro is using now: another tool, or its answer, and it is using neither', () => {
  const browsing = [row('web_search'), row('browser_open'), row('browser_click')]
  // Between two steps in the browser (it is thinking about the next one) it is still there.
  assert.equal(turnSurface(browsing), 'browser')
  // It went on to something else: the browser it used before is not brought back.
  assert.equal(turnSurface([...browsing, row('memory_search', 'running')]), undefined)
  assert.equal(turnSurface([...browsing, row('memory_search')]), undefined)
  assert.equal(turnSurface([...browsing, row('show_chart')]), undefined)
  assert.equal(turnSurface([...browsing, row('memory_search'), row('mac_apps')]), undefined)
  // …and it is back the moment it uses it again.
  assert.equal(turnSurface([...browsing, row('memory_search'), row('browser_snapshot', 'running')]), 'browser')
  // Writing its answer, it has left the page; a step still under way, or waiting on her, has not.
  assert.equal(turnSurface(browsing, true), undefined)
  assert.equal(turnSurface([...browsing, row('browser_type', 'running')], true), 'browser')
  assert.equal(turnSurface([...browsing, row('browser_click', 'waiting')], true), 'browser')
  assert.equal(turnSurface([row('mac_click')], true), undefined)
  // Listing the apps shows no window, and takes it away from none.
  assert.equal(turnSurface([row('mac_click'), row('mac_apps', 'running')], true), 'computer')
  assert.equal(turnSurface([row('mac_apps', 'running')]), undefined)
})
test('a cancelled current surface never brings an old app back', () => {
  assert.equal(turnSurface([row('mac_ui'), row('browser_click', 'stopped')]), undefined)
  assert.equal(turnSurface([row('browser_open'), row('mac_open_app', 'declined')]), undefined)
})
test('missing images have a bounded opening state and recover with an actual frame', () => {
  const base = { online: true, connected: true, started: 1000, now: 1001 }
  assert.equal(browserPreview(base), 'opening')
  assert.equal(browserPreview({ ...base, now: 9000 }), 'delayed')
  assert.equal(browserPreview({ ...base, now: 9000, received: 8999 }), 'ready')
  assert.equal(browserPreview({ ...base, now: 17000, received: 8999 }), 'delayed')
  assert.equal(browserPreview({ ...base, now: 17000, stream: { state: 'ready' } }), 'delayed', 'heartbeat alone cannot fabricate a picture')
})
test('connectivity, stream errors and privacy override any cached picture', () => {
  const base = { online: true, connected: true, started: 1000, now: 1001, received: 1001 }
  assert.equal(browserPreview({ ...base, online: false }), 'offline')
  assert.equal(browserPreview({ ...base, connected: false }), 'unavailable')
  assert.equal(browserPreview({ ...base, stream: { state: 'error', code: 'capture_failed' } }), 'error')
  assert.equal(browserPreview({ ...base, stream: { state: 'unavailable' } }), 'unavailable')
  assert.equal(browserPreview({ ...base, stream: { state: 'private' } }), 'private')
  assert.equal(browserPreview({ ...base, stream: { state: 'private' }, privateView: true }), 'ready')
})
test('a page that has not drawn yet is said in words and keeps the picture she has; it is never called ready', () => {
  const base = { online: true, connected: true, started: 1000, now: 3000 }
  const loading = { state: 'loading' as const }
  assert.equal(browserPreview({ ...base, received: 2500, stream: loading }), 'loading', 'over the last good picture')
  assert.equal(browserPreview({ ...base, stream: loading }), 'loading', 'before any picture: «cargando», not «abriendo»')
  assert.equal(browserPreview({ ...base, now: 20_000, received: 2500, stream: loading }), 'delayed', 'a wait that always ends in words')
  assert.equal(browserPreview({ ...base, now: 20_000, stream: loading }), 'delayed')
  // The store keeps her picture through a stream that starts again or a page that loads; anything else empties it.
  assert.deepEqual([...KEEPS_PICTURE].sort(), ['loading', 'opening', 'ready'])
  for (const state of ['unavailable', 'error', 'private']) assert.equal(KEEPS_PICTURE.has(state), false, state)
})
test('a page with her card that Faro is driving: one line in place of the picture, and no old picture of it left', () => {
  const base = { online: true, connected: true, started: 1000, now: 3000 }
  const withheld = { state: 'withheld' as const, code: 'card_data' }
  assert.equal(browserPreview({ ...base, stream: withheld }), 'withheld')
  assert.equal(browserPreview({ ...base, received: 2999, stream: withheld }), 'withheld', 'a picture this app still had does not count')
  assert.equal(browserPreview({ ...base, now: 60_000, stream: withheld }), 'withheld', 'it is not a wait: it never turns into «tarda»')
  assert.equal(browserPreview({ ...base, connected: false, stream: withheld }), 'unavailable')
  // The store takes the state from the socket and drops the picture it had of that page.
  assert.equal(STREAM_STATES.has('withheld'), true)
  assert.equal(KEEPS_PICTURE.has('withheld'), false)
  const store = src('api/store.ts')
  assert.match(store, /!STREAM_STATES\.has\(e\.state\)\) break/)
  assert.match(store, /frames: KEEPS_PICTURE\.has\(e\.state\) \? s\.frames : Object\.fromEntries\(Object\.entries\(s\.frames\)\.filter\(\(\[key\]\) => key !== e\.sessionKey\)\)/)
  // The stage says it where the picture would be, with nothing to retry under it; «Tomar el control» stays (LiveActs).
  const live = src('chat/Live.tsx')
  assert.match(live, /withheld: 'chat\.vivoTarjeta'/)
  assert.match(live, /<p className="live-stage-wait" role="status">\s*\{preview\.words\}/)
  assert.match(live, /!frame && preview\.state !== 'opening' && preview\.state !== 'withheld'/)
  assert.match(live, /function BrowserLive[^]*<LiveActs[^]*canTake=\{reachable\}/)
  assert.equal(es.vivoTarjeta, 'Aquí hay datos de tu tarjeta: no enseño la página.')
  assert.equal(en.vivoTarjeta, 'Your card details are on this page, so I’m not showing it.')
})
test('a pop-up is named beside its site, above the picture; a refused one is one line under the page that asked for it', () => {
  // What travels (shared/live-popup.ts): a host, or that it was refused; nothing else is kept.
  assert.deepEqual(livePopup({ opener: 'Shop.Example', address: 'https://accounts.example/?secret=1' }), { opener: 'shop.example' })
  assert.deepEqual(livePopup({ opener: '' }), { opener: '' }, 'a pop-up of a page without a host is still a pop-up')
  assert.deepEqual(livePopup({ refused: true }), { refused: true })
  for (const bad of [undefined, null, 'shop.example', { opener: 'shop.example/<b>' }, { opener: 7 }, { refused: 'yes' }, {}]) assert.equal(livePopup(bad), undefined)
  const store = src('api/store.ts')
  assert.match(store, /popup: livePopup\(e\.popup\)/)
  const live = src('chat/Live.tsx')
  // In the head, after the window's own site (never over the page, which on the phone has no room under it).
  assert.match(live, /<SiteName at=\{at\} \/>\s*\{popupOf !== undefined && <span className="live-popup">\{popupOf \? t\('chat\.vivoEmergente', \{ site: visible\(siteLabel\(popupOf\)\) \}\) : t\('chat\.vivoEmergenteSinSitio'\)\}<\/span>\}/)
  // The refused one is said whoever drives, and gives way to what she needs to know about her own input.
  assert.match(live, /: !held\s*\? popupRefused\s*: note === 'moved'/)
  assert.equal(es.vivoEmergente, 'Ventana emergente de {site}')
  assert.equal(en.vivoEmergente, 'Pop-up window from {site}')
  assert.equal(es.vivoEmergenteNoAbierta, 'No abrí la ventana emergente que pidió esta página: su dirección es de tu Mac o de tu red.')
  assert.equal(en.vivoEmergenteNoAbierta, 'I didn’t open the pop-up this page asked for: its address is on your Mac or your network.')
})
test('a page Faro itself refused: one calm line in place of a blank picture, and nothing to take', () => {
  const base = { online: true, connected: true, started: 1000, now: 3000 }
  const refused = { state: 'withheld' as const, code: 'private_page' }
  // The same state as a page with her card (no picture, no wait, no retry), told apart by its code.
  assert.equal(browserPreview({ ...base, stream: refused }), 'withheld')
  assert.equal(browserPreview({ ...base, received: 2999, stream: refused }), 'withheld', 'the picture of the page before does not stand in for it')
  assert.equal(browserPreview({ ...base, now: 60_000, stream: refused }), 'withheld', 'it never turns into «tarda»')
  assert.equal(refusedPage(refused), true)
  assert.equal(refusedPage({ state: 'withheld', code: 'card_data' }), false)
  assert.equal(refusedPage({ state: 'error', code: 'private_page' }), false)
  assert.equal(refusedPage(undefined), false)
  const live = src('chat/Live.tsx')
  // Its own sentence, only while that is the state on screen (offline or unavailable keep theirs).
  assert.match(live, /state === 'withheld' && refusedPage\(stream\) \? 'chat\.vivoPaginaPrivada' : /)
  // «Tomar el control» is not offered for a page her hands could not open either; a window she already holds can still be given back.
  assert.match(live, /const refused = useStore\(\(s\) => refusedPage\(s\.browserStreams\[conversationId\]\)\)/)
  assert.match(live, /\{\(held \|\| !refused\) && \(\s*<LiveActs/)
  assert.equal(es.vivoPaginaPrivada, 'Esta página es privada: no la abro.')
  assert.equal(en.vivoPaginaPrivada, 'This page is private, so I’m not opening it.')
})
test('a page that closed its own window: said as what happened where the picture was, with the way to get it back', () => {
  const base = { online: true, connected: true, started: 1000, now: 3000 }
  const closed = { state: 'unavailable' as const, code: 'page_closed' }
  // No window, so no picture: the state every app already knows, told apart by its code.
  assert.equal(browserPreview({ ...base, stream: closed }), 'unavailable')
  assert.equal(browserPreview({ ...base, received: 2999, stream: closed }), 'unavailable', 'the last picture of a window that is gone does not stand in for it')
  assert.equal(KEEPS_PICTURE.has('unavailable'), false)
  assert.equal(closedByPage(closed), true)
  assert.equal(closedByPage({ state: 'unavailable', code: 'no_session' }), false)
  assert.equal(closedByPage({ state: 'error', code: 'page_closed' }), false)
  assert.equal(closedByPage(undefined), false)
  const live = src('chat/Live.tsx')
  // Its own sentence only while that is the state on screen; «Actualizar» under it asks for the page again.
  assert.match(live, /state === 'unavailable' && closedByPage\(stream\) \? 'chat\.vivoPaginaCerrada' : PREVIEW\[state\]/)
  assert.equal(es.vivoPaginaCerrada, 'La página cerró su propia ventana.')
  assert.equal(en.vivoPaginaCerrada, 'The page closed its own window.')
})
