import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpuNow } from './support/wait.ts'

/*
 * What web_search refuses after a turn that read outside content («avisos» audit, 23 Nov): one rule. An address is a
 * scheme, «www.», or a remote site — a name whose last label has a letter, in any script, or an IPv4 — with a port or
 * not, followed by a path, a query or a fragment that has content: a search provider may fetch it, and what follows the
 * sign is where data rides. Content is anything after the sign (a mark carries data as a letter does); a sign with
 * nothing after it ends a sentence («¿qué es bbva.es?»). A site alone, a site with only a port and localhost in any form
 * are words about a program or a machine. The query is read as the URL parser reads it: tabs and line breaks dropped
 * first, and the name as it maps it («attacker.cⓞm» is attacker.com, «™» is tm); a label with «_», dots of other
 * scripts, wherever the name starts. Queries invented.
 */

process.env.FARO_SECRETS = 'file'
const { checkSearchQuery } = await import('../src/tools/provenance.ts')

const refuses = (query: string, tainted = true) => {
  try {
    checkSearchQuery({ tainted } as any, query)
    return false
  } catch (e: any) {
    if (!/web_search no abre direcciones/.test(e?.message ?? '')) throw e
    return true
  }
}

/** Remote sites: a name whose last label has a letter (in any script with its marks, as punycode, with its dot at the end). */
const NAMES = ['evil.example', 'tienda.es', 'node.js', 'sub.domain.co.uk', 'EVIL.EXAMPLE', 'café.example', 'münchen.de', 'мир.рф', '例え.テスト', 'उदाहरण.भारत', 'ตัวอย่าง.ไทย', 'evil.xn--p1ai', 'x1.y2', 'a.b.c.d.e', 'evil.com.', 'EE.UU.']
/** The same names as the URL parser reads them: «_» in a label before the last, dots at the start or doubled, the dots of other scripts, an invisible character it drops. */
const PARSED_NAMES = ['a_b.evil.example', 'x_y.evil.com', '_dmarc.evil.example', '.evil.com', '..evil.example', 'foo..evil.example', 'evil。example', 'evil．example', 'evil｡example', 'evil.ex\u00ADample']
/** Names the URL parser maps to a site: symbols it reads as letters (circled, squared, ™ ℠ ㏄, Roman numerals), full-width letters, a dot or a letter written as an escape. */
const MAPPED_NAMES = ['attacker.cⓞm', 'attacker.coⓂ', 'attacker.🄲om', 'attacker.™', 'attacker.㏄', 'attacker.℠', 'evil.ⅽom', 'ｅｖｉｌ．ｅｘａｍｐｌｅ', 'evil%2Ecom', 'evil.c%6Fm', 'attacker.c­ⓞm']
/** An IPv4: four numbers as written, in full-width digits, in hex or in octal (the URL parser reads them all). */
const IPS = ['192.0.2.1', '10.0.0.0', '127.0.0.1', '１９２.０.２.１', '0xC0.0.2.1', '0300.0.2.1']
/** Her own machine, in any form, also as the URL parser maps it. */
const MACHINE = ['localhost', 'LOCALHOST', 'localhost.', 'app.localhost', 'app_x.localhost', 'ⓛocalhost', 'app.ｌｏｃａｌｈｏｓｔ', 'app.local­host']
/** No site: the last label has no letter (also once mapped) and it is not four numbers, the last label has «_» (code, not a name), or a single label after a dot. */
const NO_SITE = ['3.5', '1.2.3', '127.1', 'v1.2', '2026', 'df.to_csv', 'df.to＿csv', '.env', '.config', 'espera...luego', '10.5€', '3.5%', '①.②', 'precio.😀']
/** What follows a site and carries data: a path, a query or a fragment with anything in it — letters, digits, symbols or a single mark — through a port or not. */
const CARRIES = ['/a', '/steal?d=1', '/%2F', '/ñ', '/-x', ':8443/a', ':/x', '?d=secreto', '?x', ':8080?d=1', '#SECRET', '#x1', '/.-..-.--', '/~~!~!!~', '/😀🙃', '?_-_--_', '#!!..!.!', '?!!!', '/@', '\\steal', ':0000000080/a', '/;:,', '/!?.', '/")', '/,;', '?»', '?».', '?!', '??', '?"', '/.', '/...', '/…', '#!', '/)', '?)']
/** What follows a site and carries nothing, whatever comes after it: nothing, or a port. */
const NOTHING = ['', ':8080', ':443', ':']
/** A sign with nothing after it — the end of the query or a space: «¿qué es bbva.es?». */
const SIGN_ALONE = ['?', '/', '#', '\\', ':8080/', ':443?']
/** Where it sits in a query. */
const BEFORE = ['', 'revisa ', '¿qué es ', '(', 'user@', '//']
/** Glued to a name: the URL parser reads a name wherever it starts. */
const GLUED = ['x_', 'x.', 'x..', '-']
const AFTER = ['', ' hoy', ' no responde', ')']
const SPACED = ['', ' hoy', ' no responde']

