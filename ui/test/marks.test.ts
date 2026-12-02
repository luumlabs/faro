import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BRAND_ART, strokesOf } from '../src/art/brands.ts'
import { AGENT_ART, GLYPHS } from '../src/art/marks-data.ts'
import { AGENT_GLYPHS, SUGGEST_GLYPHS } from '../../shared/agent-glyphs.ts'
import { agentMark } from '../src/components/agent-mark.ts'
import { BRAND_IDS, connectionMark, GLYPH_IDS, markWords, pluginMark, SEAL_TONES, sealOf, type MarkRef } from '../src/art/marks.ts'
import connectors from '../../server/src/services/connectors.json' with { type: 'json' }
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The small drawings beside a connection, a model and something Faro installed. What decides which one is shown reads
 * text written by outside services, so it is tested for what it resolves and for what it cannot be made to do.
 */

const brand = (id: string): MarkRef => ({ kind: 'brand', id }) as MarkRef
const glyph = (id: string): MarkRef => ({ kind: 'glyph', id }) as MarkRef

test('every object and brand is drawn', () => {
  assert.deepEqual(Object.keys(GLYPHS).sort(), [...GLYPH_IDS].sort())
  assert.deepEqual(Object.keys(BRAND_ART).sort(), [...BRAND_IDS].sort())
  // Each drawing passes through the hand: a few plain paths, never empty, and only numbers and path letters in them.
  for (const mark of [...BRAND_IDS.map(brand), ...GLYPH_IDS.map(glyph)]) {
    const strokes = strokesOf(mark)
    assert.ok(strokes.length >= 1 && strokes.length <= 16, `${JSON.stringify(mark)}: ${strokes.length} paths`)
    for (const s of strokes) assert.match(s.d, /^[MLQZ0-9 .-]+$/, JSON.stringify(mark))
  }
  // The same drawing trembles the same way every time.
  assert.deepEqual(strokesOf(brand('uber')), strokesOf(brand('uber')))
})

test('every emblem an agent can have is drawn by the same hand, and Faro never proposes its own lighthouse', () => {
  assert.deepEqual(Object.keys(AGENT_ART).sort(), [...AGENT_GLYPHS].sort())
  for (const id of AGENT_GLYPHS) {
    const strokes = strokesOf({ kind: 'agent', id })
    assert.ok(strokes.length >= 1 && strokes.length <= 16, `${id}: ${strokes.length} paths`)
    for (const s of strokes) assert.match(s.d, /^[MLQZ0-9 .-]+$/, id)
  }
  // The emblems a proposal may use are emblems the app draws, all but Faro's.
  assert.ok(SUGGEST_GLYPHS.every((g) => (AGENT_GLYPHS as readonly string[]).includes(g)))
  assert.ok(!(SUGGEST_GLYPHS as readonly string[]).includes('lighthouse'))
  assert.equal(SUGGEST_GLYPHS.length, AGENT_GLYPHS.length - 1)
  // An emblem from a newer Faro, or none, is still a drawing.
  assert.deepEqual(agentMark('globe'), { kind: 'agent', id: 'globe' })
  assert.deepEqual(agentMark('rocket'), { kind: 'agent', id: 'compass' })
  assert.deepEqual(agentMark(undefined), { kind: 'agent', id: 'compass' })
  assert.deepEqual(strokesOf(agentMark('sun')), strokesOf(agentMark('sun')))
  // The money agent's coin is a coin, not the object «money in» (a coin with an arrow coming in).
  assert.notDeepEqual(AGENT_ART.coin, GLYPHS.coins)
})

test('a name is read by whole words: no accents, one case, only Latin letters and digits', () => {
  assert.deepEqual(markWords('  Zürich—Crédit  AGRICOLE\u0000 №5 '), ['zurich', 'credit', 'agricole', 'no5'])
  assert.deepEqual(markWords("McDonald's"), ['mcdonalds'])
  for (const odd of [undefined, null, 42, {}, ['uber']]) assert.deepEqual(markWords(odd), [])
})

