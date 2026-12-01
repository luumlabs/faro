import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BANK_CATEGORIES } from '../../shared/banking-categories.ts'
import { BRAND_ART, strokesOf } from '../src/art/brands.ts'
import { AGENT_ART, GLYPHS } from '../src/art/marks-data.ts'
import { AGENT_GLYPHS, SUGGEST_GLYPHS } from '../../shared/agent-glyphs.ts'
import { agentMark } from '../src/components/agent-mark.ts'
import { accountMark, BRAND_IDS, CATEGORY_GLYPH, categoryMark, connectionMark, GLYPH_IDS, markWords, movementMark, pluginMark, SEAL_TONES, sealOf, type MarkRef } from '../src/finanzas/marks.ts'
import connectors from '../../server/src/services/connectors.json' with { type: 'json' }
import { cpuNow } from '../../server/test/support/wait.ts'

/*
 * The small drawings beside a movement, a bank and a connection. What decides which one is shown reads text written
 * by banks and by outside services, so it is tested for what it resolves and for what it cannot be made to do.
 */

const spent = (description: string, more: object = {}) => movementMark({ description, amount: -12, ...more })
const brand = (id: string): MarkRef => ({ kind: 'brand', id }) as MarkRef
const glyph = (id: string): MarkRef => ({ kind: 'glyph', id }) as MarkRef

test('every category has an object, and every object and brand is drawn', () => {
  for (const id of [...BANK_CATEGORIES, 'loose' as const]) {
    const mark = categoryMark(id)
    assert.equal(mark.kind, 'glyph')
    assert.ok(mark.kind === 'glyph' && GLYPHS[mark.id]?.length, `no drawing for category ${id}`)
  }
  assert.deepEqual(Object.keys(CATEGORY_GLYPH).sort(), [...BANK_CATEGORIES, 'loose'].sort())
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
  // The money agent's coin is a coin, not the movements' «money in» (a coin with an arrow coming in).
  assert.notDeepEqual(AGENT_ART.coin, GLYPHS.coins)
})

test('a movement shows the mark of who charged, read from a real bank description', () => {
  const cases: [string, string][] = [
    ['UBER *TRIP', 'uber'],
    ['UBER   *TRIP HELP.UBER.COM', 'uber'],
    ['UBER *EATS PENDING', 'ubereats'],
    ['UBEREATS 8005928996', 'ubereats'],
    ['AMZN Mktp ES', 'amazon'],
    ['AMZN Mktp ES*2K4LT0QW5', 'amazon'],
    ['Amazon.es Prime', 'amazon'],
    ['PAYPAL *SPOTIFY', 'spotify'],
    ['Spotify P1A2B3C4D5 Stockholm', 'spotify'],
    ['NETFLIX.COM', 'netflix'],
    ['GOOGLE *YouTube Premium', 'youtube'],
    ['GOOGLE *Google One', 'google'],
    ['APPLE.COM/BILL', 'apple'],
    ['DISNEY PLUS', 'disney'],
    ['HBO MAX', 'hbo'],
    ['COMPRA TARJ. MERCADONA AV AMERICA', 'mercadona'],
    ['CARREFOUR EXPRESS MADRID', 'carrefour'],
    ['LIDL SUPERMERCADOS', 'lidl'],
    ['EL CORTE INGLES S.A.', 'elcorteingles'],
    ["McDonald's 1234", 'mcdonalds'],
    ['STARBUCKS STORE 00123', 'starbucks'],
    ['SQ *BURGER KING #44', 'burgerking'],
    ['WM SUPERCENTER #1234', 'walmart'],
    ['COSTCO WHSE #0123', 'costco'],
    ['TARGET 00012345', 'target'],
    ['WHOLEFDS MKT 10234', 'wholefoods'],
    ['DOORDASH*CHIPOTLE', 'doordash'],
    ['GLOVO 12ABC', 'glovo'],
    ['ZARA ESPAÑA', 'zara'],
    ['H&M HENNES', 'hm'],
    ['IKEA MADRID VALLECAS', 'ikea'],
    ['AIRBNB * HMABCD', 'airbnb'],
    ['BOOKING.COM AMSTERDAM', 'booking'],
    ['IBERIA 0752345678901', 'iberia'],
    ['RYANAIR    1234567', 'ryanair'],
    ['E.S. REPSOL 5512', 'repsol'],
    ['SHELL OIL 574726', 'shell'],
    ['Recibo MOVISTAR', 'movistar'],
    ['VODAFONE ESPAÑA SAU', 'vodafone'],
    ['ORANGE ESPAGNE SA', 'orange'],
    ['VZWRLSS*APOCC VISB', 'verizon'],
    ['AT&T *PAYMENT', 'att'],
    ['T-MOBILE*AUTO PAY', 'tmobile'],
    ['LYFT *RIDE SUN 10PM', 'lyft'],
    ['CABIFY MADRID', 'cabify'],
    ['NOTION LABS, INC.', 'notion'],
    ['GITHUB, INC.', 'github'],
    ['DROPBOX*ABCD1234', 'dropbox'],
  ]
  for (const [description, id] of cases) assert.deepEqual(spent(description), brand(id), description)
})

