import { test } from 'node:test'
import assert from 'node:assert/strict'
import { arctic, runRedditResearch } from '../src/tools/reddit.ts'
import { duck, fuseAndRank, runWebResearch, webEngines } from '../src/tools/web-research.ts'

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

test('a scoped search can reach an older archived post and credits the text that it actually returned', async t => {
  quiet(t)
  const recent = Array.from({ length: 50 }, (_, i) => ({
    id: (2_000_000 + i).toString(36), subreddit: 'notebooks', title: 'Paper size', created_utc: twoDaysAgo,
  }))
  const queries: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = new URL(String(input))
    queries.push(url)
    if (!url.searchParams.has('query')) return Response.json({ data: recent })
    assert.equal(url.searchParams.get('subreddit'), 'notebooks')
    assert.equal(url.searchParams.get('query'), 'iphone')
    assert.ok(Number(url.searchParams.get('after')) > 0)
    return Response.json({ data: [
      { id: 'old111', subreddit: 'notebooks', title: 'Sync across two computers and iPhone', selftext: 'Sync takes a minute.', created_utc: twoDaysAgo },
      { id: 'old222', subreddit: 'notebooks', title: 'New iPhone case', selftext: 'Opinions on the grip?', created_utc: twoDaysAgo },
      { id: 'old333', subreddit: 'another', title: 'Sync on iPhone', created_utc: twoDaysAgo },
    ] })
  })
  const args = { query: 'r/notebooks sincronización iPhone experiencias', time: 'week' as const }
  const result = await runRedditResearch({ ...args, archiveKeywordSearch: true })
  assert.deepEqual(result.posts.map(p => [p.id, p.evidence]), [['old111', 'archive']])
  assert.match(result.markdown, /Archivo Arctic Shift · texto de la publicación/)
  assert.equal(queries.length, 2)
  queries.length = 0
  await runRedditResearch({ ...args, archiveKeywordSearch: false })
  assert.equal(queries.length, 1)
  assert.equal(queries[0]!.searchParams.has('query'), false)
})

test('rank fusion in both arrival orders preserves a Reddit excerpt, date and provenance as one record', () => {
  const base = { url: 'https://www.reddit.com/r/notebooks/comments/test11/', title: 'Sync notes' }
  const archive = { ...base, source: 'reddit', redditEvidence: 'archive' as const,
    meta: 'Archivo Arctic Shift · texto de la publicación', snippet: 'Archive excerpt.', published: '2025-01-04T12:00:00.000Z' }
  const index = { ...base, source: 'brave', snippet: 'A longer search engine snippet, written at another time.', published: '2025-02-07T12:00:00.000Z' }
  const other = { ...index, url: 'https://www.reddit.com/r/another/comments/test22/' }
  for (const lists of [[[index, other], [archive]], [[archive], [index, other]]]) {
    const hits = fuseAndRank(lists, { query: 'sync notes', redditCommunities: ['notebooks'], maxResults: 10 })
    assert.deepEqual(hits, [archive])
  }
  const only = fuseAndRank([[index]], { query: 'sync notes', maxResults: 10 })
  assert.equal(only[0]?.meta, 'Enlace indexado por brave')
})

test('archive backoff suppresses keyword lookup and distinguishes overload from an empty response', async t => {
  quiet(t)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    return new Response(JSON.stringify({ error: 'Timeout. Maybe slow down a bit' }), {status: 422})
  })
  const req = { query: 'r/notebooks tablet', time: 'all' as const, archiveKeywordSearch: true }
  for (let i = 0; i < 2; i++) {
    const result = await runRedditResearch(req)
    assert.equal(result.limited, true)
    assert.match(result.markdown, /limitando las peticiones/)
    assert.deepEqual(result.sourcesUsed, [])
  }
  assert.equal(requests, 1)
})

test('canonical Reddit thread links share the archive date while links to individual comments remain distinct', () => {
  const path = 'https://www.reddit.com/r/notebooks/comments/test11'
  const index = {url: path + '/sync_notes/', title: 'Sync notes', source: 'brave',
    published: new Date().toISOString(), snippet: 'An entry in a search index.'}
  const archive = {...index, url: path + '/', source: 'reddit', redditEvidence: 'archive' as const,
    published: new Date(Date.now() - 2 * 86_400_000).toISOString(), snippet: 'Archived post.'}
  const comment = {...index, url: path + '/sync_notes/reply1/'}
  for (const lists of [[[index], [archive]], [[archive], [index]]]) {
    assert.deepEqual(fuseAndRank(lists, { query: 'sync notes', maxResults: 10 }), [archive])
    assert.deepEqual(fuseAndRank(lists, { query: 'sync notes', maxResults: 10, recency: 'day' }), [])
  }
  const hits = fuseAndRank([[index, comment], [archive]], { query: 'sync notes', maxResults: 10 })
  assert.deepEqual(new Set(hits.map(h => h.url)), new Set([archive.url, comment.url]))
})