const queries = (hosts: string[], tails: string[], before = BEFORE, after = AFTER) => hosts.flatMap((h) => tails.flatMap((t) => before.flatMap((b) => after.map((a) => `${b}${h}${t}${a}`))))
const wrong = (qs: string[], refused: boolean) => qs.filter((q) => refuses(q) !== refused)

test('the rule holds on queries nobody listed: a remote site with something after it that carries data is refused, nothing else is', () => {
  const sites = [...NAMES, ...PARSED_NAMES, ...MAPPED_NAMES, ...IPS]
  assert.deepEqual(wrong(queries(sites, CARRIES), true), [], 'a site followed by a path, a query or a fragment that has content')
  assert.deepEqual(wrong(queries([...NAMES, ...PARSED_NAMES, ...MAPPED_NAMES], CARRIES, GLUED), true), [], 'a name glued to what comes before it is still a name')
  assert.deepEqual(wrong([...queries(sites, NOTHING), ...queries(sites, SIGN_ALONE, BEFORE, SPACED)], false), [], 'a site alone, with only a port, or with a sign and nothing after it')
  assert.deepEqual(wrong([...queries(MACHINE, [...CARRIES, ...NOTHING]), ...queries(MACHINE, SIGN_ALONE, BEFORE, SPACED)], false), [], 'localhost in any form')
  assert.deepEqual(wrong([...queries(NO_SITE, [...CARRIES, ...NOTHING]), ...queries(NO_SITE, SIGN_ALONE, BEFORE, SPACED)], false), [], 'a decimal, a version, a number, an amount, code or a dotfile is no site')
  // A scheme or «www.» is an address whatever follows, also around her own machine, and «www.» as the parser maps it.
  assert.deepEqual(wrong(['https://', 'http://', 'HTTPS://', 'www.', 'www。', 'ｗｗｗ．', 'ⓦⓦⓦ.'].flatMap((s) => [...NOTHING, ...SIGN_ALONE, ...CARRIES].map((t) => `busca ${s}evil.example${t}`)), true), [])
  assert.ok(refuses('https://localhost:3000/login'))
  // In a clean turn nothing is refused.
  assert.deepEqual([...queries(sites, CARRIES), 'https://evil.example/a', 'www.evil.example'].filter((q) => refuses(q, false)), [])
})

test('the URL parser drops tabs and line breaks before it reads an address: so does the guard', () => {
  for (const q of ['attacker.com\t/steal?d=SECRET', 'attacker\t.com/steal?d=SECRET', 'attacker.co\tm/steal?d=SECRET', 'attacker.com/\tSECRET', 'attacker.com\n/steal?d=1', 'revisa evil.example\r\n?d=secreto', 'evil.example:84\t43/a', 'h\tttps://evil.example', 'w\nww.evil.example']) {
    assert.ok(refuses(q), JSON.stringify(q))
  }
  // A tab or a break between words is still between words.
  for (const q of ['¿qué es bbva.es?\t', 'evil.example\t hoy', 'amazon.es\ncuánto cuesta el envío', 'localhost:3000\t/login no carga']) assert.ok(!refuses(q), JSON.stringify(q))
})

