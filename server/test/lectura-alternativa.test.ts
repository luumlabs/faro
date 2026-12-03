import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { runWebResearch } from '../src/tools/web-research.ts'

type Reply = { status?: number; body?: string; to?: string; type?: string; delay?: number; stalls?: boolean }
const manual = 'https://handbook.example'
const other = 'https://journal.example'
const article = (label: string) => ({ body: '<html><body><article><h1>' + label + '</h1><p>' +
  (label + ' documents the operating conditions and observed materials. ').repeat(5) + '</p></article></body></html>' })

function providers(t: TestContext, ranked: string[], fixture: Record<string, Reply>, descriptions: Record<string, string> = {}) {
  const reads: string[] = []
  const lookups: string[] = []
  let active = 0
  let peak = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown) => String(url).includes('api.openalex.org')
    ? Response.json({ results: ranked.map(id => ({ id, title: 'Pigments', primary_location: { source: { display_name: descriptions[id] } } })) })
    : new Response('<feed></feed>'))
  const dnsMock = t.mock.method(dns, 'lookup', async (hostname: string) => {
    lookups.push(hostname)
    return [{ address: '203.0.113.1', family: 4 }]
  })
  const httpMock = t.mock.method(https, 'request', (url: URL, _opts: unknown, done: (response: Readable) => void) => {
    const target = url.href
    reads.push(target)
    peak = Math.max(peak, ++active)
    const reply = fixture[target] ?? { status: 404 }
    const end = () => {
      const deliver = () => {
        active--
        done(Object.assign(Readable.from([Buffer.from(reply.body ?? '')]), {
          statusCode: reply.status ?? (reply.to ? 302 : 200),
          headers: { 'content-type': reply.type ?? 'text/html', ...(reply.to && { location: reply.to }) },
        }))
      }
      if (reply.stalls) return
      if (reply.delay) setTimeout(deliver, reply.delay)
      else queueMicrotask(deliver)
    }
    return Object.assign(new EventEmitter(), { end })
  })
  syncBuiltinESMExports()
  t.after(() => { httpMock.mock.restore(); dnsMock.mock.restore(); syncBuiltinESMExports() })
  return { reads, lookups, peak: () => peak }
}

function deepRead(count = 1, domains = ['handbook.example', 'journal.example']) {
  return runWebResearch({ query: 'pigments', focus: 'academic', scale: 'quick', extractTop: count, domains })
}

for (const [name, first] of [
  ['HTTP 503', { status: 503 }],
  ['empty HTML', { body: '<html><body></body></html>' }],
  ['blank text', { body: ' \n ', type: 'text/plain' }],
  ['empty JSON', { body: '[ ]', type: 'application/json' }],
] as const) {
  test('deep reading a manual uses the next ranked page after ' + name, async t => {
    const urls = ['/closed', '/chapter', '/unused'].map(path => manual + path)
    const { reads } = providers(t, urls, { [urls[0]!]: first, [urls[1]!]: article('Chapter evidence') })
    const found = await deepRead(1, ['handbook.example'])
    assert.match(found.content, /Lectura profunda[\s\S]*Chapter evidence/)
    assert.deepEqual(reads, urls.slice(0, 2))
    assert(found.urls.includes(urls[1]!))
  })
}

