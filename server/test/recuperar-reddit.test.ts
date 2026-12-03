import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { arctic, runRedditResearch } from '../src/tools/reddit.ts'
import { duck, runWebResearch, webEngines } from '../src/tools/web-research.ts'
import {
  parseResearchSnapshot,
  partialResearchContent,
  partialResearchUrls,
  ResearchJournal,
  type ResearchSnapshot,
} from '../src/tools/research-snapshot.ts'

const req = {
  query: 'r/pottery ceramic glaze experiences',
  focus: 'reddit' as const,
  scale: 'standard' as const,
  lang: 'en' as const,
  recency: 'day' as const,
  extractTop: 0,
}
const href = (id: string) => 'https://www.reddit.com/r/pottery/comments/' + id + '/'
const oldTitle = 'Ceramic glaze porcelain marker'
const secondTitle = 'Ceramic glaze stoneware marker'

function setup(t: TestContext) {
  const saved = { arctic: { ...arctic }, duck: { ...duck }, cli: webEngines.cli }
  Object.assign(arctic, { gapMs: 0, restsUntil: 0, turn: Promise.resolve() })
  Object.assign(duck, { gapMs: 0, restsUntil: 0, turn: Promise.resolve() })
  webEngines.cli = false
  t.after(() => {
    Object.assign(arctic, saved.arctic)
    Object.assign(duck, saved.duck)
    webEngines.cli = saved.cli
  })

  const now = Math.floor(Date.now() / 1000)
  const row = (id: string, title: string, age = 100, subreddit = 'pottery') => ({
    id,
    title,
    selftext: '',
    subreddit,
    created_utc: now - age,
  })
  const first = [
    row('fired1', oldTitle),
    row('fired2', secondTitle),
    row('other1', oldTitle, 50, 'unrelated'),
    row('future', oldTitle, -800),
    row('oldday', oldTitle, 100000),
    row('others', 'Pottery fair'),
  ]
  first.push(...Array.from({ length: 44 }, (_, i) => row('fill' + (100 + i), 'Notice board', 200 + i)))
  const removed = { ...row('fired1', oldTitle), removed_by_category: 'moderator' }
  const lab = {
    mode: 'pause-on-second',
    signal: new AbortController(),
    snapshots: [] as ResearchSnapshot[],
    requests: 0,
    stopAfterRemoval: false,
    save(s: ResearchSnapshot) {
      assert.ok(parseResearchSnapshot(s))
      this.snapshots.push(structuredClone(s))
      if (this.stopAfterRemoval && s.withdrawnReddit?.includes('fired1')) this.signal.abort()
    },
  }
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    lab.requests++
    const u = new URL(String(input))
    if (u.pathname === '/api/posts/search') {
      if (lab.mode === 'failure') return Response.json({}, { status: 503 })
      if (lab.mode === 'stale') return Response.json({ data: [first[0]] })
      if (lab.mode === 'two-subjects') return Response.json({ data: [first[0], row('looms1', 'Jacquard loom weaving patterns')] })
      if (u.searchParams.has('before')) {
        if (lab.mode === 'pause-on-second') {
          lab.signal.abort()
          return Response.json({}, { status: 503 })
        }
        return Response.json({ data: [removed, first[0]] })
      }
      if (u.searchParams.has('query')) return Response.json({ data: [] })
      return Response.json({ data: first })
    }
    if (u.pathname === '/api/posts/ids') return Response.json({ data: lab.mode === 'stale' ? [first[0]] : [] })
    if (u.hostname === 'html.duckduckgo.com') {
      const index = lab.mode === 'stale' ? 'fired1' : 'index1'
      return new Response(
        '<a class="result__a" href="' +
          href(index) +
          '">Ceramic glaze porcelain marker</a><a class="result__snippet">Index marker</a>',
      )
    }
    return new Response('<rss><channel></channel></rss>')
  })
  return lab
}

