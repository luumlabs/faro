import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The search without Venice says what happens to it (tools/web.ts duck).
 *
 * Without Venice, every web_search goes to DuckDuckGo's page. It answers a program a couple of times and then sends
 * a page asking to prove one is a person (HTTP 202, no results). Faro used to read that as «Sin resultados.», and the
 * agent kept asking in other words, several at a time, for minutes. Tried by hand: of six searches at once, four got
 * that page.
 *   - that page is not «no results»: the agent is told the search is limited now, and what to do instead;
 *   - once it happens nothing more is sent for a minute (Faro does not answer that page, and does not insist);
 *   - searches go one at a time, never a burst, with a pause between them that the one who asked does not wait for;
 *   - a search that really finds nothing still says so.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { webTools, duck, webEngines } = await import('../src/tools/web.ts')

const dirs: string[] = []
after(() => {
  webEngines.only = undefined
  webEngines.cli = true
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
})

const FOUND = '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa&amp;rut=x">How long to wait</a> <a class="result__snippet" href="x">Two weeks is usual.</a>'
const PROVE = '<form id="challenge-form" action="//duckduckgo.com/anomaly.js?sv=html"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></form>'

function world(t: { mock: any }, answer: (n: number) => Response) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-busqueda-'))
  dirs.push(dir)
  const app = new App({ dataDir: dir })
  const main = app.agents.list().find((a) => a.role === 'main') ?? app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash' } as any)
  const c = app.conversations.create(main.id)
  webEngines.only = 'duck'
  webEngines.cli = false
  Object.assign(duck, { gapMs: 0, restsUntil: 0, turn: Promise.resolve() })
  const seen = { calls: 0, atOnce: 0, most: 0 }
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    assert.match(String(input), /^https:\/\/html\.duckduckgo\.com\/html\/\?q=/)
    seen.calls++
    seen.most = Math.max(seen.most, ++seen.atOnce)
    await new Promise((r) => setTimeout(r, 5))
    seen.atOnce--
    return answer(seen.calls)
  })
  const tool = webTools.find((x) => x.name === 'web_search')!
  const search = async (query: string) => (await tool.run({ query } as any, { app, agent: main, conversationId: c.id, signal: new AbortController().signal } as any)).content
  return { app, search, seen }
}

test('the page that asks for proof is not «no results»: the agent is told, and nothing more is sent for a minute', async (t) => {
  const { app, search, seen } = world(t, (n) => (n === 1 ? new Response(FOUND) : new Response(PROVE, { status: 202 })))
  try {
    assert.equal(await search('how long after an interview to hear back'), '- How long to wait — https://example.org/a\n  Two weeks is usual.')
    const limited = await search('average hiring timeline')
    assert.match(limited, /^El buscador no está contestando ahora: limita las búsquedas seguidas de un programa \(no es que no haya resultados\)\./)
    assert.match(limited, /No repitas la búsqueda con otras palabras\./)
    assert.doesNotMatch(limited, /Sin resultados/)
    // It rests: the next ones are answered at once, without going out.
    assert.equal(await search('the same in other words'), limited)
    assert.equal(await search('and again'), limited)
    assert.equal(seen.calls, 2)
    assert.ok(duck.restsUntil > Date.now() + 50_000 && duck.restsUntil <= Date.now() + 60_000)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('after the rest it asks again; a search that finds nothing still says «Sin resultados.»', async (t) => {
  const { app, search, seen } = world(t, (n) => (n === 1 ? new Response(PROVE, { status: 202 }) : n === 2 ? new Response(FOUND) : new Response('<html><body><div class="no-results">No results.</div></body></html>')))
  try {
    assert.match(await search('uno'), /^El buscador no está contestando ahora/)
    duck.restsUntil = Date.now() - 1
    assert.match(await search('dos'), /^- How long to wait/)
    assert.equal(await search('tres'), 'Sin resultados.')
    assert.equal(seen.calls, 3)
    assert.equal(duck.restsUntil < Date.now(), true)
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('the pause is between searches: the one that asked has its answer at once, the next one waits', async (t) => {
  const { app, search } = world(t, () => new Response(FOUND))
  try {
    duck.gapMs = 300
    const began = Date.now()
    await search('uno')
    const first = Date.now() - began
    await search('dos')
    const second = Date.now() - began
    assert.ok(first < 200, `the first did not wait for the pause (${first} ms)`)
    assert.ok(second >= 300, `the second waited for it (${second} ms)`)
    // A search answered without going out (the engine is resting) costs the next one no pause.
    duck.restsUntil = Date.now() + 60_000
    await search('tres')
    duck.restsUntil = 0
    const rested = Date.now()
    await search('cuatro')
    assert.ok(Date.now() - rested < 200, 'nothing went out for «tres», so «cuatro» waits for nothing')
  } finally {
    await app.stop().catch(() => undefined)
  }
})

test('six searches asked at once go out one at a time, and stop at the first page that asks for proof', async (t) => {
  const { app, search, seen } = world(t, (n) => (n <= 2 ? new Response(FOUND) : new Response(PROVE, { status: 202 })))
  try {
    const all = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((q) => search(q)))
    assert.equal(seen.most, 1, 'never two at once')
    assert.equal(seen.calls, 3, 'two answered, one refused, and the other three never went out')
    assert.deepEqual(all.map((r) => (r.startsWith('- How long') ? 'found' : r.startsWith('El buscador no está contestando') ? 'limited' : r)), ['found', 'found', 'limited', 'limited', 'limited', 'limited'])
  } finally {
    await app.stop().catch(() => undefined)
  }
})