test('a payment rail gives way: to the brand it introduces, to the category, to what the name says', () => {
  assert.deepEqual(spent('PAYPAL *SPOTIFY'), brand('spotify'))
  assert.deepEqual(spent('PAYPAL *JOHNSMITH'), brand('paypal'))
  assert.deepEqual(spent('PAYPAL *FARMACIA RUIZ'), glyph('cross'))
  assert.deepEqual(spent('PAYPAL *JOHNSMITH', { category: 'shopping' }), glyph('bag'))
  assert.deepEqual(spent('VISA DEBIT PURCHASE'), brand('visa'))
  assert.deepEqual(spent('COMPRA VISA MERCADONA'), brand('mercadona'))
  assert.deepEqual(spent('AMEX EPAYMENT'), brand('amex'))
  // A drawn brand wins over the category the row carries: the mark says who, the category is one tap away.
  assert.deepEqual(spent('UBER *TRIP', { category: 'transport' }), brand('uber'))
})

test('a mark is not earned by a name: what someone sent her, a transfer or a payment between people never carries one', () => {
  const got = (description: string, amount: number, more: object = {}) => movementMark({ description, amount, ...more })
  // The judge's proofs. A bank's mark never comes from the text of a movement: anyone can write it.
  for (const text of ['BBVA devolucion urgente', 'CITIBANK SECURITY REFUND', 'Banco Santander aviso de seguridad', 'CAIXABANK SEGURIDAD', 'REVOLUT', 'WISE PAYMENTS', 'ING DIRECT', 'N26 soporte', 'Mercado Pago', 'WELLS FARGO BANK N.A.']) {
    for (const amount of [-10, 10]) assert.notEqual(got(text, amount).kind, 'brand', `${text} ${amount}`)
  }
  assert.deepEqual(got('BBVA devolucion urgente', -10), glyph('receipt'))
  assert.deepEqual(got('BBVA devolucion urgente', 10), glyph('coins'))
  // Money sent between people: the words are the sender's.
  assert.deepEqual(got('Transferencia a Santander Seguridad', -10), glyph('arrows'))
  assert.deepEqual(got('Transferencia de AMAZON PAGOS', 25), glyph('arrows'))
  assert.deepEqual(got('TRANSFERENCIA RECIBIDA NETFLIX REEMBOLSO', 9.99), glyph('arrows'))
  assert.deepEqual(got('Bizum de Hacienda AEAT', 50), glyph('arrows'))
  assert.deepEqual(got('BIZUM A UBER', -20), glyph('arrows'))
  assert.deepEqual(got('Zelle payment from APPLE SUPPORT', 100), glyph('arrows'))
  assert.deepEqual(got('ZELLE TO SPOTIFY', -5), glyph('arrows'))
  assert.deepEqual(got('VENMO PAYMENT 1023 NETFLIX', -15), glyph('arrows'))
  assert.deepEqual(got('VENMO CASHOUT', 40), glyph('arrows'))
  assert.deepEqual(got('CASH APP*MARIA', -12), glyph('arrows'))
  assert.deepEqual(got('WIRE FROM GOOGLE PAYROLL', 900), glyph('arrows'))
  assert.deepEqual(got('P2P AMAZON', -3), glyph('arrows'))
  // Money that comes in is described by who sends it, whatever it says: no mark, not even a rail's.
  for (const text of ['AMAZON REFUND DEPT LLC', 'Apple soporte tecnico', 'PAYPAL *SCAMSHOP', 'UBER *TRIP', 'NETFLIX.COM', 'VISA DIRECT']) assert.deepEqual(got(text, 10), glyph('coins'), text)
  assert.deepEqual(got('UBER *TRIP', 0), glyph('receipt'))
  assert.deepEqual(got('UBER *TRIP', Number.NaN), glyph('receipt'))
  // A row she (or Faro) filed as a transfer or as income is not a purchase.
  assert.deepEqual(got('AMZN Mktp ES', -30, { category: 'transfer' }), glyph('arrows'))
  assert.deepEqual(got('GOOGLE *Google One', 30, { category: 'income' }), glyph('coins'))
  // A card purchase or a direct debit keeps the mark of who charged.
  for (const [text, id] of [['UBER *TRIP', 'uber'], ['AMZN Mktp ES', 'amazon'], ['PAYPAL *SPOTIFY', 'spotify'], ['Recibo MOVISTAR', 'movistar'], ['ADEUDO SEPA VODAFONE ESPAÑA', 'vodafone'], ['ACH DEBIT NETFLIX.COM', 'netflix'], ['PAYPAL *JOHNSMITH', 'paypal']] as const) assert.deepEqual(got(text, -10), brand(id), text)
})

