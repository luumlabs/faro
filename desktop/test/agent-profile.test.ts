import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AgentOpened, LEGACY_PARTITION, PAYMENT_FRAMES, belongsTo, cookieUrl, originsFor, partitionDir, ownServiceAllowed, partitionFor, secretHostAllowed, secretHosts, siteOf, sitesFrom } from '../src/agent-profile.ts'

/*
 * Each agent's own browser profile (src/agent-profile.ts): one Chromium partition per agent, the old shared one
 * only for the agent the server bound it to, and the sites a profile is signed in to, read from its cookies.
 */

test('every agent gets its own partition; the old shared one only when the server says it is that agent', () => {
  assert.equal(partitionFor('agt_compras', false), 'persist:agent-agt_compras')
  assert.equal(partitionFor('agt_inv', undefined), 'persist:agent-agt_inv')
  assert.notEqual(partitionFor('agt_a', false), partitionFor('agt_b', false))
  assert.equal(partitionFor('agt_faro', true), LEGACY_PARTITION)
  assert.equal(partitionDir(partitionFor('agt_compras', false)), 'Partitions/agent-agt_compras')
  assert.equal(partitionDir(LEGACY_PARTITION), 'Partitions/faro-agent')
})

test('no agent, no profile: a missing or forged id never falls back to the main agent\'s sign-ins', () => {
  for (const bad of [undefined, null, '', '../x', 'agt a', 'a'.repeat(65), 42, { id: 'x' }]) {
    assert.throws(() => partitionFor(bad, false), /Agente inválido/, String(bad))
    assert.throws(() => partitionFor(bad, true), /Agente inválido/, String(bad))
  }
})

test('sites: hosts fold into the site they belong to', () => {
  assert.equal(siteOf('www.amazon.es'), 'amazon.es')
  assert.equal(siteOf('.accounts.google.com'), 'google.com')
  assert.equal(siteOf('www.amazon.com.mx'), 'amazon.com.mx')
  assert.equal(siteOf('e-menu.sunat.gob.pe'), 'sunat.gob.pe')
  assert.equal(siteOf('www.bbc.co.uk'), 'bbc.co.uk')
  assert.equal(siteOf('lupe.github.io'), 'lupe.github.io')
  assert.equal(siteOf('example.com'), 'example.com')
  assert.ok(belongsTo('.amazon.es', 'amazon.es'))
  assert.ok(belongsTo('www.amazon.es', 'amazon.es'))
  assert.ok(!belongsTo('notamazon.es', 'amazon.es'))
  assert.ok(!belongsTo('amazon.es.evil.com', 'amazon.es'))
})

test('the profile lists where it is signed in apart from sites that only left cookies; expired ones do not count', () => {
  const now = 1_800_000_000
  const sites = sitesFrom(
    [
      { name: '__Secure-1PSID', domain: '.google.com', secure: true, httpOnly: true, expirationDate: now + 1e6 },
      { name: 'NID', domain: '.google.com', expirationDate: now + 1e6 },
      { name: 'at-main', domain: '.amazon.es', secure: true },
      { name: '_ga', domain: '.tienda.example', expirationDate: now + 1e6 },
      { name: 'csrftoken', domain: 'foro.example', expirationDate: now + 1e6 },
      { name: 'user_session', domain: 'github.com', expirationDate: now - 10 },
      { name: 'IDE', domain: '.doubleclick.net', expirationDate: now + 1e6 },
    ],
    now,
  )
  assert.deepEqual(
    sites.map((s) => [s.site, s.signedIn, s.cookies]),
    [
      ['google.com', true, 2],
      ['amazon.es', true, 1],
      ['doubleclick.net', false, 1],
      ['foro.example', false, 1],
      ['tienda.example', false, 1],
    ],
  )
  // Only domains and counts: nothing of a cookie's value ever leaves the desktop.
  assert.ok(sites.every((s) => Object.keys(s).sort().join() === 'cookies,signedIn,site'))
})

