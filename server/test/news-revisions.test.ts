import assert from 'node:assert/strict'
import { test } from 'node:test'
import { revisionComparison, searchPayrollNotices, verifiedRevisionDay, newsCardsForMonths } from '../src/tools/news-revisions.ts'

const query = 'BLS March 2022 payroll benchmark revision August 2022 preliminary estimate versus February 2023 final revision'
const phases = revisionComparison(query)!
const url = 'https://www.bls.gov/ces/notices/2022/first.htm'
const hit = {title: 'Preliminary benchmark revision', url, source: 'publisher-archive', published: '2022-08-11', snippet: ''}
const report = 'The preliminary benchmark for March 2022 indicates an adjustment of −23,000 jobs.'
const other = 'The preliminary revision for May 2021 reduced employment by 23,000. Read the earlier report for March 2022.'
const final = { ...hit, source: 'bing-news', url: 'https://wire.example/final', published: '2023-02-10' }

test('comparison scopes each release while preserving the period being measured, with leap years and ambiguous dates', () => {
  assert.deepEqual(phases.references, ['2022-03'])
  assert.deepEqual(phases.editions.map(e => e.month), ['2022-08', '2023-02'])
  for (const e of phases.editions) assert.match(e.search, /March 2022/)
  assert.match(phases.editions[1].search, /after:2023-01-31 before:2023-03-01$/)
  const es = revisionComparison('empleo de marzo de 2023 en agosto de 2023 preliminar frente a febrero de 2024 final')
  assert.deepEqual(es?.editions.map(e => e.month), ['2023-08', '2024-02'])
  assert.equal(revisionComparison('August 2022 preliminary September 2022 versus February 2023 final'), undefined)
  assert.equal(revisionComparison(query + ' before:2021-02-01'), undefined)
})

test('a future publication notice, foreign site and the wrong series cannot supply either edition', async () => {
  const li = (path: string, title: string, date: string) => '<li><a href="' + path + '">' + title + '</a> (' + date + ')</li>'
  const html = '<ul>' + li(url, hit.title, '08/11/2022') + li(url+'x', 'Preliminary Benchmark Revision Release Date Announced', '08/03/2022') +
    li('https://other.example/ces/notices/2022/final.htm', 'Final benchmark revision', '02/10/2023') +
    li('/ces/notices/2023/final.htm', 'CES Benchmark Announcement — Revisions to total nonfarm employment', '02/10/2023') + '</ul>'
  const calls: string[] = []
  const run = (q: string, domains: string[] = []) => searchPayrollNotices(q, phases, domains, () => true, AbortSignal.timeout(1000), async u => {calls.push(u);return html})
  assert.deepEqual(await run('BLS wildlife census benchmark revisions'), [])
  assert.deepEqual(await run(query, ['other.example']), [])
  assert.deepEqual(await run(query + ' -site:bls.gov'), [])
  assert.deepEqual(calls, [])
  assert.deepEqual((await run(query)).map(x => x.published), [hit.published, final.published])
  assert.deepEqual(calls, ['https://www.bls.gov/ces/notices/'])
})

test('a phase needs a reported change connected to the measured period and the publisher’s edition', () => {
  const verify = (h: typeof hit, stamp: string, text: string) => verifiedRevisionDay(phases, query, h, stamp, text)
  assert.equal(verify(hit, hit.published, report), hit.published)
  assert.equal(verify(hit, hit.published, other), undefined)
  assert.equal(verify(final, hit.published, report), undefined)
  assert.equal(verify(final, final.published, report + ' Final figures will be issued next month.'), undefined)
  assert.equal(verify(final, final.published, 'The final revision for March 2022 reduced employment by 24,000 jobs.'), final.published)
  assert.equal(verify(hit, hit.published, 'Results for the March 2022 preliminary release are not yet available.'), undefined)
})

test('exclude unrelated editions after both verified releases, identify uncertainty while one is missing', () => {
  const unrelated = {...hit, url:'https://other.example/later', published: '2026-04-12'}
  const july = {url:hit.url, verifiedForDay:hit.published}
  const months = phases.editions.map(e => e.month)
  assert.deepEqual(newsCardsForMonths([hit, final, unrelated], [july, {url: final.url, verifiedForDay:final.published}], months), [hit,final])
  assert.match(newsCardsForMonths([unrelated], [july], months)[0].meta!, /sin confirmar/)
})

test('an interrupted comparison reports each edition and preserves the verified figure late in its passage', async () => {
  const {partialResearchContent} = await import('../src/tools/research-snapshot.ts')
  const text = partialResearchContent({version:1, requestKey:'a'.repeat(64), questionCount:1, newsMonths:phases.editions.map(e => e.month),
    stage:'reading', resumed:true, hits:[hit,final].map(h => ({hit:h,questions:[0]})), attempts:[{url:hit.url,status:'started'}],
    readings:[{requestedUrl:hit.url,url:hit.url,title:hit.title,excerpt:'Background. '.repeat(140) + report,question:0,verifiedForDay:hit.published}]})
  assert.ok(text.includes(report))
  assert.match(text, /Estimación preliminar · 2022-08 · pasaje recuperado/)
  assert.match(text, /Revisión definitiva · 2023-02 · sólo ficha/)
})