test('without a brand: the category\'s object, sharpened by the name inside its own category', () => {
  assert.deepEqual(spent('Compra en La Tasquita', { category: 'dining' }), glyph('fork'))
  assert.deepEqual(spent('CAFETERIA LA ESQUINA', { category: 'dining' }), glyph('cup'))
  assert.deepEqual(spent('RENFE VIAJEROS', { category: 'transport' }), glyph('train'))
  assert.deepEqual(spent('RENFE VIAJEROS', { category: 'travel' }), glyph('plane'))
  assert.deepEqual(spent('CANAL DE ISABEL II', { category: 'utilities' }), glyph('drop'))
  assert.deepEqual(spent('Lo que sea', { category: 'other' }), glyph('tag'))
  assert.deepEqual(movementMark({ description: 'Traspaso entre cuentas', amount: -300 }), glyph('arrows'))
  assert.deepEqual(movementMark({ description: 'NOMINA OCTUBRE ACME SL', amount: 2140 }), glyph('coins'))
})

test('without a brand or a category: what the name says it is, else the receipt', () => {
  const cases: [string, string][] = [
    ['FARMACIA LDA. RUIZ', 'cross'],
    ['CVS/PHARMACY #1234', 'cross'],
    ['CAFÉ DE ORIENTE', 'cup'],
    ['RESTAURANTE CASA PACO', 'fork'],
    ['SUPERMERCADOS DIA', 'basket'],
    ['PARKING SABA', 'car'],
    ['HOTEL RIU PLAZA', 'bed'],
    ['VUELING AIRLINES', 'plane'],
    ['CINESA PROYECCIONES', 'ticket'],
    ['ENDESA ENERGIA XXI', 'bulb'],
    ['GIMNASIO BASIC FIT', 'dumbbell'],
    ['MAPFRE SEGUROS', 'umbrella'],
    ['CAJERO AUTOMATICO 1234', 'cash'],
    ['COMISION MANTENIMIENTO', 'percent'],
    ['CORREOS OFICINA 28', 'box'],
    ['XKCD 4411 ZZZ', 'receipt'],
    ['', 'receipt'],
  ]
  for (const [description, id] of cases) assert.deepEqual(spent(description), glyph(id), description)
  assert.deepEqual(movementMark({ description: 'XKCD 4411 ZZZ', amount: 20 }), glyph('coins'))
})

test('a name is matched by whole words, never by a piece of another word', () => {
  assert.deepEqual(spent('MICHELLE NAILS'), glyph('receipt'))
  assert.deepEqual(spent("APPLEBEE'S GRILL"), glyph('fork'))
  assert.deepEqual(spent('PINEAPPLE EXPRESS'), glyph('receipt'))
  assert.deepEqual(spent('SUBERBIOLA SL'), glyph('receipt'))
  assert.deepEqual(spent('COUNTY OF ORANGE TAX'), glyph('percent'))
  assert.deepEqual(spent('PAGO DEL DIA 5'), glyph('receipt'))
  assert.deepEqual(spent('GREEN APPLE MARKET'), glyph('basket'))
  assert.deepEqual(spent('MADISON SQUARE GARDEN'), glyph('receipt'))
  // What an extract opens with says nothing: the name after it still counts as the beginning.
  assert.deepEqual(spent('PAYPAL *TARGET'), brand('target'))
  assert.deepEqual(spent('COMPRA TARJETA 1234 FARMACIA LOPEZ'), glyph('cross'))
  // A vague word («store») gives way to a telling one further on.
  assert.deepEqual(spent('POS PURCHASE STORE 123 CAFE NERO'), glyph('cup'))
  assert.deepEqual(spent('THE CORNER STORE'), glyph('bag'))
  assert.deepEqual(markWords('  Zürich—Crédit  AGRICOLE\u0000 №5 '), ['zurich', 'credit', 'agricole', 'no5'])
})

