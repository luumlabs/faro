// The interface in English (FARO_LANG=en before anything loads: the language is fixed when the modules evaluate,
// as it is in the app, where a change reloads the page).
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.FARO_LANG = 'en'

test('formats follow the language: $0.06 · 8:41 PM · Ana, Luis, and Eva', async () => {
  const f = await import('../src/fmt.ts')
  assert.equal(f.currentLocale(), 'en-US')
  assert.equal(f.money(0.06), '$0.06')
  assert.equal(f.money(1084), '$1,084')
  assert.equal(f.money(0.003), '$0.003')
  assert.equal(f.clock(new Date(2026, 10, 2, 20, 41)), '8:41 PM')
  assert.equal(f.day(new Date(2026, 10, 2)), 'Monday, November 2')
  const year = new Date().getFullYear()
  assert.equal(f.dayShort(new Date(year, 10, 2)), 'Nov 2')
  assert.equal(f.dayShort(new Date(year - 1, 10, 2)), `Nov 2, ${year - 1}`)
  assert.equal(f.list(['Ana', 'Luis', 'Eva']), 'Ana, Luis, and Eva')
  assert.equal(f.ago(new Date()), 'now')
  assert.equal(f.ago(new Date(Date.now() - 5 * 60_000)), '5 min ago')
})

test('the words of the surface, in English', async () => {
  const w = await import('../src/words.ts')
  assert.equal(w.greeting(9, 'Ana'), 'Good morning, Ana.')
  assert.equal(w.greeting(22), 'Good evening.')
  assert.equal(w.PLACES.bitacora, 'Logbook')
  assert.equal(w.learnedLine('Faro', 1), 'Faro noted one thing about you')
  assert.equal(w.learnedLine('Faro', 3), 'Faro noted three things about you')
  assert.deepEqual(
    w.doneParts([{ kind: 'memory', n: 5 }, { kind: 'image', n: 1 }]).map((p) => `${p.verb} ${p.noun}`),
    ['learned five things about you', 'made you an image'],
  )
  assert.equal(w.scrubTitle('', new Date(2026, 10, 2, 20, 30)), 'Conversation at 8:30 PM')
})

test('t(): her language, Spanish for a key with no translation, plurals by count', async () => {
  const { t, lang } = await import('../src/i18n/index.ts')
  assert.equal(lang, 'en')
  // The new interface's own words, and a sentence with a hole.
  assert.equal(t('ui.bitacora'), 'Logbook')
  assert.equal(t('ui.tePregunto'), 'I’m asking you')
  assert.equal(t('ui.enMin', { n: 12 }), 'in 12 min')
  assert.equal(t('ui.necesitaTuPermiso', { name: 'Faro' }), 'Faro needs your permission')
  assert.equal(t('approvalCard.siEnvialo'), 'Yes, send it')
})

test('the tunnel timeout is said in the interface language, not in Spanish', async () => {
  const { t } = await import('../src/i18n/index.ts')
  assert.equal(t('platform.tunelNoRespondio'), 'The tunnel to the Mac did not respond')
})

test('platform.ts says the tunnel timeout through the catalog', async () => {
  const { readFileSync } = await import('node:fs')
  const code = readFileSync(new URL('../src/api/platform.ts', import.meta.url), 'utf8')
  assert.match(code, /new Error\(tx\('platform\.tunelNoRespondio'\)\)/)
  assert.doesNotMatch(code, /new Error\('El túnel/)
})
