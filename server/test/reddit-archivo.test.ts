import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { arctic, fetchRedditCommentTree, runRedditResearch, type RedditPost } from '../src/tools/reddit.ts'

const now = Math.floor(Date.now() / 1000)
const base = 'https://www.reddit.com/r/ceramics/comments/abc123/'
const post = { id: 'abc123', subreddit: 'ceramics', title: 'Turquoise glaze', created_utc: now - 600 }
const index = { title: 'Catalog', snippet: 'Turquoise glaze', source: 'fixture', url: base + 'turquoise_glaze/', published: new Date(now * 1000).toISOString() }
const comment = (body: string, extra = {}) => ({ id: 'c29a', author: 'example', body, created_utc: now - 300, ...extra })

function archive(t: TestContext, answer: (url: URL) => Response | Promise<Response>) {
  const original = { ...arctic }
  Object.assign(arctic, { gapMs: 0, restsUntil: 0, turn: Promise.resolve() })
  t.after(() => { Object.assign(arctic, original) })
  t.mock.method(globalThis, 'fetch', (input: unknown) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'arctic-shift.photon-reddit.com')
    return answer(url)
  })
}

test('archive metadata and topic precede search filters for listings and hydrated posts', async t => {
  let hydrated = { ...post, title: 'Paper lamp', permalink: '/r/unrelated/comments/xyz987/wrong/' }
  const stale = { ...post, id: 'old123', created_utc: now - 2 * 86_400 }
  const other = { ...post, id: 'oth456', subreddit: 'gardening' }
  archive(t, url => Response.json({ data: url.pathname.endsWith('/ids') ? [hydrated, { ...post, id: 'bad456' }] : [stale, other] }))
  const records = new Map<string, boolean>()
  const args = { query: 'r/ceramics turquoise glaze', time: 'day' as const, discoverUrls: async () => [index],
    onArchivedPost: (p: RedditPost, topic: boolean) => records.set(p.id, topic) }
  assert.deepEqual((await runRedditResearch(args)).urls, [])
  assert.deepEqual(records, new Map([['old123', true], ['oth456', true], ['abc123', false]]))
  hydrated = { ...hydrated, title: 'Turquoise glaze' }
  const kept = await runRedditResearch(args)
  assert.deepEqual(kept.urls, [base])
  assert.deepEqual(kept.sourcesUsed, ['arctic-shift:hydrate'])
  assert.equal(kept.posts[0]?.permalink, '/r/ceramics/comments/abc123/')
})

test('private global search avoids forwarding topic words to the archive; the default retains community discovery', async t => {
  const requests: URL[] = []
  archive(t, url => { requests.push(url); return Response.json({ data: [] }) })
  const args = { query: 'Arcillaverde refractaria', time: 'all' as const }
  await runRedditResearch({ ...args, archiveKeywordSearch: false })
  assert.equal(requests.length, 0)
  await runRedditResearch(args)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.searchParams.get('subreddit_prefix'), 'arcillaverde')
})

test('a thread validates parent IDs, communities, permalinks and future dates for nested comments', async t => {
  const valid = comment('matched', {link_id: 't3_abc123', subreddit: 'Ceramics', replies: [comment('wrong child', {link_id: 't3_other1'}), comment('matched reply', { id: 'c38b' })]})
  const cases = [valid, comment('wrong thread', {link_id: 't3_other1'}), comment('wrong community', {subreddit: 'gardening'}),
    comment('future', {created_utc: now + 86_400}), comment('wrong link', {permalink: '/r/ceramics/comments/other1/_/c29a/'}),
    comment('wrong comment', {permalink: '/r/ceramics/comments/abc123/_/c18a/'})]
  archive(t, url => Response.json({ data: url.pathname.endsWith('/ids') ? [post] : cases }))
  const r = await runRedditResearch({action: 'thread', thread: base})
  assert.equal(r.limited, false)
  assert.deepEqual(r.comments.map(c => c.body), ['matched'])
  assert.deepEqual(r.comments[0]?.replies?.map(c => c.body), ['matched reply'])
  assert.deepEqual(r.urls, [base, base + '_/c29a/', base + '_/c38b/'])
  assert.deepEqual((await runRedditResearch({action: 'thread', thread: base.replace('ceramics','gardening')})).urls, [])
})