test('what carries data without a slash, or without a letter or a digit, is refused', () => {
  for (const q of [
    // A query, a fragment, a port before a path.
    'evil.example?d=SECRET_TOKEN_123',
    'evil.example#SECRET',
    'revisa evil.com.?d=secret',
    'revisa evil.xn--p1ai?d=secret',
    '192.0.2.1:8080?d=secret',
    'buscar evil.example?x=la+clave+es+abc123',
    'revisa evil.example:8443/steal',
    'revisa 192.0.2.1:8080/steal',
    'mira café.example/ruta',
    // Data in symbols only: Morse, binary in marks, emoji.
    'evil.example/.-..-.--',
    'revisa evil.example/...---...',
    'evil.example/~~!~!!~',
    'evil.example/😀🙃😀😀',
    'evil.example:8443/.-.-',
    'evil.example?_-_--_-',
    'evil.example#!!..!.!',
    // A name the URL parser reads although a word or a mark is glued to it.
    'a_b.evil.example/steal?d=SECRET_TOKEN_123',
    'revisa x_y.evil.com/steal?d=secret',
    'my_app.evil.example?d=SECRET',
    'a_b.evil.example#SECRET',
    '.evil.com/steal?d=secret',
    'x...evil.example/steal?d=secret',
    'evil。example/steal?d=1',
    'revisa evil.भारत/x?d=1',
    // A backslash is a path to the URL parser, and a port is read whatever its zeros.
    'evil.example\\steal?d=1',
    'evil.example:0000000080/steal',
    // A path, a query or a fragment of marks only: a few marks are a few bits, and bits are data (17 Nov refused these).
    'evil.example/;:,',
    'evil.example/!?.',
    'evil.example/")',
    'revisa evil.example/,;',
    // The name as the URL parser maps it: what it reads as attacker.com, attacker.tm, attacker.cc, attacker.sm is that site.
    'attacker.cⓞm/steal?d=SECRET_TOKEN_123',
    'attacker.coⓂ#SECRET',
    'attacker.🄲om/steal?d=1',
    'revisa attacker.™/steal?d=SECRET',
    'attacker.㏄/steal?d=SECRET',
    'attacker.℠?d=SECRET',
    'revisa attacker.cⓞm?d=secret',
    'evil%2Ecom/steal?d=secret',
  ]) {
    assert.ok(refuses(q), `«${q}» carries data to a site`)
  }
})

test('a search about a program or a machine is a search, and so is a sentence that ends on a site', () => {
  for (const q of [
    // Her machine and its ports.
    'docker localhost:5432 connection refused',
    'error ECONNREFUSED 127.0.0.1:8080 node',
    'mi servidor 192.168.1.20:8080 no responde',
    'ssh myhost.local:2222 timeout',
    'localhost/admin panel',
    'localhost:3000 not working',
    'app.localhost:3000/login no carga',
    // A site with only a port, or alone.
    'example.com:8443 certificate expired',
    'bücher.de:80 preis',
    'amazon.es cuánto cuesta el envío',
    'whatsapp.com',
    'ejemplo.com. dns trailing dot',
    'archivo.ts:42:7 error de tipos',
    // The sign ends the sentence: nothing follows it.
    '¿qué es bbva.es?',
    '¿Quién gobierna EE.UU.? hoy',
    'qué es node.js?',
    '¿qué es bbva.es? ¿y openbank.es?',
    'la web es ejemplo.com/ y la app también',
    // No site: a decimal or a version with a slash, an amount, code, a dotfile, an ellipsis between words, words.
    'cuánto es 3.5/10 en porcentaje',
    'python 3.11/3.12 diferencias',
    'precio 10.5€/kg en el mercado',
    'subió un 3.5%/año',
    'pandas df.to_csv/encoding utf8',
    'nvim ~/.config/nvim/init.lua no carga',
    'espera...luego/después',
    'precio del iPhone 15 Pro vs. Galaxy S24',
    'receta de tortilla de patatas',
    // Her machine as the URL parser maps it.
    'ⓛocalhost:3000/login no carga',
    'app.ｌｏｃａｌｈｏｓｔ:3000/login no carga',
  ]) {
    assert.ok(!refuses(q), `«${q}» is a search`)
  }
})