test('ordinary community search cannot restore a rejected archive hit through a second index', async t => {
  quiet(t)
  let archived = false
  let indexed = false
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = new URL(String(input))
    if (url.pathname.startsWith('/api/posts/')) {
      archived = true
      return Response.json({data: [{id: 'test11', subreddit: 'notebooks', title: 'The desk lamp',
        selftext: 'A new power cord.', created_utc: twoDaysAgo}]})
    }
    if (url.hostname === 'html.duckduckgo.com') {
      indexed = true
      return new Response('<a class="result__a" href="https://www.reddit.com/r/notebooks/comments/test11/note_sync/">Note sync</a><a class="result__snippet">An index excerpt about note sync.</a>')
    }
    if (url.hostname === 'news.google.com') return new Response('<rss><channel></channel></rss>')
    if (url.hostname === 'dev.to') return Response.json([])
    return Response.json({hits: []})
  })
  const result = await runWebResearch({query: 'r/notebooks note sync', lang: 'en', focus: 'community', extractTop: 0})
  assert.ok(archived && indexed)
  assert.deepEqual(result.urls, [])
  assert.notEqual(result.redditStatus, 'matched')
})

test('community search keeps a title when its follow-up is throttled and tells the model why the reading is partial', async t => {
  quiet(t)
  const rows = Array.from({length: 50}, (_, i) => ({
    id: (2_000_000 + i).toString(36), subreddit: 'notebooks',
    title: i === 0 ? 'Sync with iPhone' : 'Paper size', created_utc: twoDaysAgo,
  }))
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/posts/search') return url.searchParams.has('query')
      ? new Response('Timeout. Maybe slow down a bit', {status: 422})
      : Response.json({data: rows})
    if (url.hostname === 'html.duckduckgo.com') return new Response('No results')
    if (url.hostname === 'news.google.com') return new Response('<rss><channel></channel></rss>')
    if (url.hostname === 'dev.to') return Response.json([])
    return Response.json({hits: []})
  })
  const result = await runWebResearch({query: 'r/notebooks sincronización iPhone experiencias', lang: 'es', focus: 'community', extractTop: 0})
  assert.equal(result.redditStatus, 'matched')
  assert.equal(result.hits.length, 1)
  assert.match(result.content, /1 resultado\]/)
  assert.match(result.content, /ficha de la publicación/)
  assert.match(result.content, /Arctic Shift limitó la consulta/)
})

test('ordinary community lookup uses an exact language link to rank an older page and preserves the original scope', async t => {
  quiet(t)
  const stamp = Math.floor(Date.now() / 1000)
  const rows = Array.from({length:50}, (_, i) => ({id:(3_000_000+i).toString(36), subreddit:'games',
    title:'A community event', created_utc:stamp-200-i}))
  const older = {id:'games1', subreddit:'games', title:'My tabletop game collection', selftext:'We play once each week.', created_utc:stamp-300}
  let entry = {title:'Juego de mesa', ns:0, pageid:123, langlinks:[{lang:'en', '*':'Tabletop game'}]}
  const paths: URL[] = []
  t.mock.method(globalThis, 'fetch', (input: unknown) => {
    const url = new URL(String(input)); paths.push(url)
    if (url.hostname === 'es.wikipedia.org') {
      assert.equal(url.searchParams.get('titles'),'juegos de mesa')
      return Response.json({query:{redirects:[{from:'Juegos de mesa',to:'Juego de mesa'}], pages:{123:entry}}})
    }
    assert.equal(url.hostname,'arctic-shift.photon-reddit.com')
    assert.equal(url.searchParams.get('subreddit'),'games')
    if (url.searchParams.has('before')) {
      assert.equal(Number(url.searchParams.get('before')),stamp-249)
      assert.ok(Number(url.searchParams.get('after')) > stamp-8*86_400)
      return Response.json({data:[
        older,
        {...older, id:'wood42', title:'Finishing a tabletop with varnish', selftext:'I used two coats on my desk.'},
        {...older, id:'other1', subreddit:'elsewhere'},
        {...older, id:'early1', created_utc:stamp-10*86_400},
      ]})
    }
    return Response.json({data:url.searchParams.has('query') ? [] : rows})
  })
  const args = {query:'r/games juegos de mesa experiencias',time:'week' as const,archiveKeywordSearch:true}
  const result = await runRedditResearch(args)
  assert.deepEqual(result.posts.map(post=>post.id), ['games1'])
  assert.deepEqual(result.sourcesUsed, ['arctic-shift:r/games'])
  assert.deepEqual(paths.map(u => u.hostname), ['es.wikipedia.org','arctic-shift.photon-reddit.com','arctic-shift.photon-reddit.com'])
  for (const invalid of [{...entry, title:'Unrelated page'}, {...entry,pageprops:{disambiguation:''}}]) {
    entry=invalid
    assert.deepEqual((await runRedditResearch(args)).urls, [])
  }
  paths.length=0
  assert.deepEqual((await runRedditResearch({...args,archiveKeywordSearch:false})).urls, [])
  assert.equal(paths.length,1)
  assert.equal(paths[0]!.hostname,'arctic-shift.photon-reddit.com')
  paths.length=0
  assert.deepEqual((await runRedditResearch({...args,query:args.query+' -site:wikipedia.org'})).urls, [])
  assert.ok(paths.every(path=>path.hostname!=='es.wikipedia.org'))
})