test('archived threads retain partial evidence and distinguish failed requests from successful empty reads', async t => {
  type State = 'ok' | 'error' | 'empty'
  let postState: State = 'ok'
  let commentsState: State = 'error'
  archive(t, url => {
    const isPost = url.pathname.endsWith('/ids')
    const state = isPost ? postState : commentsState
    if (state === 'error') return new Response('unavailable', {status: 503})
    return Response.json({data: state === 'empty' ? [] : isPost ? [post] : [comment('matched')]})
  })
  const opts = {action: 'thread' as const, thread: base}
  const partial = await runRedditResearch(opts)
  assert.equal(partial.limited, true)
  assert.match(partial.markdown, /No se pudo consultar el archivo de comentarios/)
  assert.equal(partial.posts.length, 1)
  commentsState = 'ok'
  postState = 'error'
  const commentsOnly = await runRedditResearch(opts)
  assert.equal(commentsOnly.limited, true)
  assert.equal(commentsOnly.comments.length, 1)
  assert.match(commentsOnly.markdown, /No se pudo consultar la ficha/)
  commentsState = 'error'
  const outage = await runRedditResearch(opts)
  assert.equal(outage.limited, true)
  assert.deepEqual(outage.sourcesUsed, [])
  commentsState = postState = 'empty'
  const empty = await runRedditResearch(opts)
  assert.equal(empty.limited, false)
  assert.deepEqual(empty.urls, [])
  assert.notEqual(empty.markdown, outage.markdown)
})

test('direct comments only credit returned evidence and identify partial failures', async t => {
  let failed = false
  archive(t, url => {
    if (url.searchParams.get('subreddit') === 'other') return failed ? new Response('unavailable', {status:503}) : Response.json({data: []})
    return Response.json({data: [comment('glaze', {link_id:'t3_abc123'}), comment('wrong', {link_id:'t3_abc123', permalink:'/r/ceramics/comments/other1/_/c29a/'})]})
  })
  const opts = {action: 'comments' as const, subreddit: 'ceramics,other', query: 'glaze', time: 'week' as const}
  for (failed of [false, true]) {
    const r = await runRedditResearch(opts)
    assert.deepEqual(r.sourcesUsed, ['arctic-shift:r/ceramics'])
    assert.deepEqual(r.comments.map(c => c.body), ['glaze'])
    assert.equal(r.limited, failed)
  }
})

test('a full listing of titles gets one scoped lookup for reported experiences and retains the titles on timeout', async t => {
  const recent = Array.from({length: 50}, (_, i) => ({ ...post, id: (4_500_000 + i).toString(36), score: 100 }))
  const targets: string[] = []
  let interrupt = false
  let controller = new AbortController()
  archive(t, url => {
    const term = url.searchParams.get('query')
    if (!term) return Response.json({data: recent})
    targets.push(term)
    if (interrupt) {
      controller.abort()
      return Promise.reject(new Error('deadline'))
    }
    return Response.json({data: [{...post, selftext:'We used turquoise glaze on a bowl.'}]})
  })
  const args = {query:'r/ceramics experiences turquoise glaze', archiveKeywordSearch:true, time:'week' as const, limit:1}
  const richest = await runRedditResearch({...args,signal:controller.signal})
  assert.deepEqual(richest.urls, [base])
  assert.match(richest.markdown, /texto de la publicación/)
  controller = new AbortController()
  interrupt = true
  const titles = await runRedditResearch({...args,signal:controller.signal})
  assert.equal(titles.posts.length, 1)
  assert.match(titles.markdown, /ficha de la publicación/)
  assert.equal(titles.limited, true)
  assert.deepEqual(targets, ['turquoise','turquoise'])
})

test('a thin archive duplicate arriving last cannot veto the more complete post for the engine or its caller', async t => {
  const thin = { ...post, title: 'Studio notes' }
  const full = { ...thin, selftext:'A workshop experiment with turquoise glaze.' }
  let reverse = false
  archive(t, () => Response.json({data: reverse ? [thin, full] : [full, thin]}))
  for (reverse of [false, true]) {
    let latest: string | undefined
    const r = await runRedditResearch({query:'r/ceramics turquoise glaze', time:'all',
      onArchivedPost: (p, relevant) => { latest = relevant ? p.selftext : undefined }})
    assert.equal(latest, full.selftext)
    assert.deepEqual(r.posts.map(p => p.selftext), [full.selftext])
  }
})

test('removed posts cannot regain an excerpt from the index or an older archive copy', async t => {
  const old = { ...post, selftext: 'An older description of the turquoise glaze.' }
  const live = { ...post, id: 'new456', author: '[deleted]', selftext: '' }
  let tombstone = { ...old, removed_by_category: 'moderator' }
  let removedFirst = false
  const paths: string[] = []
  archive(t, url => {
    paths.push(url.pathname)
    const isHydration = url.pathname.endsWith('/ids')
    return Response.json({data: isHydration === removedFirst ? [old, live] : [tombstone, live]})
  })
  for (removedFirst of [false, true]) {
    const result = await runRedditResearch({query:'r/ceramics turquoise glaze', time:'all', discoverUrls:async () => [index]})
    assert.deepEqual(result.posts.map(row => row.id), ['new456'])
    assert.match(result.markdown, /ficha de la publicación/)
    assert.doesNotMatch(result.markdown, /older description|abc123/)
  }
  removedFirst = false
  tombstone = { ...old, removed_by_category: '', selftext: '[removed]' }
  paths.length = 0
  const result = await runRedditResearch({action:'thread', thread:base})
  assert.deepEqual(result.posts, [])
  assert.deepEqual(result.urls, [])
  assert.match(result.markdown, /retirad|eliminad/)
  assert.deepEqual(paths, ['/api/posts/ids'])
})