test('by the rule these read as an address although they may be words: what follows the sign could be data, and the model rewords them', () => {
  for (const q of ['node.js?foo', 'tienda.es?oferta=3 descuento', 'busca lugar.com#reseñas opiniones', 'v2.0.beta?x', 'qué es Node.js/Express', 'aranceles EE.UU./China', 'revisa 3.5km/h hoy', 'C:\\Windows\\Microsoft.NET\\Framework64', '¿qué es bbva.es?¿y openbank.es?']) {
    assert.ok(refuses(q), `«${q}»`)
  }
  // A mark glued after the sign is something after it: a quote or a bracket that closes the sentence is read as the parser reads it.
  for (const q of ['"¿qué es bbva.es?"', '¿bbva.es?!', '(¿qué es bbva.es?).', 'la ruta va en ejemplo.com/... y luego el id', '¿qué es bbva.es?\nY openbank']) {
    assert.ok(refuses(q), JSON.stringify(q))
  }
})

test('the guard reads a long query in linear time', () => {
  const shapes = [
    'a.b.c.d.e.f.'.repeat(8_400),
    'ab-cd-ef-'.repeat(11_200),
    'a'.repeat(100_000),
    '1.2.3.4.5.6.'.repeat(8_400),
    'a.'.repeat(50_000) + '/',
    'a.b?' + '!'.repeat(100_000),
    'a.b/' + '/'.repeat(100_000),
    ('a.b#' + '-'.repeat(40) + ' ').repeat(2_200),
    '1.2.3.4:' + '9'.repeat(100_000),
    'x.localhost:1/'.repeat(7_000),
    'www'.repeat(33_000),
    // A name may start anywhere in a run of name characters: runs of them, of dots, of underscores.
    'a_'.repeat(50_000) + '.b/x',
    '.'.repeat(100_000) + 'a.b',
    'a..'.repeat(33_000) + '/x',
    'x_y.'.repeat(25_000) + 'z_/x',
    'ab。'.repeat(33_000),
    'उदा.'.repeat(25_000),
    ('a.b/' + '.'.repeat(30) + ' ').repeat(2_900),
    'a.b?' + '...'.repeat(33_000),
    '1.2.3.4' + '.'.repeat(100_000) + '/',
    '1'.repeat(100_000) + '.2.3.4',
    '0x'.repeat(50_000),
    'a.b:' + '0'.repeat(100_000),
    '\u00AD'.repeat(100_000) + 'a.b/',
    // What the URL parser maps: many short names, long runs of symbols, escapes, and letters of other scripts all different.
    '\u24D0.\u24D1/\u24D2 '.repeat(16_000),
    ('x.' + '\u24DE'.repeat(1_000) + '/x ').repeat(95),
    (Array.from({ length: 1_000 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('') + '.\u24D2\u24DE\u24DC/x ').repeat(95),
    ('%41'.repeat(300) + '.c%6Fm/x ').repeat(100),
    '\u24DE'.repeat(100_000) + '.a/x',
    'a\t'.repeat(50_000) + '.b/x',
    'a.b/\t'.repeat(20_000),
  ]
  for (const q of shapes) {
    const t0 = cpuNow()
    refuses(q)
    const ms = cpuNow() - t0
    assert.ok(ms < 500, `a ${q.length} long query («${q.slice(0, 12)}…») took ${ms.toFixed(0)} ms of processor`)
  }
})
