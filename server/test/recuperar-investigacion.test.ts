import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { App } from '../src/app.ts'
import { runWebResearch, webEngines, type ResearchSnapshot } from '../src/tools/web-research.ts'
import { parseResearchSnapshot, partialResearchContent, partialResearchUrls } from '../src/tools/research-snapshot.ts'

const namespace = ['papers.example', 'annual.example']
const one = 'https://papers.example/east'
const two = 'https://annual.example/west'

for (const rssDone of [false, true])
  test(
    'a retained paid index and pending Tavily use an independent free alternative, prior RSS completed=' + rssDone,
    async (t) => {
      const original = webEngines.cli
      webEngines.cli = false
      t.after(() => {
        webEngines.cli = original
      })
      const savedEnv = { BRAVE_API_KEY: process.env.BRAVE_API_KEY, TAVILY_API_KEY: process.env.TAVILY_API_KEY }
      process.env.BRAVE_API_KEY = 'synthetic-brave'
      process.env.TAVILY_API_KEY = 'synthetic-tavily'
      t.after(() => {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      })
      let phase = 1
      const calls: { host: string; phase: number }[] = []
      t.mock.method(globalThis, 'fetch', async (input: unknown) => {
        const u = new URL(String(input))
        calls.push({ host: u.hostname, phase })
        if (u.hostname === 'api.search.brave.com') {
          if (rssDone) await new Promise<void>((resolve) => setImmediate(resolve))
          return Response.json({
            web: { results: [{ url: one, title: 'Eastern laboratory', description: 'Index receipt EAST' }] },
          })
        }
        if (u.hostname === 'api.tavily.com') return new Promise<Response>(() => {})
        if (u.hostname === 'html.duckduckgo.com')
          return new Response(
            '<a class="result__a" href="' +
              two +
              '">Western laboratory</a><a class="result__snippet">Independent receipt WEST</a>',
          )
        if (u.hostname === 'news.google.com')
          return phase === 1
            ? rssDone
              ? new Response('<rss><channel></channel></rss>')
              : new Promise<Response>(() => {})
            : new Response(
                '<rss><channel><item><title>Western laboratory</title><link>' +
                  two +
                  '</link><description>Index receipt WEST</description></item></channel></rss>',
              )
        return new Response(null, { status: 503 })
      })
      const req = {
        query: 'sample pigments',
        domains: namespace,
        focus: 'general' as const,
        scale: 'deep' as const,
        extractTop: 0,
      }
      const stop = new AbortController()
      let saved: ResearchSnapshot | undefined
      const take = (s: ResearchSnapshot) => {
        assert.ok(parseResearchSnapshot(s))
        saved = structuredClone(s)
      }
      await assert.rejects(
        runWebResearch(req, {
          signal: stop.signal,
          recovery: {
            save(s) {
              take(s)
              if (s.stage === 'discovery' && s.hits.some((r) => r.hit.url === one)) stop.abort()
            },
          },
        }),
        { name: 'AbortError' },
      )
      assert.ok(saved?.hits.some((r) => r.hit.snippet === 'Index receipt EAST'))
      assert.ok(calls.some((r) => r.host === 'api.tavily.com'))
      assert.ok(!JSON.stringify(saved).includes('synthetic-brave'))
      assert.ok(!JSON.stringify(saved).includes(req.query))
      phase = 2
      const wrong = await runWebResearch({ ...req, recency: 'day' }, { recovery: { previous: saved, save: take } })
      assert.deepEqual(wrong.urls, [])
      assert.equal(calls.filter((c) => c.phase === 2).length, 0)
      const freeHost = rssDone ? 'html.duckduckgo.com' : 'news.google.com'
      if (rssDone) assert.ok(saved?.completed?.some((row) => row.source === 'google-news' && row.question === 0))
      const result = await runWebResearch(req, { recovery: { previous: saved, save: take } })
      assert.deepEqual(
        calls.filter((c) => c.phase === 2).map((c) => c.host),
        [freeHost],
      )
      assert.ok(result.urls.includes(one) && result.urls.includes(two))
      assert.match(result.content, /Index receipt EAST/)
      assert.match(result.content, /interrumpió/)
      assert.equal(result.limited, true)
      assert.equal(saved?.resumed, true)
      const partial = await runWebResearch(req, { recovery: { previous: saved, save: take } })
      assert.match(partial.content, /Ficha de brave/)
      assert.deepEqual(
        calls.filter((c) => c.phase === 2).map((c) => c.host),
        [freeHost],
      )
    },
  )