test('a later reset announced by the archive applies to the next lookup', async t => {
  const start = Date.now()
  const resetAt = new Date(start + 140_000).toUTCString()
  let responseHeaders: Record<string, string> = {}
  let requests = 0
  archive(t, () => {
    requests++
    return new Response('limited', {status: 429, headers:responseHeaders})
  })
  const args = {query:'r/ceramics glaze', time:'all' as const}
  for (const [headers, earliest] of [
    [{'x-ratelimit-reset':'90'}, start + 90_000],
    [{'x-ratelimit-reset':'17', 'x-ratelimit-reset-at':String(start + 90_000)}, start + 90_000],
    [{'retry-after':'30','x-ratelimit-reset':'90','x-ratelimit-reset-at':resetAt}, Date.parse(resetAt)],
  ] as const) {
    arctic.restsUntil = 0
    responseHeaders = {...headers}
    const before = requests
    assert.ok((await runRedditResearch(args)).limited)
    assert.ok(arctic.restsUntil >= earliest)
    assert.ok((await runRedditResearch(args)).limited)
    assert.equal(requests, before + 1)
  }
})

test('an experience keeps the requested device and shows the matching passage when the introduction is long', async t => {
  const intro = 'The first part describes our general setup. '.repeat(19)
  archive(t, () => Response.json({data:[
    {...post, title:'Our daily notes workflow', selftext:intro+'I use an iPad for these notes after work.'},
    {...post, id:'xyz321', title:'Notes workflow on a desktop', selftext:'We use a desktop with a notes app and TripAdvisor.'},
  ]}))
  const result=await runRedditResearch({query:'r/ceramics iPad notes workflow experiences', time:'all'})
  assert.deepEqual(result.posts.map(p=>p.id), ['abc123'])
  assert.match(result.markdown, /I use an iPad for these notes/)
  assert.doesNotMatch(result.markdown, /TripAdvisor/)
})

test('a matching removed comment suppresses old copies anywhere in the sampled tree and preserves human replies', async t => {
  const old = comment('withdrawn words', {id:'gone42', link_id:'t3_abc123'})
  const child = comment('a valid nested reply', {id:'child42'})
  const other = comment('keep this thread', {id:'keep42'})
  const foreign = comment('malformed match', {id:'keep42', link_id:'t3_other2', removed:true})
  const wrongSub = comment('out of scope', {id:'keep42', subreddit:'pottery', removed:true})
  const parent = comment('another parent', {id:'upper42', replies:[old]})
  let rows: unknown[] = []
  archive(t, url => Response.json({data:url.pathname.endsWith('/ids') ? [post] : rows}))
  for (const flag of [{removed:true}, {removed_by_category:'moderator'}, {body:'[ Removed by Reddit ]'}]) {
    for (const reverse of [false, true]) {
      const tombstone = {...old, ...flag, created_utc:undefined, replies:[child]}
      rows = [...(reverse ? [tombstone, parent] : [parent, tombstone]), foreign, wrongSub, other]
      const result = await runRedditResearch({action:'thread', thread:base, time:'week'})
      const visible = JSON.stringify([result.comments, result.markdown])
      assert.doesNotMatch(visible, /withdrawn words|malformed match|out of scope/)
      assert.match(visible, /a valid nested reply/)
      assert.match(visible, /keep this thread/)
      const verified = result.comments.find(row => row.id === 'child42')
      assert.equal(verified?.linkId, 'abc123')
      assert.equal(verified?.subreddit, 'ceramics')
      assert.equal(verified?.permalink, '/r/ceramics/comments/abc123/_/child42/')
    }
  }
})

