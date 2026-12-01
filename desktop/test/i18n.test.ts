// The Mac app's own words (menus, tray, dialogs, native notices) in each language (06-idiomas.md §9).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'
import { formatLocale, LANGS, shape, type Msg } from '../src/i18n/core.ts'
import { currentLang, setLanguage, t } from '../src/i18n/index.ts'

type Catalog = Record<string, Record<string, Msg>>
const CATALOGS = { es, en } as unknown as Record<string, Catalog>

test('every language has exactly the keys of Spanish, with the same holes and real plural forms', () => {
  for (const lang of LANGS) {
    assert.deepEqual(Object.keys(CATALOGS[lang]!).sort(), Object.keys(CATALOGS.es!).sort(), `${lang}: namespaces`)
    const cats = new Intl.PluralRules(formatLocale(lang)).resolvedOptions().pluralCategories as string[]
    for (const [ns, msgs] of Object.entries(CATALOGS.es!)) {
      assert.deepEqual(Object.keys(CATALOGS[lang]![ns]!).sort(), Object.keys(msgs).sort(), `${lang}.${ns}`)
      for (const [k, src] of Object.entries(msgs)) {
        const msg = CATALOGS[lang]![ns]![k]!
        assert.equal(shape(msg), shape(src), `${lang}.${ns}.${k}`)
        if (typeof msg !== 'string') for (const c of Object.keys(msg)) assert.ok(cats.includes(c), `${lang}.${ns}.${k}: ${c}`)
      }
    }
  }
})

test('no Spanish left in the English', () => {
  const left: string[] = []
  for (const [ns, msgs] of Object.entries(CATALOGS.en!))
    for (const [k, m] of Object.entries(msgs))
      for (const s of typeof m === 'string' ? [m] : Object.values(m)) if (/[¿¡áéíóúñ]|\b(que|para|tus|los|las|del|más|una)\b/i.test((s ?? '').replace(/\{\w+(:\w+)?\}/g, ''))) left.push(`en.${ns}.${k}: «${s}»`)
  assert.deepEqual(left, [])
})

test('no message names the iPhone alone: the app is on the iPad too', () => {
  const alone: string[] = []
  for (const lang of LANGS)
    for (const [ns, msgs] of Object.entries(CATALOGS[lang]!))
      for (const [k, m] of Object.entries(msgs))
        for (const s of typeof m === 'string' ? [m] : Object.values(m)) if (/iPhone/i.test(s ?? '') && !/iPad/.test(s ?? '')) alone.push(`${lang}.${ns}.${k}: «${s}»`)
  assert.deepEqual(alone, [])
})

test('the menu follows the language it is set to, and says whether it changed', () => {
  try {
    assert.equal(currentLang(), 'es')
    assert.equal(setLanguage('en', 'en-GB'), true)
    assert.equal(t('main.salirDeFaro'), 'Quit Faro')
    assert.equal(t('main.nCosasTeNecesitan', { n: 1 }), '1 thing needs you')
    assert.equal(t('main.nCosasTeNecesitan', { n: 3 }), '3 things need you')
    assert.equal(setLanguage('en'), false)
    assert.equal(setLanguage('es'), true)
    assert.equal(t('main.salirDeFaro'), 'Salir de Faro')
    assert.equal(t('noticesCore.masTarde'), 'Más tarde')
  } finally {
    setLanguage('es')
  }
})
