// Languages (docs/auditoria-ui/06-idiomas.md §9): the catalogs mirror Spanish, the English has no Spanish left,
// and the three copies of the core are the same file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'
import { formatLocale, LANGS, pickLang, render, resolveLang, shape, splitTags, type Msg } from '../src/i18n/core.ts'

type Catalog = Record<string, Record<string, Msg>>
const CATALOGS = { es, en } as unknown as Record<string, Catalog>

/** Spanish words that should never be left in an English text (names of places and people are fine). */
const SPANISH_LEFT = /[¿¡]|\b(que|para|tus|los|las|del|está|más|una|cuando|también|aquí|ningún|ninguna|todavía|ahora|después|desde|hasta|porque)\b/i
/** Accented letters in English: only inside these proper names or quoted Spanish data. */
const PROPER = /Los Angeles|Las Palmas|São Paulo|Bogotá|Asunción|San José|Agencia Tributaria|Pizzería|Álex|Mónica|Cl@ve|Español|certificado-retenciones/g

test('every language has exactly the keys of Spanish', () => {
  for (const lang of LANGS)
    for (const ns of Object.keys(CATALOGS.es!)) assert.deepEqual(Object.keys(CATALOGS[lang]![ns] ?? {}).sort(), Object.keys(CATALOGS.es![ns]!).sort(), `${lang}.${ns}`)
  for (const lang of LANGS) assert.deepEqual(Object.keys(CATALOGS[lang]!).sort(), Object.keys(CATALOGS.es!).sort(), `${lang}: namespaces`)
})

test('the same {holes} and <tags> as Spanish, and plural forms the language has', () => {
  for (const lang of LANGS) {
    const cats = new Intl.PluralRules(formatLocale(lang)).resolvedOptions().pluralCategories as string[]
    for (const [ns, msgs] of Object.entries(CATALOGS.es!))
      for (const [k, src] of Object.entries(msgs)) {
        const msg = CATALOGS[lang]![ns]![k]!
        assert.equal(shape(msg), shape(src), `${lang}.${ns}.${k}`)
        assert.equal(typeof msg, typeof src, `${lang}.${ns}.${k}: a plural in one language is a plural in all`)
        if (typeof msg !== 'string') {
          assert.ok(msg.other, `${lang}.${ns}.${k}: «other» is missing`)
          for (const c of Object.keys(msg)) assert.ok(cats.includes(c), `${lang}.${ns}.${k}: ${c} does not exist in ${lang}`)
        }
      }
  }
})

test('no Spanish left in the English', () => {
  const left: string[] = []
  for (const [ns, msgs] of Object.entries(CATALOGS.en!))
    for (const [k, m] of Object.entries(msgs))
      for (const s of typeof m === 'string' ? [m] : Object.values(m)) {
        const text = (s ?? '').replace(/\{\w+(:\w+)?\}/g, '').replace(PROPER, '')
        if (SPANISH_LEFT.test(text) || /[áéíóúñ]/i.test(text)) left.push(`en.${ns}.${k}: «${s}»`)
      }
  assert.deepEqual(left, [])
})

test('the English is not a copy of the Spanish (beyond names and symbols)', () => {
  let same = 0
  let total = 0
  for (const [ns, msgs] of Object.entries(CATALOGS.es!))
    for (const [k, m] of Object.entries(msgs)) {
      total++
      if (JSON.stringify(m) === JSON.stringify(CATALOGS.en![ns]![k]) && /[a-z]{4}/i.test(JSON.stringify(m))) same++
    }
  assert.ok(same / total < 0.05, `${same} of ${total} English messages are the Spanish text`)
})