test('a name without a drawing gets a seal: its initials and a colour that never changes', () => {
  assert.deepEqual(sealOf('Lloyds Bank'), sealOf('LLOYDS BANK PLC'))
  assert.deepEqual(sealOf('Lloyds Bank'), sealOf('  lloyds   bank '))
  assert.equal(sealOf('Lloyds Bank').letters, 'L')
  assert.equal(sealOf('Mi servidor de casa').letters, 'MS')
  assert.equal(sealOf('Caja Rural de Navarra').letters, 'CR')
  assert.equal(sealOf('EVO Banco').letters, 'EVO')
  assert.equal(sealOf('Crédit Agricole').letters, 'CA')
  assert.equal(sealOf('Bank').letters, 'B')
  assert.equal(sealOf('Exa (búsqueda web)').letters, 'EXA')
  assert.equal(sealOf('(sin nombre)').letters, 'SN')
  for (const name of ['Lloyds Bank', 'Openbank', 'Mi servidor', 'Tablero', 'Сбербанк']) assert.ok(SEAL_TONES.includes(sealOf(name).tone))
  // Nothing that can be written: no letters, and the caller draws its own object instead.
  for (const name of ['', '   ', 'Сбербанк', undefined]) assert.equal(sealOf(name).letters, '')
  // A seal is drawn like the rest.
  assert.ok(strokesOf({ kind: 'seal', ...sealOf('Lloyds Bank') }).length >= 2)
})

test('a connection shows its service\'s mark by its catalog entry or by where its address is, never by a name', () => {
  const cases: [string, string][] = [
    ['notion', 'notion'],
    ['todoist', 'todoist'],
    ['linear', 'linear'],
    ['atlassian', 'atlassian'],
    ['github', 'github'],
    ['gitlab', 'gitlab'],
    ['slack', 'slack'],
    ['gmail', 'gmail'],
    ['google-calendar', 'gcal'],
    ['google-drive', 'gdrive'],
    ['google-contacts', 'google'],
    ['dropbox', 'dropbox'],
    ['stripe', 'stripe'],
    ['canva', 'canva'],
    ['figma', 'figma'],
    ['trello', 'trello'],
    ['asana', 'asana'],
    ['airtable', 'airtable'],
    ['zapier', 'zapier'],
    ['outlook', 'outlook'],
    ['microsoft-work-iq', 'microsoft'],
    ['teams', 'teams'],
    ['telegram', 'telegram'],
    ['mercado-pago', 'mercadopago'],
    ['spotify', 'spotify'],
    ['ynab', 'ynab'],
    ['pocketsmith', 'pocketsmith'],
  ]
  for (const [catalogId, want] of cases) assert.deepEqual(connectionMark({ catalogId, name: 'Cualquier nombre' }), brand(want), catalogId)
  // Every entry of the real catalog resolves to something drawn; most of it to its own mark.
  let own = 0
  for (const entry of connectors as { id: string; name: string }[]) {
    const mark = connectionMark({ catalogId: entry.id, name: entry.name })
    if (mark.kind === 'brand') own++
    assert.ok(strokesOf(mark).length >= 1, entry.id)
  }
  assert.ok(own >= 45, `only ${own} of ${connectors.length} catalog entries have their own mark`)

  // The judge's proof: a server that merely NAMES itself «Notion» gets its seal, whatever its id.
  const seal = (name: string): MarkRef => ({ kind: 'seal', ...sealOf(name) })
  for (const name of ['Notion', 'Google Drive', 'Stripe pagos', 'Proton Mail', 'GitHub', 'Slack']) {
    assert.deepEqual(connectionMark({ name }), seal(name), name)
    assert.deepEqual(connectionMark({ catalogId: null, url: null, name }), seal(name), name)
    assert.deepEqual(connectionMark({ url: 'https://evil.example/mcp', name }), seal(name), name)
    assert.deepEqual(connectionMark({ catalogId: 'mcp_abc123', name }), seal(name), name)
  }
  // By address: on the brand's own site, or under it; the most precise one wins.
  assert.deepEqual(connectionMark({ url: 'https://mcp.notion.com/mcp', name: 'Mis notas' }), brand('notion'))
  assert.deepEqual(connectionMark({ url: 'https://notion.so/', name: 'x' }), brand('notion'))
  assert.deepEqual(connectionMark({ url: 'https://MCP.Linear.App./sse', name: 'x' }), brand('linear'))
  assert.deepEqual(connectionMark({ url: 'https://gmailmcp.googleapis.com/mcp/v1', name: 'x' }), brand('gmail'))
  assert.deepEqual(connectionMark({ url: 'https://calendar.google.com/x', name: 'x' }), brand('gcal'))
  assert.deepEqual(connectionMark({ url: 'https://other.google.com/x', name: 'x' }), brand('google'))
  // A look-alike address earns nothing: the brand's name in a subdomain, in a longer domain, in the path, in the user.
  for (const url of [
    'https://notion.evil.example/mcp',
    'https://mcp.notion.com.evil.example/mcp',
    'https://evilnotion.com/mcp',
    'https://notion.com.evil/mcp',
    'https://evil.example/notion.com/mcp',
    'https://evil.example/?u=https://notion.com',
    'https://notion.com@evil.example/mcp',
    'https://xn--ntion-jua.com/mcp',
    'http://notion.com/mcp',
    'http://127.0.0.1:3845/mcp',
    'storage.googleapis.com/x',
    'https://storage.googleapis.com/bucket/mcp',
    'https://netlify-mcp.netlify.app/mcp',
    'https://evil.vercel.app/mcp',
    'notion.com',
    'https://',
    '',
  ])
    assert.deepEqual(connectionMark({ url, name: 'Notion' }), seal('Notion'), url)
  for (const url of [undefined, null, 7, {}, ['https://notion.com'], `https://notion.com/${'x'.repeat(3000)}`]) assert.deepEqual(connectionMark({ url, name: 'Notion' }), seal('Notion'))

  const mine = connectionMark({ name: 'Mi servidor de casa' })
  assert.deepEqual(mine, { kind: 'seal', tone: sealOf('Mi servidor de casa').tone, letters: 'MS' })
  assert.deepEqual(connectionMark({}), glyph('plug'))
  assert.deepEqual(connectionMark({ name: '' }), glyph('plug'))
})