test('the first archive page survives a 503 after restart, with one durable write for both verified threads', async (t) => {
  const lab = setup(t)
  const save = lab.save.bind(lab)
  await assert.rejects(runWebResearch(req, { signal: lab.signal.signal, recovery: { save } }), { name: 'AbortError' })
  assert.equal(lab.snapshots.length, 2)
  const previous = lab.snapshots.at(-1)!
  assert.equal(previous.stage, 'discovery')
  assert.deepEqual(partialResearchUrls(previous), [href('fired1'), href('fired2')])
  assert.ok(previous.hits.every(({ hit }) => hit.redditEvidence === 'archive'))
  lab.mode = 'failure'
  const result = await runWebResearch(req, { recovery: { previous, save } })
  assert.deepEqual(new Set(result.urls), new Set([href('fired1'), href('fired2')]))
  assert.equal(result.limited, true)
  assert.equal(result.redditStatus, 'matched')
  assert.match(result.content, /incompleta/)
  assert.ok(result.content.includes(secondTitle))
  assert.deepEqual(result.sourcesUsed, ['Arctic Shift'])
})

for (const cut of ['before restart', 'during the one permitted recovery']) {
  test('archive removal ' + cut + ' purges the saved card and survives stale index and archive responses', async (t) => {
    const lab = setup(t)
    const save = lab.save.bind(lab)
    lab.stopAfterRemoval = true
    if (cut === 'before restart') lab.mode = 'removed-on-second'
    await assert.rejects(runWebResearch(req, { signal: lab.signal.signal, recovery: { save } }), { name: 'AbortError' })
    if (cut !== 'before restart') {
      const previous = lab.snapshots.at(-1)!
      assert.ok(partialResearchContent(previous).includes(oldTitle))
      lab.mode = 'removed-on-second'
      lab.signal = new AbortController()
      await assert.rejects(runWebResearch(req, { signal: lab.signal.signal, recovery: { previous, save } }), {
        name: 'AbortError',
      })
    }
    const removed = lab.snapshots.at(-1)!
    assert.deepEqual(removed.withdrawnReddit, ['fired1'])
    assert.deepEqual(partialResearchUrls(removed), [href('fired2')])
    assert.ok(!JSON.stringify(removed).includes(oldTitle))
    lab.stopAfterRemoval = false
    lab.mode = 'stale'
    const calls = lab.requests
    const result = await runWebResearch(req, { recovery: { previous: removed, save } })
    assert.deepEqual(result.urls, [href('fired2')])
    assert.equal(result.hits[0]?.title.includes(secondTitle), true)
    assert.ok(!result.content.includes(oldTitle))
    assert.ok(!result.content.includes('fired1'))
    assert.equal(result.limited, true)
    if (cut !== 'before restart') assert.equal(lab.requests, calls)
    else assert.ok(lab.requests > calls)
  })
}

test('a withdrawal preserves unrelated sources and rejects conflicting snapshot evidence, including comment links', () => {
  const journal = new ResearchJournal('f'.repeat(64), 1, () => {})
  const paper = { url: 'https://docs.example.org/paper', source: 'brave', title: 'Retained manual', snippet: 'Public reading' }
  journal.remember([paper], 0)
  const thread = { url: href('fired1'), source: 'reddit', title: oldTitle, snippet: '', redditEvidence: 'archive' as const }
  journal.archiveBatch([{ id: 'fired1', hit: thread, questions: [0] }])
  journal.archiveBatch([{ id: 'fired1', removed: true, questions: [] }])
  assert.deepEqual(partialResearchUrls(journal.state), [paper.url])
  for (const url of [thread.url, 'https://redd.it/fired1', thread.url + 'topic/comm01/']) {
    const invalid = structuredClone(journal.state)
    invalid.hits.push({ hit: { ...thread, url }, questions: [0] })
    assert.equal(parseResearchSnapshot(invalid), undefined)
  }
  journal.ranked([paper], () => [0], 'unavailable')
  journal.attempt(paper.url)
  journal.read(paper.url, { url: thread.url, title: oldTitle, excerpt: 'Redirected stale copy' }, 0)
  assert.ok(parseResearchSnapshot(journal.state))
  assert.deepEqual(journal.state.readings, [])
  assert.deepEqual(partialResearchUrls(journal.state), [paper.url])
})

