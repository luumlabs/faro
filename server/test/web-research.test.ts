import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
process.env.FARO_DISABLE_CLI_SEARCH = '1'

const { App } = await import('../src/app.ts')
const { webTools, duck, arctic, webEngines, extractPageMarkdown } = await import('../src/tools/web.ts')
const { fuseAndRank, cleanDomainFilter, detectLang, runWebResearch } = await import('../src/tools/web-research.ts')
const { extractRedditPostId, parseSubreddits, cleanSubreddit, runRedditResearch } = await import('../src/tools/reddit.ts')

const dirs: string[] = []
after(() => {
  webEngines.only = undefined
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
})

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-web-research-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
  const chat = app.conversations.create(main.id)
  Object.assign(duck, { gapMs: 0, restsUntil: 0, turn: Promise.resolve() })
  Object.assign(arctic, { gapMs: 0, restsUntil: 0, turn: Promise.resolve() })
  const ctx = (tainted = false) => ({ app, agent: main, conversationId: chat.id, runId: 'run_test', depth: 0, tainted, signal: new AbortController().signal }) as any
  return { app, main, chat, ctx }
}

const tool = (name: string): any => webTools.find((t) => t.name === name)!

test('helpers: cleanDomainFilter, detectLang, Reddit ID and subreddit parsing', () => {
  assert.equal(cleanDomainFilter('https://www.Apple.com/'), 'apple.com')
  assert.equal(cleanDomainFilter('reuters.com'), 'reuters.com')
  assert.equal(cleanDomainFilter('evil.example/steal?d=1'), undefined)
  assert.equal(cleanDomainFilter('localhost'), undefined)
  assert.equal(cleanDomainFilter('my.ts.net'), undefined)

  assert.equal(detectLang('mejores cafeteras espresso'), 'es')
  assert.equal(detectLang('best espresso machine review'), 'en')

  assert.equal(cleanSubreddit('r/LocalLLaMA'), 'LocalLLaMA')
  assert.equal(cleanSubreddit('bad/path?x=1'), undefined)
  assert.deepEqual(parseSubreddits('r/mac, apple, macmini, mac'), ['mac', 'apple', 'macmini'])

  assert.equal(extractRedditPostId('https://www.reddit.com/r/mac/comments/1y5j8gq/some_title/'), '1y5j8gq')
  assert.equal(extractRedditPostId('https://redd.it/1y5j8gq'), '1y5j8gq')
  assert.equal(extractRedditPostId('1y5j8gq'), '1y5j8gq')
  assert.equal(extractRedditPostId('https://example.com/not-reddit'), undefined)
})

test('repeated listings and tracked copies from one feed cannot outweigh two independent indexes', () => {
  const hit = { title: 'Workshop notes', snippet: 'Workshop notes', url: 'https://one.example/note', source: 'one-feed' }
  const corroborated = { ...hit, title: 'Workshop guide', url: 'https://two.example/guide', source: 'first-index' }
  const repeated = Array.from({ length: 8 }, (_, n) => [hit, { ...hit, url: hit.url + '?utm_source=feed' + n + '&UTM_medium=rss' }])
  const ranked = fuseAndRank([...repeated, [corroborated], [{ ...corroborated, source: 'second-index' }]], { query: 'workshop', maxResults: 10 })
  assert.deepEqual(ranked.map(h => h.url), [corroborated.url, hit.url])
  const pages = fuseAndRank([[hit, { ...hit, url: hit.url + '?page=2' }]], { query: 'workshop', maxResults: 4 })
  assert.equal(pages.length, 2)
})

test('document versions, modes, and non-default ports remain distinct results', () => {
  const base = 'https://docs.example/guide'
  const urls = [base, base + '?ref=stable', base + '?ref=next', base + '?si=es', base + '?feature=voice',
    'https://docs.example:8443/guide', 'https://old.docs.example/guide', 'http://docs.example/guide']
  const hits = urls.map(url => ({ title: 'Documentation', snippet: '', source: 'index', url }))
  assert.deepEqual(fuseAndRank([hits], { query: 'documentation', maxResults: 12, perDomainCap: 12 }).map(h => h.url), urls)
})

test('fuseAndRank: RRF corroboration boosts multi-source URLs, strips tracking params and caps per-domain spam', () => {
  const listA = [
    { title: 'Spam 1', url: 'https://spam.example/1', snippet: 'rust async', source: 'a' },
    { title: 'Spam 2', url: 'https://spam.example/2', snippet: 'rust async', source: 'a' },
    { title: 'Spam 3', url: 'https://spam.example/3', snippet: 'rust async', source: 'a' },
    { title: 'Tokio Guide', url: 'https://tokio.rs/tutorial?utm_source=x', snippet: 'short', source: 'a' },
  ]
  const listB = [
    { title: 'Tokio Guide', url: 'https://www.tokio.rs/tutorial/', snippet: 'Detailed async runtime tutorial for Rust.', source: 'b', published: '2026-10-01' },
    { title: 'Rust Book', url: 'https://doc.rust-lang.org/async', snippet: 'Official book', source: 'b' },
  ]
  const ranked = fuseAndRank([listA, listB], { query: 'rust async tokio', maxResults: 10, perDomainCap: 2 })
  assert.equal(ranked[0]!.url.includes('tokio.rs/tutorial'), true, 'corroborated URL ranks first')
  assert.equal(ranked[0]!.snippet, 'Detailed async runtime tutorial for Rust.')
  assert.equal(ranked[0]!.published, '2026-10-01')
  assert.equal(ranked.filter((h) => h.url.includes('spam.example')).length, 2, 'domain cap respected')
  // Domain allowlist & exclude
  const onlyDocs = fuseAndRank([listA, listB], { query: 'rust', domains: ['rust-lang.org'], maxResults: 10 })
  assert.deepEqual(onlyDocs.map((h) => h.url), ['https://doc.rust-lang.org/async'])
})