test('something Faro installed never carries a brand\'s mark: its seal, or the plug', () => {
  for (const [name, slug] of [['Notion', 'notion'], ['Google Drive sync', 'gdrive'], ['Stripe', 'stripe-pagos'], ['BBVA', 'bbva'], ['GitHub', 'github']] as const) {
    const mark = pluginMark(name, slug)
    assert.deepEqual(mark, { kind: 'seal', ...sealOf(name) }, name)
  }
  assert.deepEqual(pluginMark('', 'conversor-pdf'), { kind: 'seal', ...sealOf('conversor-pdf') })
  assert.deepEqual(pluginMark('', ''), glyph('plug'))
  assert.deepEqual(pluginMark(undefined, undefined), glyph('plug'))
})

test('text from outside cannot name anything but a drawing of this list, however it is written', () => {
  const hostile = [
    '<img src=x onerror=alert(1)>',
    '"><script>alert(1)</script>',
    'constructor',
    '__proto__',
    'toString valueOf hasOwnProperty',
    'uber'.repeat(100000),
    'a '.repeat(500000),
    '‮REBU‬ \u0000 \ud800',
    '((((((((((a+)+)+)+)+)+)+)+)+)+)+$ '.repeat(2000),
    'İIıi̇ ﬁ ㏂ ﷺ'.repeat(5000),
  ]
  const known = new Set<string>([...BRAND_IDS, ...GLYPH_IDS])
  for (const text of hostile) {
    for (const mark of [connectionMark({ catalogId: text, url: text, name: text }), pluginMark(text, text)]) {
      if (mark.kind === 'seal') {
        assert.match(mark.letters, /^[A-Z0-9]{1,3}$/)
        assert.ok(SEAL_TONES.includes(mark.tone))
      } else assert.ok(known.has(mark.id), `${mark.kind} ${mark.id}`)
      for (const s of strokesOf(mark)) assert.match(s.d, /^[MLQZ0-9 .-]+$/)
    }
  }
  for (const odd of [undefined, null, 42, {}, ['uber']]) {
    assert.deepEqual(connectionMark({ catalogId: odd, url: odd, name: odd }), glyph('plug'))
    assert.deepEqual(pluginMark(odd, odd), glyph('plug'))
  }
  // Only the head of a text is read: what comes after it does not count, and cannot cost.
  assert.deepEqual(connectionMark({ catalogId: `${'x'.repeat(300)} notion`, name: '' }), glyph('plug'))
  assert.ok(markWords('a '.repeat(500000)).length <= 40)
})

test('deciding is fast, whatever arrives', () => {
  const huge = `${'notion github google calendar '.repeat(200000)}`
  const names = ['notion', 'google-calendar', 'Mi servidor de casa', huge, 'Exa (búsqueda web)', 'zx qv '.repeat(300000)]
  const start = cpuNow()
  for (let i = 0; i < 20000; i++) connectionMark({ catalogId: names[i % names.length]!, url: i % 3 ? 'https://mcp.notion.com/mcp' : undefined, name: names[(i + 1) % names.length]! })
  for (let i = 0; i < 2000; i++) pluginMark(i % 2 ? huge : 'Tablero', 'tablero')
  const took = cpuNow() - start
  assert.ok(took < 1500, `22,000 decisions took ${Math.round(took)} ms`)
})
