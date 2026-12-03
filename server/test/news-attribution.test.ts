import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractPageMarkdown } from '../src/services/html-text.ts'
import { agenciesInQuery, articleAgency, newsAccessGate, newsAttribution } from '../src/tools/news-attribution.ts'
import { partialResearchContent, type ResearchSnapshot } from '../src/tools/research-snapshot.ts'

const dispatch = 'Fourteen new sets of bowls went on display at the open air market after the collection returned from the county museum. Two restorers recorded the maker of every bowl on a separate numbered card before carrying the pieces into the market hall.'
const first = {newsAgency:'Reuters' as const, url:'https://one.example/report', excerpt:dispatch}
const second = {...first, url:'https://two.example/culture'}

test('credit comes from a byline or the article dateline and belongs to the agency named there', () => {
  assert.equal(articleAgency('Reuters', 'A report'), 'Reuters')
  assert.equal(articleAgency(undefined, 'ALTON (Reuters) - Fourteen bowls went on display.'), 'Reuters')
  assert.equal(articleAgency(undefined, 'Their spokesperson told Reuters that a bus would soon arrive.'), undefined)
  assert.equal(articleAgency(undefined, 'Image: Reuters. Photograph supplied by the museum.'), undefined)
  assert.equal(articleAgency('Agence France-Presse', 'ALTON (Reuters) - A report'), undefined)
  assert.deepEqual(agenciesInQuery('Check Reuters and AP'), ['Reuters', 'Associated Press'])
})

test('shared credit and substantial unquoted prose establish recurrence; an identical quote alone does not', () => {
  assert.match(newsAttribution([first,second],[]).join(' '), /una sola fuente/)
  for (const [open, close] of [['“', '”'], ['‘', '’'], ['«', '»']]) {
    const quote = open + dispatch + close
    const local = { ...first, excerpt: quote + ' Our reporter measured the roof and the four loading bays on the northern side.' }
    const another = { ...second, excerpt: quote + ' The archivist walked our reporter through the rows of show tickets on Tuesday afternoon.' }
    assert.doesNotMatch(newsAttribution([local, another], []).join(' '), /una sola fuente/)
  }
  const third = { ...first, url: 'https://three.example/dispatch' }
  assert.equal(newsAttribution([first, second, third], []).filter(note => note.includes('una sola fuente')).length, 3)
  assert.doesNotMatch(newsAttribution([first,{...second,newsAgency:'AFP'}],[]).join(' '), /una sola fuente/)
  const indexed = {title:'Headline',url:'https://news.google.com/rss/articles/one',source:'google-news',snippet:'Fuente: Reuters'}
  assert.match(newsAttribution([], [indexed], ['Reuters']).join(' '), /atribución del índice/)
})

test('an actual gate, a short public article about subscriptions and a recovered pair keep distinct evidence', () => {
  assert.ok(newsAccessGate('Subscriber page','Subscribe to read this article. Sign in to see licensed content.'))
  assert.ok(newsAccessGate('Subscriber page', 'Subscribe to continue reading\n' + 'Review your subscription and manage billing here. '.repeat(40)))
  assert.equal(newsAccessGate('Market report', dispatch + '\nSubscribe to read this article.'), false)
  assert.equal(newsAccessGate('The fair','Visitors can buy a subscription to the local fair. Members receive a full timetable.'), false)
  const reads = [first,second]
  const snapshot: ResearchSnapshot = {version:1, requestKey:'a'.repeat(64), stage:'reading', resumed:true, questionCount:1,
    hits:reads.map(r => ({hit:{url:r.url,title:'Public dispatch',source:'bing-news',snippet:''}, questions:[0]})),
    attempts:reads.map(r => ({url:r.url,status:'started'})), requestedAgencies:['Reuters'],
    readings:reads.map(r => ({...r,requestedUrl:r.url,question:0,title:'Public dispatch'}))}
  assert.match(partialResearchContent(snapshot), /una sola fuente/)
})


test('short HTML reports preserve metadata and quoted bylines when a dispatch is too short for reader mode', () => {
  const note = (byline: string, opening: string) => extractPageMarkdown(
    '<html><head><title>Market report</title><meta name="author" content="' + byline + '"></head>' +
    '<body><article>' + opening + '<p>' + dispatch + '</p></article></body></html>', first.url, 'news')
  const report = note('Reuters', '')
  assert.equal(articleAgency(report.facts?.byline, report.text), 'Reuters')
  const quoted = note('Market Gazette', '<blockquote><p>By Reuters</p></blockquote>')
  assert.match(quoted.text, /^> By Reuters/m)
  assert.equal(articleAgency(undefined, quoted.text), undefined)
  const conflicting = note('Associated Press', '<p>ALTON (Reuters) - A new display opened.</p>')
  assert.equal(articleAgency(conflicting.facts?.byline, conflicting.text), undefined)
})