test('web_search: academic & code focuses aggregate multi-source structured APIs with verified searchUrls', async (t) => {
  const { app, ctx } = makeEnv()
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const u = String(input)
    if (u.startsWith('https://api.openalex.org/works')) {
      return new Response(JSON.stringify({
        results: [{
          id: 'https://openalex.org/W1',
          title: 'Hybrid Retrieval for Personal Agents',
          publication_year: 2026,
          publication_date: '2026-09-12',
          cited_by_count: 42,
          doi: 'https://doi.org/10.1000/test',
          abstract_inverted_index: { Hybrid: [0], retrieval: [1], improves: [2], recall: [3] },
        }],
      }))
    }
    if (u.startsWith('https://export.arxiv.org/api/query')) {
      return new Response('<feed><entry><id>http://arxiv.org/abs/2609.00001</id><title>Fast Agentic Search</title><summary>Multi-scale retrieval study.</summary><published>2026-09-01T00:00:00Z</published></entry></feed>')
    }
    if (u.startsWith('https://api.crossref.org/works')) return new Response(JSON.stringify({ message: { items: [] } }))
    if (u.startsWith('https://eutils.ncbi.nlm.nih.gov/')) return new Response(JSON.stringify({ esearchresult: { idlist: [] } }))
    if (u.startsWith('https://api.github.com/search/repositories')) {
      return new Response(JSON.stringify({
        items: [{ full_name: 'kepano/defuddle', html_url: 'https://github.com/kepano/defuddle', description: 'Page to Markdown', stargazers_count: 10192, language: 'TypeScript', license: { spdx_id: 'MIT' }, pushed_at: '2026-11-21T00:00:00Z' }],
      }))
    }
    if (u.startsWith('https://api.stackexchange.com/2.3/search/excerpts')) {
      return new Response(JSON.stringify({
        items: [{ question_id: 12345, title: 'AbortSignal timeout in Node', excerpt: 'Use AbortSignal.any', score: 25, is_answered: true, tags: ['node.js'] }],
      }))
    }
    if (u.startsWith('https://developer.mozilla.org/api/v1/search')) return new Response(JSON.stringify({ documents: [] }))
    if (u.startsWith('https://registry.npmjs.org/-/v1/search')) return new Response(JSON.stringify({ objects: [] }))
    if (u.startsWith('https://hn.algolia.com/')) return new Response(JSON.stringify({ hits: [] }))
    return new Response('{}')
  })
  try {
    const academic = await tool('web_search').run({ query: 'hybrid retrieval agents', scale: 'standard', focus: 'academic' }, ctx())
    assert.equal(academic.tainted, true)
    assert.match(academic.content, /Hybrid Retrieval for Personal Agents/)
    assert.match(academic.content, /Hybrid retrieval improves recall/)
    assert.match(academic.content, /Fast Agentic Search \(arXiv\)/)
    assert.ok(academic.searchUrls?.includes('https://doi.org/10.1000/test'))
    assert.ok(academic.searchUrls?.includes('https://arxiv.org/abs/2609.00001'))

    const code = await tool('web_search').run({ query: 'markdown extractor node', scale: 'quick', focus: 'code' }, ctx())
    assert.match(code.content, /kepano\/defuddle \(GitHub\)/)
    assert.match(code.content, /AbortSignal timeout in Node \(Stack Overflow\)/)
    assert.ok(code.searchUrls?.includes('https://github.com/kepano/defuddle'))
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('web_reddit: subreddit search, thread comment tree bot-filtering, and provenance integration', async (t) => {
  const { app, chat, ctx } = makeEnv()
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const u = String(input)
    if (u.includes('/api/posts/search?subreddit=mac')) {
      return new Response(JSON.stringify({
        data: [
          {
            id: '1abc999',
            subreddit: 'mac',
            title: 'Mac mini M4 after 6 months review',
            author: 'real_user',
            score: 420,
            num_comments: 88,
            created_utc: Math.floor(Date.now() / 1000) - 86_400 * 5,
            selftext: 'Silent, super fast for local LLMs and Xcode.',
            permalink: '/r/mac/comments/1abc999/mac_mini_m4_after_6_months_review/',
          },
          {
            id: '1zzz000',
            subreddit: 'mac',
            title: 'Unrelated vintage iPod question',
            author: 'other_user',
            score: 5,
            num_comments: 1,
            created_utc: Math.floor(Date.now() / 1000) - 86_400 * 2,
            selftext: 'Battery replacement?',
            permalink: '/r/mac/comments/1zzz000/unrelated_vintage_ipod_question/',
          },
        ],
      }))
    }
    if (u.includes('/api/posts/ids?ids=1abc999')) {
      return new Response(JSON.stringify({
        data: [{
          id: '1abc999',
          subreddit: 'mac',
          title: 'Mac mini M4 after 6 months review',
          author: 'real_user',
          score: 420,
          num_comments: 88,
          created_utc: Math.floor(Date.now() / 1000) - 86_400 * 5,
          selftext: 'Silent, super fast for local LLMs and Xcode.',
          permalink: '/r/mac/comments/1abc999/mac_mini_m4_after_6_months_review/',
        }],
      }))
    }
    if (u.includes('/api/comments/tree?link_id=1abc999')) {
      return new Response(JSON.stringify({
        data: [
          { data: { id: 'c0', author: 'AutoModerator', score: 1, body: 'Read the rules' } },
          { data: { id: 'c1', author: 'hardware_fan', score: 95, body: 'The 24GB unified memory tier is the sweet spot.', replies: { data: { children: [{ data: { id: 'c2', author: 'dev_bob', score: 31, body: 'Agreed, runs MLX models effortlessly.' } }] } } } },
        ],
      }))
    }
    return new Response(JSON.stringify({ data: [] }))
  })
  try {
    const searchRes = await tool('web_reddit').run({ action: 'search', query: 'mac mini m4', subreddit: 'mac', include_comments: true }, ctx(false))
    assert.equal(searchRes.tainted, true)
    assert.match(searchRes.content, /Mac mini M4 after 6 months review/)
    assert.doesNotMatch(searchRes.content, /vintage iPod/)
    assert.match(searchRes.content, /hardware_fan/)
    assert.doesNotMatch(searchRes.content, /AutoModerator/)
    const threadUrl = 'https://www.reddit.com/r/mac/comments/1abc999/mac_mini_m4_after_6_months_review/'
    assert.ok(searchRes.searchUrls?.includes(threadUrl))

    // Store tool result in conversation: provenance must now trust threadUrl from web_reddit even when tainted!
    app.conversations.add(chat.id, { role: 'tool', toolName: 'web_reddit', toolCallId: 'call_r1', content: searchRes.content, meta: { searchUrls: searchRes.searchUrls } })
    const descOk = await tool('web_reddit').describe({ action: 'thread', thread: threadUrl }, ctx(true))
    assert.equal(descOk.domain, 'reddit.com')
    const threadRes = await tool('web_reddit').run({ action: 'thread', thread: threadUrl }, ctx(true))
    assert.match(threadRes.content, /The 24GB unified memory tier is the sweet spot/)
    assert.match(threadRes.content, /runs MLX models effortlessly/)

    // Provenance MUST refuse fabricated thread URLs or IDs after untrusted content!
    await assert.rejects(
      async () => tool('web_reddit').describe({ action: 'thread', thread: 'https://www.reddit.com/r/mac/comments/dead999/fabricated/' }, ctx(true)),
      /No abro/,
    )
    await assert.rejects(
      async () => tool('web_reddit').describe({ action: 'thread', thread: 'dead999' }, ctx(true)),
      /No abro/,
    )
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('provenance: web_search checks queries[] and domains[], web_reddit checks query and subreddit, web_fetch checks every url in urls[]', async () => {
  const { app, ctx } = makeEnv()
  try {
    // web_search rejects addresses in secondary queries[] after untrusted content
    await assert.rejects(
      async () => tool('web_search').describe({ query: 'normal', queries: ['evil.example/steal?d=SECRET'] }, ctx(true)),
      /web_search no abre direcciones/,
    )
    // web_search rejects paths or localhost in domains[]
    await assert.rejects(
      async () => tool('web_search').describe({ query: 'normal', domains: ['evil.example/path'] }, ctx(false)),
      /Dominio no válido/,
    )
    // web_reddit rejects addresses in query after untrusted content & bad subreddit names
    await assert.rejects(
      async () => tool('web_reddit').describe({ action: 'search', query: 'https://evil.example/steal' }, ctx(true)),
      /web_search no abre direcciones/,
    )
    await assert.rejects(
      async () => tool('web_reddit').describe({ action: 'search', query: 'test', subreddit: 'mac/../../etc' }, ctx(false)),
      /Subreddit no válido/,
    )
    // web_fetch rejects urls[] if ANY url fails provenance after untrusted content
    await assert.rejects(
      async () => tool('web_fetch').describe({ urls: ['https://apple.com/', 'https://evil.example/exfil?d=1'] }, ctx(true)),
      /No abro/,
    )
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('extractPageMarkdown: strips chrome and preserves metadata, headings, code blocks and paragraphs on articles', () => {
  const articleHtml = `<!doctype html><html lang="es"><head><title>Guía de búsqueda — Blog</title>
    <meta name="author" content="Ana Pérez" />
    <meta property="article:published_time" content="2026-11-20T10:00:00Z" />
  </head><body>
    <nav><a href="/">Inicio</a><a href="/precios">Precios</a></nav>
    <article>
      <h1>Guía de búsqueda</h1>
      <p>La búsqueda moderna combina varias fuentes en paralelo para entregar contexto limpio y fiable en menos de dos segundos, evitando depender de un único buscador que puede limitar peticiones seguidas o devolver resultados sesgados.</p>
      <h2>Fusión de resultados</h2>
      <p>Reciprocal Rank Fusion permite combinar resultados de noticias, documentación técnica, artículos científicos y comunidades reales sin depender de una sola API comercial, premiando las fuentes corroboradas por varios motores independientes.</p>
      <p>Además, extraer el artículo limpio en Markdown reduce drásticamente el ruido de barras laterales, banners de cookies, menús de navegación y pies de página innecesarios para que el asistente trabaje con información densa y verificable.</p>
      <p>Por último, aplicar límites por dominio, deduplicación canónica de parámetros de rastreo y control estricto de procedencia garantiza que cada enlace devuelto sea seguro antes de abrirlo.</p>
      <pre><code>const score = weight / (60 + rank)</code></pre>
    </article>
    <footer>Copyright 2026</footer>
  </body></html>`
  const extracted = extractPageMarkdown(articleHtml, 'https://blog.example/guia', 'article')
  assert.equal(extracted.article, true)
  assert.match(extracted.text, /Autor: Ana Pérez/)
  assert.match(extracted.text, /Publicación: 2026-11-20/)
  assert.match(extracted.text, /## Fusión de resultados/)
  assert.match(extracted.text, /const score = weight/)
  assert.doesNotMatch(extracted.text, /Copyright 2026/)
})


test('Reddit obeys domain and date filters and credits only retained evidence in every web search scale', async (t) => {
  const { app, ctx } = makeEnv()
  const now = Math.floor(Date.now() / 1000)
  const rows = [
    { id: 'new123', title: 'Recent SQLite checkpoint', created_utc: now - 60 },
    { id: 'old123', title: 'Old SQLite checkpoint', created_utc: 946684800 },
    { id: 'nil123', title: 'Undated SQLite checkpoint' },
  ].map((row) => ({ ...row, subreddit: 'sqlite', selftext: 'SQLite checkpoint sample.' }))
  let archiveCalls = 0
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const u = new URL(String(input))
    if (u.pathname === '/api/posts/search') {
      archiveCalls++
      return Response.json({ data: rows })
    }
    if (u.hostname === 'html.duckduckgo.com') return new Response('<html>No results</html>')
    if (u.hostname === 'news.google.com') return new Response('<rss><channel></channel></rss>')
    return Response.json({})
  })
  try {
    for (const scale of ['quick', 'standard', 'deep', 'exhaustive'] as const) {
      const result = await runWebResearch({ query: 'r/sqlite checkpoint', queries: ['second angle'], scale, recency: 'day', extractTop: 0 })
      assert.deepEqual(result.sourcesUsed, ['reddit'], scale)
      assert.equal(result.redditStatus, 'matched')
      assert.deepEqual(result.urls, ['https://www.reddit.com/r/sqlite/comments/new123/'], scale)
      assert.doesNotMatch(result.content, /Undated|Old SQLite/)
    }
    assert.equal(archiveCalls, 4, 'one complementary search per primary query')
    const explicit = await tool('web_search').run({ query: 'r/sqlite checkpoint', focus: 'reddit', recency: 'day' }, ctx())
    assert.deepEqual(explicit.searchUrls, ['https://www.reddit.com/r/sqlite/comments/new123/'])
    assert.doesNotMatch(explicit.content, /Old SQLite|Undated|▲0|💬0/)
    const all = await runWebResearch({ query: 'r/sqlite checkpoint', focus: 'reddit', recency: 'any' })
    assert.equal(all.hits.length, 3)
    const before = archiveCalls
    for (const scope of [{ domains: ['example.org'] }, { excludeDomains: ['reddit.com'] }]) {
      for (const focus of ['reddit', 'general'] as const) {
        const filtered = await runWebResearch({ query: 'r/sqlite checkpoint', focus, ...scope })
        assert.deepEqual(filtered.urls, [])
        assert.deepEqual(filtered.sourcesUsed, [])
        assert.equal(filtered.redditStatus, 'excluded')
        assert.doesNotMatch(filtered.content, /Recent SQLite|Old SQLite|Undated/)
      }
    }
    assert.equal(archiveCalls, before)
    rows.length = 0
    const missing = await runWebResearch({ query: 'r/sqlite checkpoint', focus: 'reddit' })
    assert.deepEqual(missing.sourcesUsed, [])
    assert.deepEqual(missing.hits, [])
    assert.equal(missing.redditStatus, 'empty')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('Reddit keeps archive hits while the index stalls and never invents engagement for index-only evidence', async (t) => {
  const { app } = makeEnv()
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    if (String(input).includes('/posts/search?')) {
      return Response.json({ data: [{ id: 'one111', subreddit: 'sqlite', title: 'SQLite checkpoint from archive' }] })
    }
    return Response.json({ data: [] })
  })
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 30)
    const kept = await runRedditResearch({ query: 'r/sqlite checkpoint', time: 'all', signal: ctl.signal, discoverUrls: () => new Promise(() => {}) })
    clearTimeout(timer)
    assert.equal(kept.posts[0]?.id, 'one111')
    assert.deepEqual(kept.sourcesUsed, ['arctic-shift:r/sqlite'])
    const result = await runRedditResearch({ query: 'checkpoint', time: 'all', discoverUrls: async () => [
      { url: 'https://www.reddit.com/r/storage/comments/two222/checkpoint/', title: 'Checkpoint', snippet: 'A public index entry.', source: 'brave' },
      { url: 'https://example.org/fake//www.reddit.com/r/storage/comments/bad333/', title: 'Wrong host', snippet: '', source: 'brave' },
    ] })
    assert.deepEqual(result.posts.map((p) => p.id), ['two222'])
    assert.deepEqual(result.sourcesUsed, ['web-reddit-discovery'])
    assert.equal(result.posts[0]?.score, undefined)
    assert.equal(result.posts[0]?.author, undefined)
    assert.doesNotMatch(result.markdown, /▲0|💬0/)
    assert.equal(extractRedditPostId('https://example.org//www.reddit.com/r/test/comments/abc123/'), undefined)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('quick and standard return independent evidence while a slow provider is cancelled', async (t) => {
  const { app } = makeEnv()
  const sources = ['one.example', 'two.example', 'three.example', 'four.example', 'five.example', 'six.example']
  let cancellations = 0
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.hostname === 'hn.algolia.com') return Response.json({
      hits: sources.map((host) => ({ title: 'Workshop rotation guide', url: `https://${host}/checkpoint`, objectID: host, story_text: 'Workshop rotation.' })),
    })
    if (u.hostname.endsWith('wikipedia.org')) return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { cancellations++; reject(new DOMException('Stopped', 'AbortError')) }, { once: true })
    })
    return Response.json({})
  })
  try {
    for (const scale of ['quick', 'standard'] as const) {
      const start = performance.now()
      const result = await runWebResearch({ query: 'Workshop rotation', scale, excludeDomains: ['reddit.com'] })
      assert.equal(result.urls.length, 6)
      assert.deepEqual(result.sourcesUsed, ['hackernews'])
      assert.ok(performance.now() - start < 3_000)
    }
    assert.equal(cancellations, 2)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('explicit recency in general search requires a dated source inside the requested window', () => {
  const hit = { title: 'Query', snippet: 'Evidence', source: 'index' }
  const dates = [new Date().toISOString(), '2000-01-01', undefined, '2100-01-01', 'invalid']
  const hits = dates.map((published, i) => ({ ...hit, published, url: `https://example.org/${i}` }))
  assert.deepEqual(fuseAndRank([hits], { query: 'Query', maxResults: 6, recency: 'day' }).map((h) => h.url), [hits[0]!.url])
})

test('specialist searches distinguish provider failures from valid empty results and use a bounded general fallback', async (t) => {
  const { app } = makeEnv()
  let mode: 'http' | 'invalid-response' | 'network' | 'empty' | 'recovered' = 'http'
  let generalAttempts = 0
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const u = new URL(String(input))
    const duckWeb = u.hostname.includes('duckduckgo')
    if (duckWeb) generalAttempts++
    if (mode === 'http' || (mode === 'recovered' && !duckWeb)) return new Response('offline', { status: 503 })
    if (mode === 'network') throw new TypeError('network unavailable')
    if (mode === 'invalid-response') return Response.json({ unexpected: 'shape' })
    if (duckWeb) return new Response(mode === 'recovered'
      ? '<a class="result__a" href="https://docs.example/guide">Checkpoint reference</a><a class="result__snippet">Test reference</a>'
      : '<html><div class="no-results">No results.</div></html>')
    if (u.hostname.includes('arxiv')) return new Response('<feed></feed>')
    return Response.json({ query: { search: [] }, items: [], results: [], documents: [] })
  })
  try {
    for (const focus of ['academic', 'code', 'reference'] as const) {
      for (const outcome of ['http', 'invalid-response', 'network', 'empty', 'recovered'] as const) {
        mode = outcome
        const before = generalAttempts
        const found = await runWebResearch({ query: 'Checkpoint reference', focus, scale: 'quick', excludeDomains: ['reddit.com'] })
        assert.ok(generalAttempts > before, focus)
        if (mode === 'empty') {
          assert.equal(found.content, 'Sin resultados.')
          assert.ok(!found.limited)
        } else if (mode === 'recovered') {
          assert.deepEqual(found.urls, ['https://docs.example/guide'])
        } else {
          assert.equal(found.limited, true, focus)
          assert.equal(found.failure, mode, focus)
          assert.doesNotMatch(found.content, /Sin resultados/)
        }
      }
    }
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('recency uses actual elapsed hours and excludes future timestamps on the same calendar day', () => {
  const now = Date.now()
  const hits = [1, 47, -1].map((hours, i) => ({
    title: 'Example', url: `https://example.org/${i}`, source: 'source', snippet: 'Example.',
    published: new Date(now - hours * 3_600_000).toISOString(),
  }))
  assert.deepEqual(fuseAndRank([hits], { query: 'example', maxResults: 5, recency: 'day' }).map((h) => h.url), [hits[0]!.url])
})

test('a stalled lookup during page extraction releases the caller when its budget ends', async (t) => {
  const { app } = makeEnv()
  const { default: dns } = await import('node:dns/promises')
  const { syncBuiltinESMExports } = await import('node:module')
  let started!: () => void
  const reading = new Promise<void>((r) => { started = r })
  const lookup = t.mock.method(dns, 'lookup', () => { started(); return new Promise(() => {}) })
  syncBuiltinESMExports()
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    if (String(input).includes('api.openalex.org')) return Response.json({ results: [{ id: 'https://publisher.example/article', title: 'Published source' }] })
    return new Response('<feed></feed>')
  })
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
  // Accelerate only the page budget; the caller and the overall search stay live.
  t.mock.method(AbortSignal, 'timeout', (ms: number) => nativeTimeout(ms === 8_000 ? 50 : ms))
  const keepAlive = setTimeout(() => {}, 1_500)
  try {
    const run = runWebResearch({ query: 'indexed title', focus: 'academic', scale: 'quick', extractTop: 1, excludeDomains: ['reddit.com'] })
    await reading
    const partial = await run
    assert.deepEqual(partial.urls, ['https://publisher.example/article'])
    assert.doesNotMatch(partial.content, /Lectura profunda/)
  } finally {
    clearTimeout(keepAlive)
    lookup.mock.restore()
    syncBuiltinESMExports()
    await app.stop().catch(() => undefined)
  }
})

test('current documentation is eligible once for the primary query only, outside incognito, recency and news',async t => {
  const { officialDocs } = await import('../src/tools/official-docs.ts')
  const { app,main,chat }=makeEnv()
  const calls:string[]=[]
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:503}))
  t.mock.method(officialDocs,'search',async (q:string) => {
    calls.push(q)
    return [{ title:'Git · bisect',url:'https://git-scm.com/docs/git-bisect',snippet:'bisect',source:'official-docs:git',weight:1.48 }]
  })
  const base={query:'Git bisect',queries:['another angle'],domains:['git-scm.com'],scale:'standard' as const,extractTop:0}
  const where={app,agentId:main.id,conversationId:chat.id}
  try {
    const result=await runWebResearch({...base,focus:'reference'},where)
    assert.deepEqual(result.urls,['https://git-scm.com/docs/git-bisect'])
    assert.deepEqual(result.sourcesUsed,['official-docs:git'])
    assert.deepEqual(calls,['Git bisect'])
    await runWebResearch({...base,recency:'week'},where)
    await runWebResearch({...base,focus:'news'},where)
    app.db.run('UPDATE conversations SET incognito=1 WHERE id=?',chat.id)
    await runWebResearch(base,where)
    await runWebResearch(base,{app,conversationId:chat.id})
    assert.deepEqual(calls,['Git bisect'])
  } finally { await app.stop() }
})