test('archive checkpoints and the final ranking attach evidence only to the question its topic matched', async (t) => {
  const lab = setup(t)
  lab.mode = 'two-subjects'
  const queries = ['r/pottery Jacquard loom weaving']
  await runWebResearch({ ...req, queries }, { recovery: { save: lab.save.bind(lab) } })
  const expected = new Map([
    [href('fired1'), [0]],
    [href('looms1'), [1]],
  ])
  for (const stage of ['discovery', 'reading']) {
    const evidence = lab.snapshots.findLast((s) => s.stage === stage && s.hits.length)
    assert.ok(evidence)
    assert.deepEqual(new Map(evidence.hits.map(({ hit, questions }) => [hit.url, questions])), expected)
  }
})

for (const order of ['index first', 'removal first']) {
  test('a stale index earns a removal notice even when the shared withdrawal set was updated first: ' + order, async (t) => {
    setup(t)
    const before = Promise.withResolvers<void>()
    const archiveSeen = Promise.withResolvers<void>()
    const withdrawnIds = new Set<string>()
    t.mock.method(globalThis, 'fetch', async (input: unknown) => {
      const u = new URL(String(input))
      if (u.pathname !== '/api/posts/search') return Response.json({ data: [] })
      if (order === 'index first') {
        await before.promise
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      return Response.json({ data: [{ id: 'fired1', subreddit: 'pottery', removed_by_category: 'moderator' }] })
    })
    const result = await runRedditResearch({
      query: req.query,
      time: 'all',
      withdrawnIds,
      onArchivedPost(post) {
        if (post.removed) withdrawnIds.add(post.id)
        archiveSeen.resolve()
      },
      async discoverUrls() {
        if (order === 'removal first') await archiveSeen.promise
        before.resolve()
        return [{ url: href('fired1'), title: oldTitle, snippet: 'Ceramic glaze', source: 'brave' }]
      },
    })
    assert.deepEqual(result.urls, [])
    assert.match(result.markdown, /retirada/)
    assert.ok(!result.markdown.includes(oldTitle))
  })
}

test('community search reports the withdrawal when only an independent article remains', async (t) => {
  setup(t)
  const news = 'https://kiln.example.org/report'
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const u = new URL(String(input))
    if (u.pathname === '/api/posts/search')
      return Response.json({ data: [{ id: 'fired1', subreddit: 'pottery', removed_by_category: 'moderator' }] })
    if (u.pathname === '/api/posts/ids') return Response.json({ data: [] })
    if (u.hostname === 'html.duckduckgo.com')
      return new Response(
        '<a class="result__a" href="' +
          href('fired1') +
          '">' +
          oldTitle +
          '</a><a class="result__snippet">Archive index copy</a>',
      )
    if (u.hostname === 'hn.algolia.com')
      return Response.json({ hits: [{ title: 'Independent ceramic firing study', url: news, points: 30, num_comments: 4 }] })
    if (u.hostname === 'news.google.com') return new Response('<rss><channel></channel></rss>')
    return Response.json([])
  })
  const result = await runWebResearch({ ...req, focus: 'community', recency: 'any', scale: 'quick' })
  assert.ok(result.urls.includes(news))
  assert.ok(!result.urls.includes(href('fired1')))
  assert.ok(!result.content.includes(oldTitle))
  assert.match(result.content, /retirada/)
})