test('direct search excludes retired copies by comment and thread before applying score and date', async t => {
  const old = comment('withdrawn words', {id:'gone42', subreddit:'ceramics', link_id:'t3_abc123', score:20})
  const other = {...old, link_id:'t3_other2', body:'keep the other thread'}
  const valid = {...old, id:'keep42', body:'unaffected in same thread'}
  let rows: unknown[] = []
  archive(t, () => Response.json({data:rows}))
  for (const flag of [{removed:true}, {removed_by_category:'moderator'}, {body:'[deleted]'}]) {
    for (const reverse of [false, true]) {
      const tombstone = {...old, id:undefined, permalink:'/r/ceramics/comments/abc123/_/gone42/', score:0, created_utc:undefined, ...flag}
      rows = [...(reverse ? [tombstone, old] : [old, tombstone]), other, valid,
        {...valid, subreddit:'pottery', removed:true}]
      const result = await runRedditResearch({action:'comments', subreddit:'ceramics', query:'glaze', minScore:12, time:'day'})
      assert.deepEqual(result.comments.map(c => c.body).sort(), ['keep the other thread','unaffected in same thread'])
      assert.doesNotMatch(result.markdown, /withdrawn words/)
      assert.ok(!result.urls.some(url => url.includes('abc123/_/gone42')))
    }
  }
})

test('deep search keeps eight levels and long verified comments for selection, while ordinary thread reads stay bounded', async t => {
  const body = 'detail '.repeat(170) + 'I repaired my binding with rice starch.'
  const long = comment(body, {id:'long42', permalink:'/r/ceramics/comments/abc123/glaze/long42/'})
  const siblings = Array.from({length:5}, (_, i) => comment('popular', {id:'side' + i, score:10+i}))
  let branch: Record<string, unknown> = {...long, replies:[comment('below eight levels', {id:'beyond42'})]}
  for (let i = 6; i >= 0; i--) branch = comment('lead', {id:'lead' + i, replies:[...siblings, branch]})
  archive(t, () => Response.json({data:[branch, comment('x'.repeat(11000), {id:'cap42'})]}))
  const ordinary = await fetchRedditCommentTree('abc123',30,undefined,'ceramics')
  const deep = await fetchRedditCommentTree('abc123',30,undefined,'ceramics',undefined,undefined,true)
  const rendered = JSON.stringify(deep)
  assert.doesNotMatch(JSON.stringify(ordinary), /repaired my binding/)
  assert.match(rendered, /repaired my binding/)
  assert.doesNotMatch(rendered, /below eight levels/)
  let deepLeaf = deep.find(node => node.id === 'lead0')
  for (let i = 0; i < 7; i++) deepLeaf = deepLeaf?.replies?.find(node => !node.id.startsWith('side'))
  assert.equal(deepLeaf?.depth, 7)
  assert.equal(deepLeaf?.linkId, 'abc123')
  assert.equal(deepLeaf?.permalink, '/r/ceramics/comments/abc123/glaze/long42/')
  assert.equal(ordinary.find(c => c.id === 'cap42')?.body.length,700)
  assert.equal(deep.find(c => c.id === 'cap42')?.body.length,10000)
})

test('opening a comment citation reads that response with its own date and source', async t => {
  const url = base + 'glaze/reply1/'
  const row = comment('I tested this glaze with a second firing.', {id: 'reply1', link_id: 't3_abc123',
    subreddit: 'ceramics', permalink: new URL(url).pathname, created_utc: now - 120})
  const parent = {...post, created_utc: now - 3 * 86_400}
  let rows = [row]
  const calls: string[] = []
  archive(t, u => {
    calls.push(u.pathname)
    if (u.pathname === '/api/posts/ids') return Response.json({data: [parent]})
    assert.equal(u.pathname, '/api/comments/ids')
    assert.equal(u.searchParams.get('ids'), 'reply1')
    return Response.json({data: rows})
  })
  const read = () => runRedditResearch({action: 'thread', thread: url, time: 'day'})
  const available = await read()
  assert.deepEqual(available.urls, [url])
  assert.deepEqual(available.comments.map(c => c.body), [row.body])
  assert.match(available.markdown, /estado actual en Reddit sin verificar/)
  assert.deepEqual(calls, ['/api/posts/ids', '/api/comments/ids'])
  rows = [{...row, link_id: 't3_other1'} as typeof row]
  const foreign = await read()
  assert.equal(foreign.comments.length, 0)
  assert.match(foreign.markdown, /no devolvió el comentario solicitado/)
  rows = [row, {...row, removed: true} as typeof row]
  const gone = await read()
  assert.deepEqual(gone.urls, [])
  assert.match(gone.markdown, /retirado/)
  assert.doesNotMatch(gone.markdown, /second firing/)
})

test('the comment ID and its fullname resolve to the same observed permalink', async t => {
  const id = 'comment000042'
  const url = base + '_/' + id + '/'
  const row = comment('I tested this finish twice.', {id: 't1_' + id, link_id:'t3_abc123', subreddit:'ceramics', permalink:new URL(url).pathname})
  archive(t, u => Response.json({data: u.pathname === '/api/posts/ids' ? [post] : [row]}))
  const result = await runRedditResearch({action:'thread', thread:url})
  assert.deepEqual(result.urls, [url])
  assert.deepEqual(result.comments.map(c => c.id), [id])
})