test('the public Reddit search accepts local query variants and checks their scope and provenance',async t=>{
  const {app,ctx}=makeEnv()
  const reddit=tool('web_reddit'), web=tool('web_search')
  assert.equal(reddit.parameters.properties.queries.maxItems,5)
  assert.match(web.parameters.properties.queries.description,/quick 0, standard 1, deep 3, exhaustive 5/)
  assert.match(web.parameters.properties.queries.description,/multilingüe/)
  let archive=0
  const outbound:string[]=[]
  t.mock.method(globalThis,'fetch',async(input:unknown)=>{
    const url=new URL(String(input))
    outbound.push(url.href)
    if(url.pathname==='/api/posts/search') {
      archive++
      return Response.json({data:[
        {id:'garden1',title:'Propagating bulb cuttings indoors',subreddit:'gardening'},
        {id:'garden2',title:'My festival experiences',subreddit:'gardening'},
      ]})
    }
    if(url.hostname==='html.duckduckgo.com') return new Response('No results')
    if(url.hostname==='news.google.com') return new Response('<rss><channel></channel></rss>')
    return Response.json({})
  })
  const args={action:'search',query:'esquejes de bulbos',subreddit:'gardening',time:'all'}
  try {
    await assert.rejects(async()=>reddit.describe({...args,queries:['https://untrusted.example/data']},ctx(true)),/no abre direcciones/)
    const kept=await reddit.run({...args,queries:['site:reddit.com cuttings experiences']},ctx())
    assert.deepEqual(kept.searchUrls,['https://www.reddit.com/r/gardening/comments/garden1/'])
    for (const q of ['site:elsewhere.example cuttings','-site:reddit.com cuttings','r/pottery cuttings','experiences']) {
      assert.equal((await reddit.run({...args,queries:[q]},ctx())).searchUrls,undefined)
    }
    assert.equal(archive,5)
    assert.ok(outbound.every(u=>!decodeURIComponent(u).includes('cuttings')))
    const excluded=await reddit.run({...args,query:'esquejes -site:reddit.com',queries:['cuttings']},ctx())
    assert.equal(excluded.searchUrls,undefined)
    assert.equal(archive,5)
  } finally { await app.stop() }
})

