import assert from 'node:assert/strict'
import test from 'node:test'
import { researchQueryScopes } from '../src/tools/search-domains.ts'
import { extractPageMarkdown } from '../src/services/html-text.ts'
import { appleGuideHeaders } from '../src/tools/official-docs.ts'
import { releaseCards, releaseKey, releasePassage, requestedRelease } from '../src/tools/software-release.ts'
import type { SearchHit } from '../src/tools/web-research.ts'

const topic = 'iPadOS 18 open two apps in Split View'
const target = requestedRelease(topic)!
const address = 'https://manual.example/tutorial'
const title = 'Split View on iPadOS 18'
const steps = 'On iPadOS 18 tap the three dots, select Split View, then open the second app.'
const card: SearchHit = { title, url: address, snippet: '', source: 'index' }
const cards = (hit: SearchHit) => releaseCards([hit], [], target, new Map(), topic)

test('bind the edition to its named product and respect a requested minor version', () => {
  assert.equal(requestedRelease('Prepare 18 tablets for Split View'), undefined)
  assert.equal(requestedRelease('compare iPadOS 18 and iPadOS 27'), undefined)
  assert.equal(requestedRelease('iPadOS 18 to 27 Split View'), undefined)
  assert.equal(releaseKey(requestedRelease('iPad OS versión 18.2 cambiar ventana')!), 'ipados:18.2')
  assert.equal(releasePassage(requestedRelease('iPadOS 18.2 Split View')!, topic, '', address, steps, 1000), undefined)
})

test('only the matching part of a multi-edition article reaches the reader', () => {
  const article = steps + ' On iPadOS 27 select the window controls and resize both apps.'
  assert.equal(releasePassage(target, topic, 'iPad Multitasking', address, article, 1000), steps)
  const sections = ['## iPad multitasking', '### iPadOS 18', steps, '#### Keyboard', 'The keyboard can also select the second app.',
    '## Related articles', '[Default PDF app in iPadOS 26](https://manual.example/pdf)', 'Updated yesterday.'].join('\n')
  const passage = releasePassage(target, topic, 'iPad multitasking', address, sections, 1000)!
  assert.match(passage, /The keyboard can also/)
  assert.doesNotMatch(passage, /Related articles|PDF|yesterday/)
  assert.equal(releasePassage(target, topic, title, address, 'On macOS 15 open two apps in Split View by holding the green button on the Mac window.', 1000), undefined)
  assert.equal(releasePassage(target, topic, title, address, 'On iPadOS 27 the window controls now let you open two apps side by side.', 1000), undefined)
})

test('a linked label or heading alone does not document the steps on either extraction path', () => {
  const linked = '<p>For complete instructions, see <a href="/elsewhere">Open two apps in Split View</a>. This directory lists external articles alphabetically.</p>'
  for (const mode of ['article', 'full'] as const) {
    const html = '<html><head><title>' + title + '</title></head><body><article><h1>' + title + '</h1>' +
      linked + '<p>' + 'The editors have organized this directory by publication date. '.repeat(5) + '</p></article></body></html>'
    const parsed = extractPageMarkdown(html, address, mode, false, true)
    assert.match(parsed.text, /\[Open two apps in Split View\]/)
    assert.equal(releasePassage(target, topic, parsed.title, address, parsed.text, 1000), undefined)
  }
})

test('an unverified card preserves the exact manual URL and drops irrelevant lists', () => {
  const official = { ...card, title: 'Open two apps in Split View', url: 'https://support.apple.com/guide/ipad/open-two-apps-ipad42/18.0/ipados/18.0', snippet: steps }
  const first = cards(official)
  assert.equal(first[0]?.url, official.url)
  assert.match(first[0]!.meta!, /edición sin confirmar/)
  assert.equal(first[0]!.snippet, '')
  assert.deepEqual(cards(first[0]!), first)
  assert.deepEqual(cards({ ...card, title: 'List of built-in macOS apps' }), [])
  assert.deepEqual(cards({ ...card, title: 'List of built-in iOS apps' }), [])
  assert.deepEqual(cards({ ...card, title: 'iPhone Duo: Open Two Apps Side by Side' }), [])
  const comparison = { ...card, title: 'Split View on iPhone compared with iPad multitasking' }
  assert.deepEqual(cards(comparison), [])
  const confirmed = { ...comparison, excerpt: steps, verifiedRelease: releaseKey(target) }
  assert.equal(releaseCards([comparison], [confirmed], target, new Map(), topic)[0]?.snippet, steps)
})

test('an archived comment keeps its own wording, attribution and permalink for the named edition', () => {
  const comment: SearchHit = { ...card, title: 'Comentario en «Split View en iPadOS 18»',
    redditEvidence: 'archive', evidenceProvider: 'Arctic Shift', url: 'https://www.reddit.com/r/example/comments/abcd/topic/efgh/',
    meta: 'Archivo Arctic Shift · comentario de u/example', snippet: steps }
  const [verified] = cards(comment)
  assert.equal(verified?.url, comment.url)
  assert.match(verified!.meta!, /pasaje de archivo.*comentario de u\/example/)
  assert.equal(verified!.snippet, steps)
  for (const candidate of [{ ...comment, snippet: steps.replace('iPadOS 18', 'iPadOS 27') }, { ...comment, redditEvidence: 'index' as const }]) {
    assert.equal(cards(candidate)[0]?.snippet, '')
  }
})

test('negotiate the publisher locale indicated by the guide URL', () => {
  const guide = '/guide/ipad/tutorial-ipad42/18.0/ipados/18.0'
  const origin = 'https://support.apple.com'
  assert.deepEqual(appleGuideHeaders(origin + guide), { 'accept-language': 'en-US,en;q=0.9' })
  assert.deepEqual(appleGuideHeaders(origin + '/es-mx' + guide), { 'accept-language': 'es-MX,es;q=0.9' })
  assert.deepEqual(appleGuideHeaders(origin + '/en-asia' + guide), { 'accept-language': 'en' })
  assert.deepEqual(appleGuideHeaders(address), {})
})

test('a duplicate or excluded subquery cannot shift an edition check onto another saved question', () => {
  const main = 'tidal mills site:manual.example'
  const extra = [main.toUpperCase(), 'alpacas site:elsewhere.example', topic]
  const running = researchQueryScopes(main, extra, [], [], 4)
  const resumed = researchQueryScopes(main, extra, [], [], Infinity)
  assert.deepEqual(running.localScopes.map(s => s.topic), ['tidal mills', topic])
  assert.deepEqual(resumed.localScopes.slice(0, 2).map(s => s.topic), ['tidal mills', topic])
})