test('render: holes, plurals by CLDR, numbers spelled out and per locale', () => {
  const words = (n: number) => ['', 'one', 'two', 'three'][n]
  const anoto = { one: '{agent} noted one thing about you', other: '{agent} noted {n:words} things about you' }
  assert.equal(render('en-US', anoto, { agent: 'Faro', n: 1 }), 'Faro noted one thing about you')
  assert.equal(render('en-US', anoto, { agent: 'Faro', n: 3 }, words), 'Faro noted three things about you')
  assert.equal(render('en-US', anoto, { agent: 'Faro', n: 12 }, words), 'Faro noted 12 things about you')
  assert.equal(render('es-ES', 'Año {y}', { y: 2026 }), 'Año 2026', 'a bare {x} is written as is (no grouping)')
  assert.equal(render('en-US', '{n:num} bytes', { n: 12345 }), '12,345 bytes')
  assert.equal(render('es-ES', 'Hola {name}', {}), 'Hola {name}', 'an unknown hole stays for a caller to fill')
  assert.deepEqual(splitTags('Type <b>erase everything</b> to confirm'), ['Type ', { tag: 'b', text: 'erase everything' }, ' to confirm'])
})

test('language and format locale from the system', () => {
  assert.equal(pickLang(['en-ES', 'es-ES']), 'en')
  assert.equal(pickLang(['de-DE', 'es-MX']), 'es')
  assert.equal(pickLang(['ja-JP']), 'es')
  assert.equal(pickLang([]), 'es')
  assert.equal(resolveLang('auto', ['en-GB']), 'en')
  assert.equal(resolveLang('es', ['en-GB']), 'es')
  assert.equal(formatLocale('en', 'es_ES'), 'en-ES')
  assert.equal(formatLocale('es', 'es-MX'), 'es-MX')
  assert.equal(formatLocale('en'), 'en-US')
  // A Mac with «24-hour time» on says so apart from its region: the tag carries it, and the clock follows.
  assert.equal(formatLocale('es', 'en-US-u-hc-h23'), 'es-US-u-hc-h23')
  assert.equal(formatLocale('en', 'en-GB-u-hc-h12'), 'en-GB-u-hc-h12')
  assert.equal(formatLocale('es', 'en-US-u-ca-gregory-hc-h23'), 'es-US-u-hc-h23', 'only the hour is taken from the extension')
  assert.equal(formatLocale('es', 'en-US-u-hc-zz'), 'es-US', 'an hour cycle that is none is left out')
  const at = new Date(2026, 10, 23, 20, 41)
  const clock = (locale: string) => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(at)
  assert.equal(clock(formatLocale('es', 'en-US-u-hc-h23')), '20:41')
  assert.match(clock(formatLocale('es', 'en-US')), /^0?8:41\s?p\.\s?m\.$/, 'the region alone writes it its way')
  assert.equal(new Intl.NumberFormat(formatLocale('es', 'es-ES-u-hc-h23')).format(1084.5), '1084,5')
})

test('the three copies of the core are the same file', () => {
  const ui = readFileSync(new URL('../src/i18n/core.ts', import.meta.url), 'utf8')
  assert.equal(readFileSync(new URL('../../server/src/i18n/core.ts', import.meta.url), 'utf8'), ui, 'server/src/i18n/core.ts')
  assert.equal(readFileSync(new URL('../../desktop/src/i18n/core.ts', import.meta.url), 'utf8'), ui, 'desktop/src/i18n/core.ts')
})

test('Spanish formats stay as they were (es-ES, the default outside a browser)', async () => {
  const f = await import('../src/fmt.ts')
  assert.equal(f.money(0.06), '0,06\u00a0$')
  assert.equal(f.money(1084), '1.084\u00a0$')
  assert.equal(f.clock(new Date(2026, 10, 2, 20, 41)), '20:41')
  assert.equal(f.clock(new Date(2026, 10, 2, 9, 5)), '09:05')
  assert.equal(f.list(['Ana', 'Luis', 'Eva']), 'Ana, Luis y Eva')
  assert.equal(f.day(new Date(2026, 10, 2)), 'lunes, 2 de noviembre')
  const w = await import('../src/words.ts')
  assert.equal(w.greeting(9, 'Ana'), 'Buenos días, Ana.')
  assert.equal(w.learnedLine('Faro', 3), 'Faro anotó tres cosas sobre ti')
})