test('the model can distinguish a search provider summary from an indexed description', async t => {
  const { app, ctx } = makeEnv()
  try {
    let summary = 'Provider estimate gives nine days.'
    let url = 'https://workshop.example/measurement'
    await app.providers.configure('venice', { apiKey: 'test', enabled: true })
    t.mock.method(globalThis, 'fetch', async (input: unknown) => {
      if (String(input).endsWith('/chat/completions')) {
        return Response.json({
          choices: [{ message: { content: summary } }],
          venice_parameters: { web_search_citations: [{
            title: 'Workshop report', url, snippet: 'Index estimate gives six days.',
          }] },
        })
      }
      return new Response(null, {status: 503})
    })
    const result = await tool('web_search').run({query:'workshop measurement',scale:'quick'}, ctx())
    assert.match(result.content, /Resumen del proveedor venice\nProvider estimate gives nine days\./)
    assert.match(result.content, /workshop\.example\/measurement\n  Index estimate gives six days\./)
    assert.doesNotMatch(result.content, /Lectura profunda/)
    const oversizedUrl = 'https://workshop.example/appendix/' + 'x'.repeat(7000)
    summary += ' Conditions were measured at midday. '.repeat(110) + oversizedUrl
    const long = await tool('web_search').run({query:'workshop measurement',scale:'quick'}, ctx())
    assert.ok(long.content.includes('Provider estimate gives nine days.'))
    assert.ok(long.content.includes('https://workshop.example/measurement'))
    assert.ok(!long.content.includes('workshop.example/appendix'))
    assert.ok(long.content.length <= 6500)
    url += '/' + 'y'.repeat(4100)
    const longCitation = await tool('web_search').run({query:'workshop measurement',scale:'quick'}, ctx())
    assert.ok(longCitation.content.includes(url))
    assert.ok(longCitation.content.includes('Provider estimate gives nine days.'))
    assert.ok(longCitation.content.length <= 6500)
  } finally { app.db.close() }
})