test('signing out of a site reaches its cookies and the storage of its own origins only', () => {
  assert.equal(cookieUrl({ name: 'a', domain: '.amazon.es', secure: true, path: '/ap' }), 'https://amazon.es/ap')
  assert.equal(cookieUrl({ name: 'a', domain: 'foro.example' }), 'http://foro.example/')
  const origins = originsFor('amazon.es', [{ name: 'a', domain: '.www.amazon.es' }, { name: 'b', domain: 'pay.amazon.es' }, { name: 'c', domain: '.other.com' }])
  assert.ok(origins.includes('https://amazon.es') && origins.includes('https://www.amazon.es') && origins.includes('https://pay.amazon.es'))
  assert.ok(!origins.some((o) => o.includes('other.com')))
})

test('a vault login goes only to the exact site she approved, page and frame; a card also to its payment provider (audit 2026-11-10, M1)', () => {
  const login = secretHosts('login', 'Example.com')
  assert.deepEqual(login, { exact: true, allowed: ['example.com'] })
  assert.ok(secretHostAllowed('example.com', login))
  assert.ok(secretHostAllowed('www.example.com', login), 'www. aside, as the Cofre saves it')
  // A frame of a subdomain (someone else's content there would read the password), a look-alike, a provider.
  for (const host of ['usuarios.example.com', 'login.example.com', 'evil-example.com', 'example.com.evil.test', 'js.stripe.com', '']) assert.ok(!secretHostAllowed(host, login), host)
  // Anything that is not a card is treated as a login.
  assert.deepEqual(secretHosts(undefined, 'example.com'), login)
  assert.deepEqual(secretHosts('login', 'www.example.com'), login)

  const card = secretHosts('card', 'tienda.example')
  assert.equal(card.exact, false)
  assert.deepEqual(card.allowed, ['tienda.example', ...PAYMENT_FRAMES])
  for (const host of ['tienda.example', 'pago.tienda.example', 'js.stripe.com', 'checkout.paypal.com']) assert.ok(secretHostAllowed(host, card), host)
  for (const host of ['evil.test', 'notstripe.com', 'stripe.com.evil.test', 'tienda.example.evil.test']) assert.ok(!secretHostAllowed(host, card), host)

  // No expected site: nothing is allowed, for either kind.
  for (const kind of ['login', 'card']) {
    assert.ok(!secretHostAllowed('example.com', secretHosts(kind, '')))
    assert.ok(!secretHostAllowed('example.com', secretHosts(kind, undefined)))
  }
})

/*
 * Faro's own Actual on this Mac (http://127.0.0.1:<port>): only the agent's own browser_open, and Actual's own pages,
 * reach it. A page load with no initiator used to count as «the agent opened it», but a page's window.open (which
 * the browser turns into a load of its own) and a redirect have none either (audit 2026-11-10).
 */
const ACTUAL = 'http://127.0.0.1:5007'
const isOwn = (url: string | undefined) => !!url && (url.startsWith(`${ACTUAL}/`) || url === ACTUAL || url.startsWith('ws://127.0.0.1:5007/'))
const page = (url: string, initiatorOrigin?: string) => ({ url, resourceType: 'mainFrame', ...(initiatorOrigin ? { initiatorOrigin } : {}) })

