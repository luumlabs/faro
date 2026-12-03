import { test } from 'node:test'
import assert from 'node:assert/strict'
import { arctic, runRedditResearch } from '../src/tools/reddit.ts'
import { duck, runWebResearch, webEngines } from '../src/tools/web-research.ts'

function quiet(t: import('node:test').TestContext) {
  const cli=webEngines.cli, archive={...arctic}, search={...duck}
  webEngines.cli=false
  Object.assign(arctic,{gapMs:0,restsUntil:0,turn:Promise.resolve()})
  Object.assign(duck,{gapMs:0,restsUntil:0,turn:Promise.resolve()})
  t.after(()=>{webEngines.cli=cli;Object.assign(arctic,archive);Object.assign(duck,search)})
}
const twoDaysAgo=Math.floor(Date.now()/1000)-172_800

test('an empty archive cannot conceal one failed discovery provider, a malformed index or rate-limit; retained evidence still wins',async t=>{
  quiet(t)
  let state='empty'
  let rows: {id:string;subreddit:string;title:string;created_utc:number}[]=[]
  t.mock.method(globalThis,'fetch',async(input:unknown)=>{
    const u=new URL(String(input))
    if (u.pathname==='/api/posts/search') return Response.json({data:rows})
    if (u.hostname==='html.duckduckgo.com') return new Response('No results',{status:state==='throttled'?202:200})
    if (u.hostname==='news.google.com') return state==='broken' ? new Response('Unavailable',{status:503})
      : new Response(state==='invalid' ? '<html>not a feed</html>' : '<rss><channel></channel></rss>')
    return Response.json({})
  })
  const query={query:'r/pottery transparent glazes',focus:'reddit' as const,scale:'standard' as const,lang:'en' as const}
  for (const mode of ['empty','broken','invalid','throttled']) {
    state=mode
    const result=await runWebResearch(query)
    assert.equal(result.redditStatus,mode==='empty'?'empty':'unavailable',mode)
    assert.deepEqual(result.urls,[])
    assert.deepEqual(result.sourcesUsed,[])
  }
  rows=[{id:'glaze1',subreddit:'pottery',title:'Transparent glazes for stoneware',created_utc:twoDaysAgo}]
  const kept=await runWebResearch(query)
  assert.equal(kept.redditStatus,'matched')
  assert.deepEqual(kept.sourcesUsed,['arctic-shift:r/pottery'])
  const direct=await runRedditResearch({query:'r/pottery lampworking',time:'all',discoverUrls:async()=>{throw new Error('transport')}})
  assert.equal(direct.limited,true)
})

test('explicit complementary languages can match an archived thread without another GET, a new community, a wider scope or an invented translation',async t=>{
  quiet(t)
  let archiveCalls=0
  const sent:string[]=[]
  t.mock.method(globalThis,'fetch',async(input:unknown)=>{
    const u=new URL(String(input))
    sent.push(u.href)
    if (u.pathname==='/api/posts/search') {
      archiveCalls++
      assert.equal(u.searchParams.get('subreddit'),'gardening')
      return Response.json({data:[
        {id:'garden1',subreddit:'gardening',title:'Rooting perennial cuttings indoors',created_utc:twoDaysAgo},
        {id:'garden2',subreddit:'gardening',title:'Moonlight on leaves',created_utc:twoDaysAgo},
        {id:'garden3',subreddit:'gardening',title:'Moonlight on leaves',created_utc:Math.floor(Date.now()/1000)+64000},
        {id:'cerami1',subreddit:'pottery',title:'Rooting perennial cuttings indoors',created_utc:twoDaysAgo},
      ]})
    }
    if(u.hostname==='news.google.com') return new Response('<rss><channel></channel></rss>')
    if(u.hostname==='html.duckduckgo.com') return new Response('No results')
    return Response.json({})
  })
  const base={query:'r/gardening cómo enraizar esquejes perennes',focus:'reddit' as const,lang:'es' as const,scale:'standard' as const}
  const original=await runWebResearch(base)
  assert.equal(original.redditStatus,'empty')
  const translated=await runWebResearch({...base,queries:['rooting perennial cuttings']})
  assert.equal(archiveCalls,2)
  assert.deepEqual(translated.urls,['https://www.reddit.com/r/gardening/comments/garden1/'])
  assert.deepEqual(translated.sourcesUsed,['arctic-shift:r/gardening'])
  assert.ok(sent.every(url=>!decodeURIComponent(url).includes('perennial')))
  for (const alias of ['r/pottery rooting perennial cuttings','rooting perennial cuttings site:elsewhere.example']) {
    assert.deepEqual((await runWebResearch({...base,queries:[alias]})).urls,[])
  }
  assert.deepEqual((await runWebResearch({...base,queries:['rooting perennial cuttings'],recency:'day'})).urls,[])
  assert.deepEqual((await runWebResearch({...base,queries:['rooting perennial cuttings'],excludeDomains:['reddit.com']})).urls,[])
})

test('a failed hydration cannot make a date-filtered unresolved index result look like a successful empty search',async t=>{
  quiet(t)
  t.mock.method(globalThis,'fetch',async(input:unknown)=>{
    const u=new URL(String(input))
    return u.pathname==='/api/posts/ids'?new Response('unavailable',{status:503}):Response.json({data:[]})
  })
  const result=await runRedditResearch({query:'r/pottery studio glazes',time:'week',discoverUrls:async()=>[
    {url:'https://www.reddit.com/r/pottery/comments/glaze1/',source:'fixture',title:'Studio glaze',snippet:'Workshop'}]})
  assert.deepEqual(result.urls,[])
  assert.equal(result.limited,true)
})