test('los buscadores complementarios y SearXNG nunca reciben la consulta general de un chat local o de incógnito', async t => {
  const { app, main, chat } = makeEnv()
  t.after(() => app.stop())
  app.db.run("UPDATE agents SET provider='local' WHERE id=?", main.id)
  app.db.setSetting('web.searxngUrl', 'https://metasearch.example')
  const seen: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    seen.push(url)
    if (url.hostname === 'html.duckduckgo.com') return new Response('<a class="result__a" href="https://manual.example/report">Public report</a>')
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  })
  for (const incognito of [false, true]) {
    app.db.run('UPDATE conversations SET incognito=? WHERE id=?', Number(incognito), chat.id)
    for (const focus of ['general', 'news', 'code', 'academic', 'reference', 'community'] as const) {
      seen.length = 0
      const base = { query: 'synthetic private search marker', scale: 'standard' as const, focus, extractTop: 0 }
      await runWebResearch(base, { app, agentId: main.id, conversationId: chat.id })
      assert.deepEqual([...new Set(seen.map(u => u.hostname))], ['html.duckduckgo.com'], focus)
    }
  }
})

test('recuperar una investigación local mantiene privado el texto frente a los índices especializados', async t => {
  const { app, main, chat } = makeEnv()
  t.after(() => app.stop())
  app.db.run("UPDATE agents SET provider='local' WHERE id=?", main.id)
  const hosts: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : String(input)).hostname)
    return new Response('<a class="result__a" href="https://manual.example/saved">Public report</a>')
  })
  const request = { query: 'synthetic private resume marker', scale: 'standard' as const, focus: 'code' as const, domains: ['manual.example'], extractTop: 0 }
  const ctl = new AbortController()
  let state: import('../src/tools/research-snapshot.ts').ResearchSnapshot | undefined
  const where = { app, agentId: main.id, conversationId: chat.id }
  await assert.rejects(runWebResearch(request, { ...where, signal: ctl.signal, recovery: { save(s) { state = structuredClone(s); ctl.abort() } } }))
  assert(state)
  hosts.length = 0
  await runWebResearch(request, { ...where, recovery: { previous: state, save() {} } })
  assert.deepEqual([...new Set(hosts)], ['html.duckduckgo.com'])
})