test('own service: a page load reaches it only when the agent itself opened it in that window', () => {
  const opened = new AgentOpened()
  // Nothing opened by the agent: a load with no initiator (window.open → loadURL, a redirect) is refused.
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/budget`), isOwn, opened.origin(7)), false)
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/budget`), isOwn, opened.origin(undefined)), false)

  // browser_open on Actual: that load, its own redirects (/ → /login) and a reload go through; in that window only.
  opened.begin(7, `${ACTUAL}/`, true)
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/`), isOwn, opened.origin(7)), true)
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/login`), isOwn, opened.origin(7)), true)
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/`), isOwn, opened.origin(8)), false)
  // Another port of this Mac is not that service.
  assert.equal(ownServiceAllowed(page('http://127.0.0.1:5008/'), isOwn, opened.origin(7)), false)
  opened.end(7, `${ACTUAL}/login`)
  opened.navigated(7, `${ACTUAL}/budget`)
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/budget`), isOwn, opened.origin(7)), true)

  // The window leaves for another site: that site cannot send it back (window.open, a redirect).
  opened.navigated(7, 'https://evil.example/')
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/budget`), isOwn, opened.origin(7)), false)
})

test('own service: opening another site, or a load that ends elsewhere, never counts as opening it', () => {
  const opened = new AgentOpened()
  // browser_open on a site that redirects to Actual.
  opened.begin(3, 'https://evil.example/go', false)
  assert.equal(ownServiceAllowed(page(`${ACTUAL}/budget`), isOwn, opened.origin(3)), false)
  opened.end(3, 'https://evil.example/go')
  assert.equal(opened.origin(3), undefined)
  // The agent's own load of Actual is on its way while an earlier navigation lands: still its own.
  opened.begin(3, `${ACTUAL}/`, true)
  opened.navigated(3, 'https://slow.example/')
  assert.equal(opened.origin(3), ACTUAL)
  // …but if that load ends somewhere else (it failed, or was replaced), it is over.
  opened.end(3, 'https://slow.example/')
  assert.equal(opened.origin(3), undefined)
  // Opening another site after Actual forgets it; so does the window closing.
  opened.begin(3, `${ACTUAL}/`, true)
  opened.begin(3, 'https://tienda.example/', false)
  assert.equal(opened.origin(3), undefined)
  opened.begin(4, `${ACTUAL}/`, true)
  opened.forget(4)
  assert.equal(opened.origin(4), undefined)
})

test('own service: its own pages reach it, another site\'s never, whatever the kind of request', () => {
  const opened = new AgentOpened()
  const req = (url: string, initiatorOrigin: string | undefined, resourceType: string) => ({ url, initiatorOrigin, resourceType })
  assert.equal(ownServiceAllowed(req(`${ACTUAL}/sync`, ACTUAL, 'xhr'), isOwn, undefined), true)
  assert.equal(ownServiceAllowed(req('ws://127.0.0.1:5007/echo', ACTUAL, 'webSocket'), isOwn, undefined), true)
  for (const kind of ['xhr', 'image', 'subFrame', 'mainFrame', 'webSocket']) {
    assert.equal(ownServiceAllowed(req(`${ACTUAL}/sync`, 'https://evil.example', kind), isOwn, undefined), false, kind)
    assert.equal(ownServiceAllowed(req(`${ACTUAL}/sync`, 'null', kind), isOwn, undefined), false, kind)
    // Even in a window the agent opened Actual in: a page of another site there is still another site.
    opened.begin(1, `${ACTUAL}/`, true)
    assert.equal(ownServiceAllowed(req(`${ACTUAL}/sync`, 'https://evil.example', kind), isOwn, opened.origin(1)), false, kind)
  }
  // No initiator and not a page load (a fetch nobody can be named for): refused.
  assert.equal(ownServiceAllowed(req(`${ACTUAL}/sync`, undefined, 'xhr'), isOwn, ACTUAL), false)
  assert.equal(ownServiceAllowed(req('not a url', undefined, 'mainFrame'), isOwn, ACTUAL), false)
})

test('sign-out includes visited storage-only subdomains and ports, but no neighboring site', async () => {
  const { ProfileOrigins } = await import('../src/profile-origins.ts')
  let saved: any = {}
  const store = { load: () => saved, save: (all: any) => { saved = JSON.parse(JSON.stringify(all)) } }
  const first = new ProfileOrigins(store)
  first.seen('one', 'https://app.example.com:8443/account?token=private')
  first.seen('one', 'https://dashboard.example.com/login')
  first.seen('one', 'https://other.example.net/')
  first.seen('two', 'https://isolated.example.com/')
  const origins = originsFor('example.com', [{ name: '_ga', domain: '.example.com' }], new ProfileOrigins(store).origins('one'))
  assert.ok(origins.includes('https://app.example.com:8443'))
  assert.ok(origins.includes('https://dashboard.example.com'))
  assert.equal(origins.includes('https://other.example.net'), false)
  assert.equal(origins.includes('https://isolated.example.com'), false)
})
