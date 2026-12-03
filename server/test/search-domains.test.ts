import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchDomainScope } from '../src/tools/search-domains.ts'
import { OfficialDocs } from '../src/tools/official-docs.ts'
import { PublisherNews } from '../src/tools/publisher-news.ts'
import { runWebResearch, webEngines } from '../src/tools/web-research.ts'

test('site restrictions intersect at the narrower host, including www, and a child exclusion never removes its parent', () => {
  const a=searchDomainScope('trigram (site:docs.example.org OR site:support.example.net) -site:secret.docs.example.org',['example.org'],['retired.example.org'])
  assert.equal(a.topic,'trigram')
  assert.equal(searchDomainScope('trigram site:example.org OR site:example.net').topic,'trigram')
  assert.deepEqual(a.domains,['docs.example.org'])
  assert.deepEqual(a.excludeDomains,['retired.example.org','secret.docs.example.org'])
  assert.ok(a.accept('https://api.docs.example.org/read'))
  for (const u of ['https://notdocs.example.org','https://example.org','https://secret.docs.example.org','https://docs.example.org.other.example']) assert.ok(!a.accept(u))
  const b=searchDomainScope('site:example.org -site:old.www.example.org',['www.example.org'])
  assert.deepEqual(b.domains,['www.example.org'])
  assert.ok(!b.accept('https://example.org'))
  assert.ok(b.accept('https://www.example.org/read'))
  for (const q of ['x site:elsewhere.example','x site:example.org -site:example.org','x site:invalid','x site:127.0.0.1','x site:example.org/private']) {
    const s=searchDomainScope(q,['example.org'])
    assert.ok(s.empty)
    assert.ok(!s.accept('https://example.org'))
  }
})

test('contradictory positive scopes and Reddit exclusions return before a provider or catalog can make any request',async t => {
  const calls:string[]=[]
  t.mock.method(globalThis,'fetch',async (url:unknown)=>{calls.push(String(url));return new Response('',{status:503})})
  const opts={query:'checkpoint site:sqlite.org',domains:['example.org'],scale:'quick' as const}
  for(const focus of ['general','news','code','reference','reddit'] as const){
    const r=await runWebResearch({...opts,focus})
    assert.deepEqual(r.hits,[])
    assert.deepEqual(r.sourcesUsed,[])
    assert.equal(r.redditStatus,'excluded')
  }
  const excluded=await runWebResearch({query:'checkpoint -site:reddit.com',focus:'reddit'})
  assert.equal(excluded.redditStatus,'excluded')
  assert.equal(calls.length,0)
  const before=webEngines.only
  try {
    webEngines.only='duck'
    assert.deepEqual((await runWebResearch(opts)).urls,[])
    assert.equal(calls.length,0)
  } finally { webEngines.only=before }
})

test('both special catalogs honor inline exclusions and accept a positive site in place of a product name',async () => {
  const calls:string[]=[]
  const docs=new OfficialDocs(async (url) => {
    calls.push(url)
    const body='<a href="/docs/git-rebase">rebase</a>'
    return {res:new Response(null,{headers:{'content-type':'text/html'}}),body,bytes:Buffer.from(body),url}
  })
  const news=new PublisherNews(async url => {
    calls.push(url)
    return '<rss><channel><item><title>Accessibility</title><link>https://www.w3.org/guide</link><pubDate>2025-01-01T12:00:00Z</pubDate></item></channel></rss>'
  })
  const all=()=>true, signal=AbortSignal.timeout(1500)
  assert.deepEqual(await news.search('W3C Accessibility -site:w3.org',[],all,signal),[])
  assert.deepEqual(await news.search('W3C Accessibility site:elsewhere.example',[],all,signal),[])
  assert.deepEqual(await docs.search('Git rebase -site:git-scm.com',all,[],signal),[])
  assert.deepEqual(calls,[])
  assert.deepEqual((await news.search('Accessibility site:www.w3.org',[],all,signal)).map(h=>h.url),['https://www.w3.org/guide'])
  assert.deepEqual((await docs.search('rebase site:git-scm.com',all,[],signal)).map(h=>h.url),['https://git-scm.com/docs/git-rebase'])
  assert.equal(calls.length,2)
})