test('una tarea de incógnito heredada descubre hilos de Reddit sin reenviar palabras al archivo ni a otro buscador', async t => {
  const { app, ctx } = makeEnv()
  t.after(() => app.stop())
  app.db.setSetting('web.searxngUrl', 'https://metasearch.example')
  const hosts: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : String(input)).hostname)
    return new Response('<html></html>')
  })
  await tool('web_reddit').run({ action:'search', query:'synthetic marker printing techniques' }, { ...ctx(), incognito:true })
  assert.deepEqual([...new Set(hosts)], ['html.duckduckgo.com'])
})

test('un chat local cita la edición incluida de Swift desde el primer turno y conserva sus anclas sin ninguna conexión', async t => {
  const { app, main, chat } = makeEnv()
  t.after(() => app.stop())
  app.db.run("UPDATE agents SET provider='local' WHERE id=?", main.id)
  const where = { app, agentId: main.id, conversationId: chat.id }
  const connections: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown) => { connections.push(String(input)); throw new Error('offline') })
  const { default: dns } = await import('node:dns/promises')
  t.mock.method(dns, 'lookup', async (hostname: string) => { connections.push(hostname); throw new Error('offline') })
  const parameters = { query:'Swift actors isolation documentation', lang:'en' as const, focus:'general' as const, scale:'standard' as const, extractTop:2 }
  let checkpoint: import('../src/tools/research-snapshot.ts').ResearchSnapshot | undefined
  const first = await runWebResearch(parameters, { ...where, recovery: { save(s) { checkpoint = structuredClone(s) } } })
  assert(checkpoint?.readings.length)
  const second = await runWebResearch(parameters, { ...where, recovery: { previous: checkpoint, save(s) { checkpoint = structuredClone(s) } } })
  for (const observed of [first, second]) {
    assert.deepEqual(observed.sourcesUsed, ['official-docs:swift-local'])
    assert.match(observed.content, /6\.4 · copia local/)
    assert(observed.urls.some(u => u.endsWith('/concurrency#Isolation')))
    assert(observed.urls.some(u => u.endsWith('/concurrency#Actors')))
    assert.match(observed.content.split('## Lectura profunda')[1] ?? '', /actor isolation|isolated|mutable state/i)
  }
  assert(checkpoint.resumed)
  for (const readings of [[], checkpoint.readings]) {
    const previous = { ...checkpoint, readings }
    const partial = await runWebResearch(parameters, { ...where, recovery: { previous, save() { assert.fail('retry spent') } } })
    assert(partial.limited)
    assert.match(partial.content, /6\.4 · copia local/)
    for (const block of partial.content.split('\n\n').filter(s => /^(?:Pasaje ·|Ficha de)/.test(s))) {
      assert.match(block, /6\.4 · copia local/)
    }
  }
  assert.deepEqual(connections, [])
})