test('deep reading tries distinct hosts first and backfills duplicate final citations', async t => {
  const ranked = manual + '/ranked'
  const independent = manual + '/independent'
  const mirror = other + '/mirror'
  const final = manual + '/record'
  const { reads } = providers(t, [ranked, independent, mirror], {
    [ranked]: { to: final },
    [mirror]: { to: final + '?utm_source=mirror' },
    [final]: article('First record'),
    [final + '?utm_source=mirror']: article('Mirrored record'),
    [independent]: article('Independent record'),
  })
  const found = await deepRead(2)
  assert.deepEqual(reads.slice(0, 2), [ranked, mirror])
  const section = found.content.split('## Lectura profunda')[1] ?? ''
  assert.equal(section.match(/^### /gm)?.length, 2)
  assert.match(section, /Independent record/)
  assert.equal(section.match(/https:\/\/handbook.example\/record/g)?.length, 1)
})

test('an out-of-scope redirect makes no DNS lookup or request to the other site, and a later page still works', async t => {
  const redirect = manual + '/redirect'
  const chapter = manual + '/chapter'
  const blocked = 'https://forbidden.example/evidence'
  const { reads, lookups } = providers(t, [redirect, chapter], {
    [redirect]: { to: blocked },
    [blocked]: article('Wrong scope'),
    [chapter]: article('Scoped evidence'),
  })
  const found = await deepRead(1, ['handbook.example'])
  assert(!lookups.includes('forbidden.example'))
  assert.deepEqual(reads, [redirect, chapter])
  assert.match(found.content, /Lectura profunda[\s\S]*Scoped evidence/)
  assert(!found.urls.includes(blocked))
})

test('deep reading a persistently unavailable manual has a finite attempt budget and keeps indexed citations', async t => {
  const urls = Array.from({ length: 6 }, (_, i) => manual + '/page-' + i)
  const { reads } = providers(t, urls, {})
  const found = await deepRead(1, ['handbook.example'])
  assert.deepEqual(reads, urls.slice(0, 3))
  assert.doesNotMatch(found.content, /Lectura profunda/)
  assert.deepEqual(found.urls, urls)
  assert.match(found.content, /sin pasaje recuperado/i)
  assert.equal(found.content.match(/HTTP 404/g)?.length, 3)
  assert.match(found.content, /fichas de los proveedores/i)
})

test('an unread publisher gets its second page before an already cited publisher gets another excerpt', async t => {
  const first = manual + '/first'
  const extra = manual + '/extra'
  const outage = other + '/outage'
  const chapter = other + '/chapter'
  const { reads } = providers(t, [first, extra, outage, chapter], {
    [first]: article('Initial evidence'),
    [extra]: article('Additional evidence'),
    [outage]: { status: 503, delay: 5 },
    [chapter]: article('Second publisher'),
  })
  const found = await deepRead(2)
  assert.deepEqual(reads, [first, outage, chapter])
  assert.match(found.content, /Lectura profunda[\s\S]*Second publisher/)
})

test('deep reading caps concurrent candidates at three even when five excerpts are requested', async t => {
  const urls = ['one', 'two', 'three', 'four', 'five', 'six'].map(name => 'https://' + name + '.handbook.example/article')
  const replies = Object.fromEntries(urls.map(url => [url, { ...article('Published findings'), delay: 5 }]))
  const { reads, peak } = providers(t, urls, replies)
  const found = await deepRead(5)
  assert.equal(peak(), 3)
  assert.deepEqual(reads, urls.slice(0, 5))
  assert.equal(found.content.split('## Lectura profunda')[1]?.match(/^### /gm)?.length, 5)
})

test('the original global deadline preserves a completed excerpt and stops the remaining queue', async t => {
  const verified = manual + '/verified'
  const stalled = other + '/stalled'
  const unused = other + '/never-requested'
  const { reads } = providers(t, [verified, stalled, unused], {
    [verified]: article('Verified excerpt'), [stalled]: { stalls: true }, [unused]: article('Late excerpt'),
  })
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => nativeTimeout(ms === 9_000 ? 65 : ms))
  const keepAlive = setTimeout(() => {}, 500)
  try {
    const found = await deepRead(2)
    assert.deepEqual(reads, [verified, stalled])
    assert.match(found.content, /Lectura profunda[\s\S]*Verified excerpt/)
    assert.doesNotMatch(found.content, /Late excerpt/)
  } finally { clearTimeout(keepAlive) }
})

test('two questions get reads by topic and retain their own query when choosing a passage', async t => {
  const overview = manual + '/pigments'
  const detail = manual + '/pigment-firing-temperature'
  const glaze = other + '/kiln-glaze'
  const urls = [overview, glaze, detail]
  const content = 'The kiln glaze first hardens when its cooling curve reaches the specified temperature.'
  const long = 'General guidance on firing temperature. '.repeat(170) + content + ' Additional notes.'.repeat(90)
  const {reads} = providers(t, urls, {
    [overview]: article('Pigments overview'),
    [detail]: article('Pigment firing temperature'),
    [glaze]: {body:'<html><article><p>' + long + '</p></article></html>'},
  })
  const result = await runWebResearch({query:'pigment firing temperature', queries:['kiln glaze cooling curve'],
    domains:['handbook.example','journal.example'], focus:'academic', scale:'deep', extractTop:2})
  assert.deepEqual(new Set(reads), new Set([detail, glaze]))
  assert.ok(result.content.includes(content))
  assert.match(result.content, /Consulta 1 · pigment firing temperature · pasaje \[\d+\]/)
  assert.match(result.content, /Consulta 2 · kiln glaze cooling curve · pasaje \[\d+\]/)
})

test('a question with no matching passage stays visible when the other question succeeds', async t => {
  const main = manual + '/pigment-temperature'
  providers(t, [main], {[main]:article('Pigment temperature')})
  const result = await runWebResearch({query:'pigment temperature',queries:['submarine ballast'],
    domains:['handbook.example'],focus:'academic',scale:'deep',extractTop:2})
  assert.match(result.content,/Consulta 2 · submarine ballast · sin pasaje recuperado/)
  assert.match(result.content,/Consulta 1 · pigment temperature · pasaje \[1\]/)
})

test('the deep response reserves both passages before emitting complete index entries', async t => {
  const hosts = ['manual.example','journal.example','papers.example','catalog.example']
  const paths = Array.from({length:16}, (_, i) => {
    const topic = i === 0 ? 'cadmium-pigment' : i === 1 ? 'copper-glaze' : 'inventory'
    return 'https://' + hosts[i % hosts.length] + '/' + topic + '/' + 'a'.repeat(1400) + '/' + i
  })
  const marker = ['Cadmium pigment retains the measured yellow hue.', 'Copper glaze produces a distinct green finish.']
  const replies = { [paths[0]!]:article(marker[0]!), [paths[1]!]:article(marker[1]!) }
  providers(t, paths, replies)
  const result = await runWebResearch({query:'cadmium pigment', queries:['copper glaze'],
    domains:hosts,focus:'academic',scale:'deep',maxResults:16,extractTop:2})
  assert.ok(result.content.length <= 19_000)
  for (const phrase of marker) assert.ok(result.content.split('## Lectura profunda')[1]?.includes(phrase))
})

test('conflicting readings keep both citations and identify the unavailable source behind an indexed claim', async t => {
  const first = manual + '/pigment-observation'
  const second = other + '/pigment-replication'
  const unavailable = 'https://annual.example/reflectance'
  const urls = [first, second, unavailable]
  const bodies = ['Pigment brightness rose by 12 units.', 'Pigment brightness fell by 8 units.']
  providers(t, urls, {
    [first]: article(bodies[0]!), [second]: article(bodies[1]!), [unavailable]: {status:503},
  }, { [unavailable]: 'Indexed estimate gives 500 units.' })
  const result = await runWebResearch({query:'pigment brightness', queries:['reflectance'],
    domains:['handbook.example','journal.example','annual.example'],focus:'academic',scale:'deep',extractTop:3})
  const [index, readings] = result.content.split('## Lectura profunda')
  assert.ok(index?.includes('Indexed estimate gives 500 units.'))
  assert.ok(!readings?.includes('500 units'))
  assert.match(index!, /Consulta 2 · reflectance · sin pasaje recuperado/)
  assert.ok(index?.split('\n').some(line => line.includes(unavailable) && line.includes('HTTP 503')))
  const blocks = readings?.split(/^### /m).slice(1)
  assert.equal(blocks?.length, 2)
  for (const [i, url] of [first, second].entries()) {
    const match = blocks?.find(block => block.includes(url))
    assert.ok(match)
    assert.ok(match.includes(bodies[i]!))
    assert.ok(!match.includes(bodies[1 - i]!))
  }
  assert.ok(!readings?.includes(unavailable))
})

test('a failed Swift render document identifies the HTTP status on the indexed chapter', async t => {
  const chapter = 'https://docs.swift.org/swift-book/documentation/the-swift-programming-language/concurrency/'
  const json = 'https://docs.swift.org/swift-book/data/documentation/the-swift-programming-language/concurrency.json'
  const { reads } = providers(t, [chapter], { [json]: {status:503} })
  const result = await runWebResearch({query:'concurrency',focus:'academic',scale:'quick',extractTop:1,domains:['docs.swift.org']})
  assert.deepEqual(reads, [json])
  assert.match(result.content, /sin pasaje recuperado/)
  assert.ok(result.content.split('\n').some(line => line.includes(chapter) && line.includes('HTTP 503')))
})

test('an interrupted reading resumes the pending source with the previous passage and no new discovery', async t => {
  const first = manual + '/east', second = other + '/west'
  const fixture: Record<string,Reply> = {[first]:article('East receipt'), [second]:{stalls:true}}
  const {reads} = providers(t, [first,second], fixture)
  const controller = new AbortController()
  const req = {query:'pigments', focus:'academic' as const, scale:'quick' as const, extractTop:2,
    domains:['handbook.example','journal.example']}
  let snapshot: import('../src/tools/web-research.ts').ResearchSnapshot | undefined
  await assert.rejects(runWebResearch(req, {signal:controller.signal, recovery:{save(s) {
    snapshot=structuredClone(s)
    if (s.readings.some(r=>r.requestedUrl===first)) controller.abort()
  }}}), {name:'AbortError'})
  assert.ok(snapshot?.readings.some(r=>r.excerpt.includes('East receipt')))
  assert.deepEqual(reads,[first,second])
  const discovery = t.mock.method(globalThis,'fetch',()=>{throw new Error('Discovery was retried')})
  fixture[first] = {status:503}
  fixture[second] = article('West receipt')
  const result = await runWebResearch(req, {recovery:{previous:snapshot, save(s){snapshot=s}}})
  assert.equal(discovery.mock.callCount(),0)
  assert.deepEqual(reads,[first,second,second])
  assert.match(result.content,/East receipt/)
  assert.match(result.content,/West receipt/)
  assert.equal(snapshot?.resumed,true)
  const after = await runWebResearch(req,{recovery:{previous:snapshot,save(){throw Error('unexpected write')}}})
  assert.equal(discovery.mock.callCount(),0)
  assert.deepEqual(reads,[first,second,second])
  assert.match(after.content,/Investigación parcial/)
  assert.ok(after.content.includes('East receipt') && after.content.includes('West receipt'))
})

test('un enlace de buscador a una guía, incluso con tracking o una redirección, debe demostrar capítulo y edición', async t => {
  const archived = 'https://support.apple.com/guide/ipad/medir-ipad123a/18/ipados/18'
  const unverified = article('An unrelated unverified chapter')
  const redirect = manual + '/apple-book'
  const { reads } = providers(t, [archived + '/?utm_medium=book', redirect, archived + '?version=2'], {
    [archived]: unverified, [redirect]: { to: archived }, [archived + '?version=2']: unverified,
  })
  const result = await deepRead(2, ['handbook.example', 'support.apple.com'])
  assert(reads.includes(archived))
  assert(reads.includes(redirect))
  assert(!reads.some(url => url.includes('?')))
  assert.doesNotMatch(result.content, /Lectura profunda|unrelated unverified chapter/i)
})

test('las fichas, los enlaces y el pasaje usan el capítulo verificado antes y después de recuperar la búsqueda', async t => {
  const { officialDocs } = await import('../src/tools/official-docs.ts')
  const base = 'https://support.apple.com/guide/safari/'
  const indexUrl = base + 'cpsh003/27.0/mac/27'
  const stable = base + 'cpsh003/mac'
  const final = base + 'keyboard-shortcuts-cpsh003/mac'
  const body = '<html lang="en"><head><link rel="canonical" href="' + final + '"></head><body>' +
    '<select id="version-dropdown"><option selected data-direct-url="' + indexUrl + '"></option></select>' +
    '<div id="article-section"><body id="cpsh003"><h1>Keyboard shortcuts</h1>' +
    '<p>To select the next tab from the keyboard, press the indicated keys while the Safari window is active.</p></body></div></body></html>'
  const { reads } = providers(t, [], { [stable]: { to: final }, [final]: { body } })
  t.mock.method(officialDocs, 'search', async () => [{ title:'Keyboard shortcuts', url:indexUrl, snippet:'Keyboard shortcuts', source:'official-docs:apple' }])
  const parameters = { query: 'Safari keyboard shortcuts', domains: ['support.apple.com'], focus: 'reference' as const, scale: 'quick' as const, extractTop: 1 }
  let checkpoint: import('../src/tools/research-snapshot.ts').ResearchSnapshot | undefined
  const first = await runWebResearch(parameters, { recovery: { save: value => { checkpoint = structuredClone(value) } } })
  assert.equal(checkpoint?.readings[0]?.requestedUrl, indexUrl)
  assert.equal(checkpoint?.readings[0]?.url, final)
  assert(checkpoint)
  const otherCard = { hit: { title: 'Ficha sin lectura', url: final, snippet: 'Otra ficha del índice', source: 'duckduckgo' }, questions: [0] }
  const saved = { ...checkpoint, hits: [otherCard, ...checkpoint.hits] }
  const resumed = await runWebResearch(parameters, { recovery: { previous: saved, save() {} } })
  const interruptedAgain = await runWebResearch(parameters, { recovery: { previous: { ...saved, resumed: true }, save() {} } })
  const expired = await runWebResearch(parameters, { recovery: { previous: { ...saved, elapsedMs: 30_000 }, save() {} } })
  for (const receipt of [first, resumed, interruptedAgain, expired]) {
    assert.deepEqual(receipt.urls, [final])
    assert.deepEqual(receipt.hits.map(hit => hit.url), [final])
    assert(receipt.content.includes(final) && !receipt.content.includes(indexUrl))
    assert.deepEqual(receipt.sourcesUsed, ['official-docs:apple'])
    assert.equal(receipt.hits[0]?.title, 'Keyboard shortcuts')
    assert.doesNotMatch(receipt.content, /Ficha sin lectura/)
    assert.match(receipt.content, /select the next tab/i)
  }
  assert.equal(reads.filter(url => url === final).length, 1)
})