test('deep searches cite the participant and date of a relevant nested reply in both search modes', async t => {
  quiet(t)
  const stamp = Math.floor(Date.now() / 1000)
  const root = '/r/woodworking/comments/bench1/oil/'
  const reply = 'I tested walnut oil on three birch boards. Two dried evenly and one kept a sticky patch.'
  const post = {id: 'bench1', subreddit: 'woodworking', title: 'Walnut oil on birch', selftext: 'Does this finish hold up?', created_utc: stamp - 3600, num_comments: 9}
  const comment = (id: string, body: string, score: number) => ({
    id, body, score, author: 'fixture_' + id, subreddit: 'woodworking', link_id: 't3_bench1',
    created_utc: stamp - 300, permalink: root + id + '/',
  })
  let includeReply = true
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const u = new URL(String(input))
    if (u.pathname.endsWith('/posts/search')) return Response.json({data: [post]})
    if (u.pathname.endsWith('/comments/tree')) {
      const nested = comment('tested1', 'The workshop was newly painted. '.repeat(36) + reply, 1)
      return Response.json({data: [
        {...comment('pop1', 'The workshop has a beautiful view.', 100), replies: includeReply ? [nested] : []},
        comment('ask1', 'Would walnut oil be appropriate for birch boards?', 50),
        comment('wish1', 'I would try walnut oil on birch if I had a spare board.', 40),
        comment('note1', 'I tested a saw blade. The group recommends walnut oil on birch.', 20),
      ]})
    }
    if (u.hostname === 'html.duckduckgo.com') return new Response('<html></html>')
    return Response.json({data: [], hits: [], query: {search: []}})
  })
  const query = 'r/woodworking walnut oil birch experiences'
  for (const focus of ['reddit', 'community'] as const) {
    for (const enabled of [true, false]) {
      includeReply = enabled
      const result = await runWebResearch({query, focus, scale: 'deep', extractTop: 0, lang: 'en', recency: 'any'})
      const url = 'https://www.reddit.com' + root + 'tested1/'
      const citation = result.hits.find(hit => hit.url === url)
      assert.equal(result.urls.includes(url), enabled)
      assert.equal(result.content.includes(reply), enabled)
      if (enabled) {
        assert.ok(citation)
        assert.equal(citation.snippet, reply)
        assert.equal(citation.published, new Date((stamp - 300) * 1000).toISOString())
        assert.match(citation.meta!, /comentario de u\/fixture_tested1/)
        assert.match(citation.meta!, /estado actual en Reddit sin verificar/)
      } else {
        assert.match(result.content, /no se identificó con seguridad un relato/)
      }
    }
  }
})

test('an archived comment supplies the date and passage across index order and title slugs', () => {
  const path = 'https://www.reddit.com/r/woodworking/comments/bench1/'
  const date = new Date(Date.now() - 48 * 3600_000).toISOString()
  const copied = {title: 'Result', url: path + '_/reply1/', snippet: 'Index entry', source: 'fixture', published: new Date().toISOString()}
  const archived = {...copied, url: path + 'walnut_oil/reply1/', snippet: 'I tested walnut oil.', published: date,
    source: 'reddit', redditEvidence: 'archive' as const, evidenceProvider: 'Arctic Shift'}
  for (const lists of [[[copied], [archived]], [[archived], [copied]]]) {
    assert.deepEqual(fuseAndRank(lists, {query: 'walnut oil', maxResults: 3}), [archived])
    assert.deepEqual(fuseAndRank(lists, {query: 'walnut oil', maxResults: 3, recency: 'day'}), [])
  }
})

test('a Spanish experience request distinguishes a personal report from advice, quoted claims and promotion', async t => {
  quiet(t)
  const path = '/r/taller/comments/libro1/adhesivo/'
  const report = 'Uso pasta de arroz para encuadernar mis cuadernos.'
  const samples = [
    'El uso de pasta de arroz es común en encuadernación.',
    '“Uso pasta de arroz para todos mis libros”, dijo otro participante.',
    'Uso pasta de arroz en mi taller. Código de descuento en mi tienda.',
  ]
  let body = report
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/posts/search')) return Response.json({data: [{
      id: 'libro1', title: 'Pasta de arroz', selftext: '¿Cómo se usa?', subreddit: 'taller', num_comments: 1, created_utc: twoDaysAgo,
    }]})
    if (url.pathname.endsWith('/comments/tree')) return Response.json({data: [{
      id: 'lector1', author: 'fixture', body, created_utc: twoDaysAgo, link_id: 't3_libro1', subreddit: 'taller', permalink: path + 'lector1/',
    }]})
    return Response.json({data: []})
  })
  const request = {query:'r/taller pasta de arroz experiencias', time:'all' as const, includeComments:true, archiveKeywordSearch:false}
  const positive = await runRedditResearch(request)
  assert.ok(positive.markdown.includes(report))
  assert.doesNotMatch(positive.markdown, /no se identificó con seguridad/)
  for (body of samples) {
    const other = await runRedditResearch(request)
    assert.match(other.markdown, /no se identificó con seguridad/)
  }
})