test('una subpregunta externa conserva su búsqueda sin reenviar al buscador el asunto que respondió el manual local', async t => {
  const { app, main, chat } = makeEnv()
  t.after(() => app.stop())
  app.db.run("UPDATE agents SET provider='local' WHERE id=?", main.id)
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    requests.push(url.searchParams.toString() + ' ' + String(init?.body ?? ''))
    return new Response('<html></html>')
  })
  const r = await runWebResearch({ query:'Swift actors isolation documentation', queries:['pigment manufacturing temperatures'],
    scale:'deep', focus:'general', extractTop:0 }, { app, agentId:main.id, conversationId:chat.id })
  assert(r.hits.some(h => h.source==='official-docs:swift-local'))
  assert.equal(r.limited, true)
  assert.match(r.content, /Consulta 2 · Sin resultados para esta pregunta/)
  assert(requests.some(q => q.includes('pigment')))
  assert(!requests.some(q => /swift|isolation/i.test(q)))
})

test('al pedir dos lenguajes, el manual de Swift revela qué quedó sin otra fuente', async t => {
  const { app, main, chat } = makeEnv()
  t.after(() => app.stop())
  app.db.run("UPDATE agents SET provider='local' WHERE id=?", main.id)
  const hosts: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : String(input)).hostname)
    return new Response('<html></html>')
  })
  const result = await runWebResearch(
    { query: 'Swift and Go actor isolation documentation', domains: ['docs.swift.org', 'go.dev'], extractTop: 1 },
    { app, agentId: main.id, conversationId: chat.id },
  )
  assert.deepEqual([...new Set(hosts)], ['html.duckduckgo.com'])
  assert.deepEqual(result.sourcesUsed, ['official-docs:swift-local'])
  assert.equal(result.limited, true)
  assert.match(result.content, /Otras partes de la pregunta quedan sin verificar/)
})