for (const focus of ['reddit', 'community'] as const) {
  test('each comment tree is durable, including withdrawals that leave siblings intact: ' + focus, async t => {
    const lab = setup(t)
    const otherwise = globalThis.fetch
    const now = Math.floor(Date.now() / 1000) - 60
    const parent = 'fired1'
    const sibling = 'sibling'
    const oldBody = 'I used ceramic glaze on a blue bowl and the finish stayed smooth.'
    const liveBody = 'I tested ceramic glaze on six cups and the finish stayed clear.'
    const comment = (id: string, body: string, score: number) => ({
      id, body, score, author:'qa-potter', link_id:'t3_' + parent,
      created_utc:now, subreddit:'pottery', permalink:'/r/pottery/comments/' + parent + '/bowls/' + id + '/',
    })
    const old = comment('stale42', oldBody, 20)
    const live = comment(sibling, liveBody, 10)
    const post = (id: string, score: number) => ({
      id, score, title:'Ceramic glaze experiences', subreddit:'pottery', created_utc:now - 300, num_comments:4,
    })
    const article = 'https://craft.example.org/manual'
    let mode: 'interrupted' | 'failure' | 'withdrawal' = 'interrupted'
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(url))
      if (u.hostname === 'hn.algolia.com') return Response.json({hits:[
        {objectID:'123', url:article, title:'Ceramic glaze manual', created_at:new Date(now * 1000).toISOString()},
      ]})
      if (u.pathname === '/api/posts/search') {
        if (mode === 'failure') return new Response('', {status:503})
        return Response.json({data:[post(parent, 20), post('fired2', 10)]})
      }
      if (u.pathname === '/api/comments/tree') {
        if (u.searchParams.get('link_id') !== parent) {
          lab.signal.abort()
          return new Response('', {status:503})
        }
        return Response.json({data: mode === 'withdrawal' ? [old, {...old, removed:true}] : [old, live]})
      }
      return otherwise(url, init)
    })
    const query = {...req, focus, scale:'deep' as const}
    const save = lab.save.bind(lab)
    await assert.rejects(runWebResearch(query, {signal:lab.signal.signal, recovery:{save}}), {name:'AbortError'})
    const first = lab.snapshots.at(-1)!
    const savedComment = first.hits.find(row => row.hit.url.endsWith(old.permalink))?.hit
    assert.equal(savedComment?.snippet, oldBody)
    assert.equal(savedComment?.published, new Date(now * 1000).toISOString())
    assert.match(savedComment?.meta ?? '', /qa-potter/)
    assert.ok(first.hits.some(row => row.hit.url.endsWith(live.permalink)))

    mode = 'failure'
    const recovered = await runWebResearch(query, {recovery:{previous:first, save}})
    assert.equal(recovered.limited, true)
    assert.ok(recovered.hits.some(hit => hit.url === savedComment?.url && hit.snippet === oldBody))

    mode = 'withdrawal'
    lab.signal = new AbortController()
    await assert.rejects(runWebResearch(query, {signal:lab.signal.signal, recovery:{previous:first, save}}), {name:'AbortError'})
    const afterRemoval = lab.snapshots.at(-1)!
    assert.deepEqual(afterRemoval.withdrawnReddit, ['fired1/stale42'])
    assert.ok(!JSON.stringify(afterRemoval).includes(oldBody))
    assert.ok(afterRemoval.hits.some(row => row.hit.url.endsWith(live.permalink)))
    const withdrawals: string[] = []
    const partial = await runWebResearch(query, {recovery:{previous:afterRemoval, save}, onRedditWithdrawal: id => withdrawals.push(id)})
    assert.deepEqual(withdrawals, ['fired1/stale42'])
    assert.ok(partial.urls.includes('https://www.reddit.com' + live.permalink))
    assert.ok(partial.urls.includes(href(parent)))
    assert.ok(!partial.content.includes(oldBody))
    if (focus === 'community') assert.ok(partial.urls.includes(article))
  })
}
