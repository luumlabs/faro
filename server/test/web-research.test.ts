import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.FARO_SECRETS = 'file'
process.env.FARO_DISABLE_CLI_SEARCH = '1'

const { App } = await import('../src/app.ts')
const { webTools, duck, arctic, webEngines, extractPageMarkdown } = await import('../src/tools/web.ts')
const { fuseAndRank, cleanDomainFilter, detectLang } = await import('../src/tools/web-research.ts')
const { extractRedditPostId, parseSubreddits, cleanSubreddit } = await import('../src/tools/reddit.ts')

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
  assert.match(extracted.text, /Fecha: 2026-11-20/)
  assert.match(extracted.text, /## Fusión de resultados/)
  assert.match(extracted.text, /const score = weight/)
  assert.doesNotMatch(extracted.text, /Copyright 2026/)
})
