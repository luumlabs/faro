import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LEGACY_PARTITION, PAYMENT_FRAMES, belongsTo, cookieUrl, originsFor, partitionDir, partitionFor, secretHostAllowed, secretHosts, siteOf, sitesFrom } from '../src/agent-profile.ts'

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