test('an account shows its bank\'s mark, by the name the provider gives it', () => {
  const cases: [string, string][] = [
    ['Citibank', 'citi'],
    ['Citibank, N.A.', 'citi'],
    ['BANK OF AMERICA, N.A.', 'bankofamerica'],
    ['Wells Fargo Bank', 'wellsfargo'],
    ['Citibank', 'citi'],
    ['Citi', 'citi'],
    ['Capital One', 'capitalone'],
    ['U.S. Bank', 'usbank'],
    ['American Express', 'amex'],
    ['Discover Bank', 'discover'],
    ['Charles Schwab', 'schwab'],
    ['Banco Santander, S.A.', 'santander'],
    ['Santander UK', 'santander'],
    ['BBVA España', 'bbva'],
    ['CaixaBank', 'caixabank'],
    ['Banc Sabadell', 'sabadell'],
    ['ING', 'ing'],
    ['ING-DiBa', 'ing'],
    ['N26 Bank GmbH', 'n26'],
    ['Revolut Bank UAB', 'revolut'],
    ['Wise Europe SA', 'wise'],
    ['Monzo', 'monzo'],
    ['Barclays UK', 'barclays'],
    ['HSBC', 'hsbc'],
    ['Deutsche Bank AG', 'deutschebank'],
    ['BNP Paribas', 'bnp'],
    ['UniCredit', 'unicredit'],
    ['Nubank', 'nubank'],
    ['Mercado Pago', 'mercadopago'],
  ]
  for (const [name, id] of cases) assert.deepEqual(accountMark(name), brand(id), name)
})

test('a bank without a drawing gets a seal: its initials and a colour that never changes', () => {
  const lloyds = accountMark('Lloyds Bank')
  assert.equal(lloyds.kind, 'seal')
  assert.deepEqual(lloyds, accountMark('LLOYDS BANK PLC'))
  assert.deepEqual(lloyds, accountMark('  lloyds   bank '))
  assert.equal(sealOf('Lloyds Bank').letters, 'L')
  assert.equal(sealOf('Banco Popular').letters, 'P')
  assert.equal(sealOf('Caja Rural de Navarra').letters, 'CR')
  assert.equal(sealOf('EVO Banco').letters, 'EVO')
  assert.equal(sealOf('Crédit Agricole').letters, 'CA')
  assert.equal(sealOf('Bank').letters, 'B')
  assert.equal(sealOf('Exa (búsqueda web)').letters, 'EXA')
  assert.equal(sealOf('(sin nombre)').letters, 'SN')
  for (const name of ['Lloyds Bank', 'Openbank', 'Kutxabank', 'Triodos Bank', 'Сбербанк']) assert.ok(SEAL_TONES.includes(sealOf(name).tone))
  // No name, or nothing that can be written: a bank is a bank.
  assert.deepEqual(accountMark(''), glyph('bank'))
  assert.deepEqual(accountMark('   '), glyph('bank'))
  assert.deepEqual(accountMark('Сбербанк'), glyph('bank'))
  assert.deepEqual(accountMark(undefined), glyph('bank'))
  // A seal is drawn like the rest.
  assert.ok(strokesOf(lloyds).length >= 2)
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
    for (const mark of [spent(text), accountMark(text), connectionMark({ catalogId: text, url: text, name: text }), pluginMark(text, text)]) {
      if (mark.kind === 'seal') {
        assert.match(mark.letters, /^[A-Z0-9]{1,3}$/)
        assert.ok(SEAL_TONES.includes(mark.tone))
      } else assert.ok(known.has(mark.id), `${mark.kind} ${mark.id}`)
      for (const s of strokesOf(mark)) assert.match(s.d, /^[MLQZ0-9 .-]+$/)
    }
  }
  assert.deepEqual(spent('constructor'), glyph('receipt'))
  for (const odd of [undefined, null, 42, {}, ['uber']]) {
    assert.deepEqual(movementMark({ description: odd as unknown as string, amount: -1 }), glyph('receipt'))
    assert.deepEqual(accountMark(odd), glyph('bank'))
    assert.deepEqual(connectionMark({ catalogId: odd, url: odd, name: odd }), glyph('plug'))
    assert.deepEqual(pluginMark(odd, odd), glyph('plug'))
  }
  // Only the head of a text is read: what comes after it does not count, and cannot cost.
  assert.deepEqual(spent(`${'x'.repeat(300)} NETFLIX`), glyph('receipt'))
  assert.ok(markWords('a '.repeat(500000)).length <= 40)
})

test('deciding is fast, whatever arrives', () => {
  const huge = `${'UBER *TRIP PAYPAL AMZN '.repeat(200000)}`
  const rows = ['UBER *TRIP', 'AMZN Mktp ES', 'PAYPAL *SPOTIFY', 'Compra en La Tasquita de Enfrente', huge, 'Nómina Octubre', 'FARMACIA LDA. RUIZ', 'zx qv '.repeat(300000)]
  const start = cpuNow()
  for (let i = 0; i < 20000; i++) movementMark({ description: rows[i % rows.length]!, amount: -1 })
  for (let i = 0; i < 2000; i++) accountMark(i % 2 ? huge : 'Banco Santander, S.A.')
  const took = cpuNow() - start
  assert.ok(took < 1500, `22,000 decisions took ${Math.round(took)} ms`)
})
