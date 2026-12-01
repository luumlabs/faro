import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registrable, sameSite, SITE_CHARS, siteLabel, siteParts } from '../src/components/site.ts'

/*
 * How a site's name is written where she decides by it (src/components/site.ts): over a live page, on the card of
 * an account Faro prepared, in the line that says where «Entrar» leads. Whose a host is sits at its right end, so
 * that end is never the one that is cut.
 */

test('the registrable domain: what says whose a host is', () => {
  const cases: [string, string][] = [
    ['banco.es', 'banco.es'],
    ['www.banco.es', 'banco.es'],
    ['accounts.google.com', 'google.com'],
    ['Accounts.Google.COM.', 'google.com'],
    ['accounts.google.com.security-check.evil.example', 'evil.example'],
    ['www.bbva.com.ar', 'bbva.com.ar'],
    ['login.hsbc.co.uk', 'hsbc.co.uk'],
    ['xn--pypal-4ve.com', 'xn--pypal-4ve.com'],
    ['localhost', 'localhost'],
    ['192.168.1.20', '192.168.1.20'],
    ['[::1]', '[::1]'],
    ['', ''],
  ]
  for (const [host, own] of cases) assert.equal(registrable(host), own, host)
  // Under a domain where anyone can have a name, the name is the site: «evil.vercel.app» is not Vercel's.
  assert.equal(registrable('evil.vercel.app'), 'evil.vercel.app')
  assert.equal(registrable('a.b.evil.github.io'), 'evil.github.io')
  assert.equal(registrable('vercel.app'), 'vercel.app')
})

test('a long host is cut on the left: its own domain, at the right end, is always whole', () => {
  // The judge's case: it must never read «accounts.google.com.secur…».
  assert.equal(siteLabel('accounts.google.com.security-check.evil.example'), '…security-check.evil.example')
  assert.deepEqual(siteParts('accounts.google.com.security-check.evil.example'), { lead: '…security-check.', own: 'evil.example' })
  // One that fits is written whole, told apart in its two pieces.
  assert.deepEqual(siteParts('particulares.bancosantander.es'), { lead: 'particulares.', own: 'bancosantander.es' })
  assert.deepEqual(siteParts('banco.es'), { lead: '', own: 'banco.es' })
  assert.deepEqual(siteParts('192.168.1.20'), { lead: '', own: '192.168.1.20' })
  assert.deepEqual(siteParts('localhost'), { lead: '', own: 'localhost' })
  // Only whole labels are kept; when none fits, «…» still says there was more.
  assert.equal(siteLabel('a-very-long-label-that-does-not-fit-anywhere.evil.example'), '…evil.example')
  assert.equal(siteLabel('paypal.com.account.verify.evil.example', 24), '…verify.evil.example')
  // The registrable domain is never cut, however long: the line wraps instead (styles/live.css).
  const long = `${'x'.repeat(50)}.example`
  assert.equal(siteLabel(`login.${long}`), `…${long}`)
  assert.equal(siteLabel(long), long)
  for (const host of ['accounts.google.com.security-check.evil.example', 'a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.evil.co.uk', `${'sub.'.repeat(40)}evil.example`]) {
    const label = siteLabel(host)
    assert.ok(label.endsWith(registrable(host)), label)
    assert.ok(label.length <= SITE_CHARS, label)
    assert.ok(!label.endsWith('…'), label)
  }
})

test('two hosts are the same site only when they share their own domain', () => {
  assert.equal(sameSite('mcp.notion.com', 'www.notion.com'), true)
  assert.equal(sameSite('notion.com', 'notion.com'), true)
  assert.equal(sameSite('notion.com', 'notion.com.evil.example'), false)
  assert.equal(sameSite('notion.com', 'evilnotion.com'), false)
  assert.equal(sameSite('a.vercel.app', 'b.vercel.app'), false)
  assert.equal(sameSite('vercel.app', 'evil.vercel.app'), false)
  assert.equal(sameSite('', ''), false)
  assert.equal(sameSite(undefined, 'notion.com'), false)
  assert.equal(sameSite('localhost', 'localhost'), false)
})
