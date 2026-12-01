import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { completeClientHints, observedClientHints } from '../src/client-hints.ts'

/*
 * Coherent identity (docs/navegador-verificacion.md §5). Measured on Electron 45.2.1 / Chromium 156: scripts and
 * subresource requests carry the true client hints, document and frame navigations carry none. The hints Chromium
 * itself sent are repeated where it left them out; nothing is invented and no other browser is named.
 */

const own = { 'User-Agent': 'Mozilla/5.0 … Chrome/156.0.8078.75 Safari/537.36', 'sec-ch-ua': '"Not:A-Brand";v="8", "Chromium";v="156"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"macOS"' }
const known = observedClientHints(own)!

test('the hints are read only from a request that carries all three, well formed, and that says Chromium', () => {
  assert.deepEqual(known, { ua: '"Not:A-Brand";v="8", "Chromium";v="156"', mobile: '?0', platform: '"macOS"' })
  assert.deepEqual(observedClientHints({ 'Sec-CH-UA': own['sec-ch-ua'], 'Sec-CH-UA-Mobile': '?0', 'Sec-CH-UA-Platform': '"macOS"' }), known, 'header names have no case')
  for (const broken of [
    undefined,
    {},
    { ...own, 'sec-ch-ua-mobile': undefined as any },
    { ...own, 'sec-ch-ua-platform': 'macOS' },
    { ...own, 'sec-ch-ua-mobile': 'no' },
    { ...own, 'sec-ch-ua': 'Chromium 156' },
    { ...own, 'sec-ch-ua': '"Chromium";v="156"\r\nX-Injected: 1' },
    // Not this browser: a list without Chromium is never learned, whatever sent it.
    { ...own, 'sec-ch-ua': '"Not:A-Brand";v="8", "Google Chrome";v="156"' },
  ]) assert.equal(observedClientHints(broken as any), undefined)
})

test('a document or frame request without hints gets the ones this browser sends everywhere else', () => {
  for (const type of ['mainFrame', 'subFrame']) {
    const headers: Record<string, string> = { 'User-Agent': own['User-Agent'], Accept: 'text/html' }
    assert.equal(completeClientHints(headers, known, 'https://example.com/', type), true)
    assert.equal(headers['sec-ch-ua'], '"Not:A-Brand";v="8", "Chromium";v="156"')
    assert.equal(headers['sec-ch-ua-mobile'], '?0')
    assert.equal(headers['sec-ch-ua-platform'], '"macOS"')
    assert.equal(headers['User-Agent'], own['User-Agent'], 'nothing else is touched')
    assert.doesNotMatch(JSON.stringify(headers), /Google Chrome|Electron|faro/i)
  }
})

test('nothing is added when it is not known, not a navigation, not a secure origin, or already there', () => {
  const none = () => ({ Accept: 'text/html' }) as Record<string, string>
  assert.equal(completeClientHints(none(), undefined, 'https://example.com/', 'mainFrame'), false, 'nothing learned yet: nothing invented')
  for (const type of ['xhr', 'script', 'image', 'other', '']) assert.equal(completeClientHints(none(), known, 'https://example.com/', type), false)
  for (const url of ['http://example.com/', 'ftp://example.com/', 'not a url', 'http://192.168.1.4/']) assert.equal(completeClientHints(none(), known, url, 'mainFrame'), false, url)
  // Chromium treats this machine as a secure origin (the development harness).
  assert.equal(completeClientHints(none(), known, 'http://127.0.0.1:8099/', 'mainFrame'), true)
  for (const present of [{ 'sec-ch-ua': '"Chromium";v="157"' }, { 'Sec-CH-UA-Mobile': '?0' }, { 'SEC-CH-UA-PLATFORM': '"macOS"' }] as Record<string, string>[]) {
    const headers = { ...present } as Record<string, string>
    assert.equal(completeClientHints(headers, known, 'https://example.com/', 'mainFrame'), false, 'a hint the browser sent is never overwritten nor completed')
    assert.deepEqual(headers, present)
  }
})

test('the agents’ profile learns from its own requests and completes only navigations', () => {
  const source = readFileSync(new URL('../src/agent-browser.ts', import.meta.url), 'utf8')
  const harden = source.slice(source.indexOf('function harden('), source.indexOf('const REF_RE'))
  assert.match(harden, /onBeforeSendHeaders\(\{ urls: \['<all_urls>'\] \}, \(details, cb\) => \{\s*const headers = details\.requestHeaders\s*const seen = observedClientHints\(headers\)\s*if \(seen\) clientHints = seen/)
  assert.match(harden, /cb\(!seen && completeClientHints\(headers, clientHints, details\.url, String\(details\.resourceType \?\? ''\)\) \? \{ requestHeaders: headers \} : \{\}\)/)
  // The user agent only loses the embedder's tokens; it is never given another browser's brand.
  assert.match(harden, /s\.setUserAgent\(s\.getUserAgent\(\)\.replace\(\/\\s\?Electron\\\/\\S\+\/, ''\)\.replace\(\/\\s\?faro-desktop\\\/\\S\+\/i, ''\)\)/)
  assert.doesNotMatch(source, /Google Chrome/)
})