test('only bounded source metadata and observed URLs can be rendered or resumed', () => {
  const hit = { url: one, title: 'Reporte', snippet: 'A citation in the text https://unrelated.example/link', source: 'brave' }
  const good: ResearchSnapshot = {
    version: 1,
    requestKey: 'c'.repeat(64),
    stage: 'reading',
    resumed: true,
    questionCount: 2,
    hits: [{ hit, questions: [0] }],
    attempts: [{ url: one, status: 'started' }],
    readings: [{ url: one, requestedUrl: one, title: 'Reporte', excerpt: 'Pasaje verificado', question: 0 }],
  }
  assert.ok(parseResearchSnapshot(good))
  assert.deepEqual(partialResearchUrls(good), [one])
  assert.match(partialResearchContent(good), /Consulta 2 pendiente/)
  for (const url of [
    'http://localhost/test',
    'https://papers.example/auth?api_key=sensitive',
    'https://person:password@papers.example/page',
    'https://papers.example/page?AWSAccessKeyId=synthetic',
    'https://papers.example/page?GoogleAccessId=synthetic',
  ]) {
    assert.equal(parseResearchSnapshot({ ...good, hits: [{ hit: { ...hit, url }, questions: [0] }] }), undefined)
  }
  assert.equal(parseResearchSnapshot({ ...good, readings: [{ ...good.readings[0], requestedUrl: two }] }), undefined)
  for (const snippet of ['Authorization: Basic dGVzdA==', 'Set-Cookie: auth_session=synthetic']) {
    assert.equal(parseResearchSnapshot({ ...good, hits: [{ hit: { ...hit, snippet }, questions: [0] }] }), undefined)
  }
  assert.equal(parseResearchSnapshot({ ...good, redditStatus: ['empty'] }), undefined)
  assert.equal(parseResearchSnapshot({ ...good, completed: [{ source: 'free-form-key', question: 0 }] }), undefined)
  assert.equal(parseResearchSnapshot({ ...good, rawHtml: '<html>raw</html>' }), undefined)
  assert.equal(parseResearchSnapshot({ ...good, questionCount: '2' }), undefined)
})

test('exhausted time, recency, changed privacy, incognito and cancellation before requests', async (t) => {
  let fetches = 0
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++
    return new Response(null, { status: 503 })
  })
  const req = { query: 'sample pigments', scale: 'quick' as const, recency: 'day' as const, domains: namespace }
  const stop = new AbortController()
  let saved: ResearchSnapshot | undefined
  let incognito = false
  let local = false
  const app = {
    db: {
      get: (sql: string) =>
        sql.includes('FROM conversations')
          ? { agent_id: 'researcher', incognito: incognito ? 1 : 0 }
          : { provider: local ? 'local' : 'ordinary' },
    },
    providers: { list: () => [] },
  } as unknown as App
  const context = { app, agentId: 'researcher', conversationId: 'test-session' }
  await assert.rejects(
    runWebResearch(req, {
      ...context,
      signal: stop.signal,
      recovery: {
        save(s) {
          saved = s
          stop.abort()
        },
      },
    }),
    { name: 'AbortError' },
  )
  assert.ok(saved)
  assert.equal(fetches, 0)
  const hit = {
    title: 'Coastal news',
    url: one,
    snippet: 'Current pigment catalogue',
    source: 'openalex',
    published: new Date(Date.now() - 3000).toISOString(),
  }
  const exhausted: ResearchSnapshot = {
    ...saved,
    elapsedMs: 9000,
    stage: 'discovery',
    hits: [
      { hit, questions: [0] },
      { hit: { ...hit, url: two, published: new Date(Date.now() - 2 * 86_400_000).toISOString() }, questions: [0] },
    ],
  }
  const recovery = {
    previous: exhausted,
    save() {
      assert.fail('no new work should start')
    },
  }
  const retained = await runWebResearch(req, { ...context, recovery })
  assert.deepEqual(retained.urls, [one])
  assert.equal(retained.limited, true)
  assert.equal(fetches, 0)
  const refused = await runWebResearch(req, {
    ...context,
    recovery: { previous: { ...exhausted, elapsedMs: 0 }, save: () => false },
  })
  assert.deepEqual(refused.urls, [])
  assert.doesNotMatch(refused.content, /Coastal news/)
  const inherited = await runWebResearch(req, { ...context, incognito: true, recovery })
  assert.deepEqual(inherited.urls, [])
  assert.equal(fetches, 0)
  local = true
  assert.deepEqual((await runWebResearch(req, { ...context, recovery })).urls, [])
  incognito = true
  assert.deepEqual((await runWebResearch(req, { ...context, recovery })).urls, [])
  assert.equal(fetches, 0)
})

test('canceling an active public alternative stops subsequent alternatives and seals the single retry', async (t) => {
  const request = { query: 'pigment catalogue', scale: 'quick' as const, domains: namespace }
  const initial = new AbortController()
  let snapshot: ResearchSnapshot | undefined
  const capture = (state: ResearchSnapshot) => {
    snapshot = structuredClone(state)
  }
  await assert.rejects(
    runWebResearch(request, {
      signal: initial.signal,
      recovery: {
        save(state) {
          capture(state)
          initial.abort()
        },
      },
    }),
    { name: 'AbortError' },
  )
  assert.ok(snapshot)
  const oneCard = { title: 'Catalogue', url: one, snippet: 'Saved index evidence', source: 'brave' }
  snapshot.hits.push({ hit: oneCard, questions: [0] })
  const stop = new AbortController()
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    calls.push(new URL(String(input)).hostname)
    stop.abort()
    return new Response('<rss><channel></channel></rss>')
  })
  await assert.rejects(runWebResearch(request, { signal: stop.signal, recovery: { previous: snapshot, save: capture } }), {
    name: 'AbortError',
  })
  assert.equal(snapshot.resumed, true)
  assert.deepEqual(calls, ['news.google.com'])
  const receipt = await runWebResearch(request, { recovery: { previous: snapshot, save: () => assert.fail('retry is spent') } })
  assert.deepEqual(receipt.urls, [one])
  assert.equal(receipt.limited, true)
  assert.deepEqual(calls, ['news.google.com'])
})
