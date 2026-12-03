import { test } from 'node:test'
import assert from 'node:assert/strict'
import { explicitNewsDay, mentionedNewsDays, relatedNewsEdition, searchEcbDecisions } from '../src/tools/news-editions.ts'
import { fuseAndRank, type SearchHit } from '../src/tools/web-research.ts'

const day = '2024-09-12'
const en = '/press/pr/date/2024/html/ecb.decision-edition.en.html'
const es = en.replace('.en.', '.es.')
const archive = (translation: string) => '<dl><dt isoDate="2024-08-15">15 August</dt><dd><div class="title"><a href="/wrong">Monetary policy decisions</a></div></dd>' +
  '<dt isoDate="' + day + '">12 September</dt><dd><div class="title"><a href="' + en + '">Monetary policy decisions</a></div>' +
  '<a lang="es" href="' + translation + '">Español</a></dd></dl>'
const prompt = 'BCE tipos de interés el 12 de septiembre de 2024'
const signal = () => AbortSignal.timeout(1500)

test('date hints have to name one valid calendar day and preserve distinct event and publication dates', () => {
  for (const date of ['12 de septiembre de 2024', 'September 12th, 2024', '12 September 2024', day]) assert.equal(explicitNewsDay(date), day)
  for (const date of ['2025-02-29', '31 de abril de 2026', '03/04/2025', 'September 2024']) assert.equal(explicitNewsDay(date), undefined)
  assert.equal(explicitNewsDay('December 3, 2024 and 2024-12-03'), '2024-12-03')
  assert.equal(explicitNewsDay('December 3rd, 2024 and December 4th, 2024'), undefined)
  assert.deepEqual([...mentionedNewsDays('Published September 13, 2024 about the vote on September 12, 2024')], ['2024-09-13', day])
})

test('the named newsroom receives only its fixed annual index and identifies the dated decision and language variant', async () => {
  const requests: string[] = []
  const read = async (url: string) => { requests.push(url); return archive(es) }
  const run = (query: string, domains: string[] = [], accept = (_url: string) => true) => searchEcbDecisions(query, 'es', domains, accept, signal(), read)
  assert.deepEqual(await run('BCE exposición de arte 12 de septiembre de 2024'), [])
  assert.deepEqual(await run('Other central bank interest rates 12 September 2024'), [])
  assert.deepEqual(await run(prompt, ['other.example']), [])
  assert.deepEqual(await run(prompt + ' -site:ecb.europa.eu'), [])
  assert.deepEqual(await run(prompt, [], () => false), [])
  assert.equal(requests.length, 0)
  assert.deepEqual((await run(prompt)).map(hit => [hit.url, hit.published]), [['https://www.ecb.europa.eu' + es, day]])
  assert.deepEqual(requests, ['https://www.ecb.europa.eu/press/govcdec/mopo/2024/html/index_include.en.html'])
  for (const bad of ['https://publisher.example/something.es.html', es.replace('edition', 'other')]) {
    const hits = await searchEcbDecisions(prompt, 'es', [], () => true, signal(), async () => archive(bad))
    assert.equal(hits[0].url, 'https://www.ecb.europa.eu' + en)
  }
})

test('a matching edition precedes a frequently repeated later article and both remain discoverable', () => {
  const legacy: SearchHit = { title: 'El BCE anuncia nuevos tipos de interés', source: 'google-news', snippet: '', url: 'https://wire.example/old', published: day }
  const current = { ...legacy, source: 'bing-news', url: 'https://wire.example/new', published: '2025-02-28T15:00:00Z' }
  const ranked = fuseAndRank([[current], [{...current, source: 'another-index'}], [legacy]], {query: prompt, maxResults: 4, preferNewsPublisher: true})
  assert.deepEqual(ranked.map(hit => hit.url), [legacy.url, current.url])
})

test('a report connecting the event to the requested day outranks an unrelated item published on that date', () => {
  const later = {title: 'Orchard growers reopen the fruit market on September 12, 2024', source: 'bing-news', url: 'https://media.example/orchard', snippet: '', published: '2024-09-14'}
  const onDay = {title: 'Join the autumn pottery workshop', source: 'bing-news', url: 'https://media.example/pottery', snippet: '', published: day}
  const ranked = fuseAndRank([[onDay, later]], {query: 'Orchard fruit market opening 2024-09-12', maxResults: 2, preferNewsPublisher: true})
  assert.equal(ranked[0].url, later.url)
})

test('a terminal snapshot keeps the verified edition and never upgrades a legacy passage to evidence for that day', async () => {
  const { parseResearchSnapshot, partialResearchContent, partialResearchUrls, snapshotForNewsEditions } = await import('../src/tools/research-snapshot.ts')
  const primary: SearchHit = {title: 'Decision', url: 'https://publisher.example/edition', source: 'publisher-archive', published: day, snippet: ''}
  const later = { ...primary, url: 'https://wire.example/other', source: 'bing-news', published: '2024-11-20' }
  const snapshot = { version: 1 as const, stage: 'reading' as const, resumed: true, requestKey: 'a'.repeat(64), questionCount: 1,
    hits: [primary, later].map(hit => ({hit, questions: [0]})), attempts: [{url: primary.url, status: 'started' as const}, {url: later.url, status: 'missed' as const, detail: 'lectura sin pasaje · edición del archivo sin confirmar'}],
    readings: [{url: primary.url, requestedUrl: primary.url, title: primary.title, excerpt: 'The receipt gives its effective date.', question: 0}] }
  assert.ok(parseResearchSnapshot(snapshot))
  const legacy = snapshotForNewsEditions(snapshot, day)
  assert.deepEqual(legacy.readings, [])
  assert.match(partialResearchContent(legacy), /fecha solicitada sin confirmar/)
  const current = { ...snapshot, newsDay: day, readings: [{ ...snapshot.readings[0], verifiedForDay: day }] }
  assert.ok(parseResearchSnapshot(current))
  assert.match(partialResearchContent(current), /receipt gives its effective date/)
  assert.deepEqual(partialResearchUrls(current), [primary.url])
})

test('a later edition can refer back to the requested day without spending a read on a different year', () => {
  const news = (title: string, published = '2026-09-12') => relatedNewsEdition({
    title, source: 'bing-news', url: 'https://daily.example/news', snippet: '', published,
  }, day)
  assert.equal(news('Interest rate decision on September 12th, 2026'), false)
  assert.equal(news('Decisión de tipos del 12 de septiembre de 2026'), false)
  assert.equal(news('Un año después de la decisión del banco'), true)
  assert.equal(news('The consequences of the decision of September 12'), true)
  assert.equal(news('Tipos del 12 de septiembre de 2026 respecto al 12 de septiembre de 2024'), true)
  assert.equal(news('Rate change explained', '2024-09-13'), true)
})