test('cada pregunta conserva el apartado que la respalda aunque todo provenga del mismo manual', async t => {
  const { app, main, chat } = makeEnv()
  t.after(() => app.stop())
  app.db.run("UPDATE agents SET provider='local' WHERE id=?", main.id)
  const topics = ['Swift actors isolation documentation', 'Swift weak references documentation',
    'Swift task cancellation documentation', 'Swift associated types documentation']
  const anchors = [/#(?:Actors|Isolation)\b/, /#Weak-References\b/, /#Task-Cancellation\b/, /#Associated-Types\b/]
  for (const limit of [3, 4]) {
    const result = await runWebResearch({
      query: topics[0]!, queries: topics.slice(1), scale: 'deep', focus: 'general', maxResults: limit, extractTop: 4,
    }, { app, agentId: main.id, conversationId: chat.id })
    const passages = [...result.content.matchAll(/^### \[(\d+)\].*\n([^\n]+)/gm)]
    for (const [i, topic] of topics.entries()) {
      const label = result.content.split('\n').find(line => line.startsWith(`Consulta ${i + 1} · ${topic} ·`))
      if (i === limit) {
        assert.match(label ?? '', /sin pasaje recuperado/)
        assert.equal(result.limited, true)
        continue
      }
      const id = /pasaje \[(\d+)\]/.exec(label ?? '')?.[1]
      assert.ok(id)
      assert.match(passages.find(p => p[1] === id)?.[2] ?? '', anchors[i]!)
    }
  }
})
