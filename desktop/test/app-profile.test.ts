import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configureAppProfile, hourCycleTag, serverPort } from '../src/app-profile.ts'

test('development selects its own data and port before a lock or database is opened (C033)', () => {
  const launch = (isPackaged: boolean) => {
    let name = '', data = '/fixture/Faro'
    configureAppProfile({ isPackaged, setName(n) { name = n }, getPath() { return '/fixture' }, setPath(_key, path) { data = path } })
    return { name, data, port: serverPort(isPackaged) }
  }
  assert.deepEqual(launch(false), { name: 'Faro Dev', data: '/fixture/Faro Dev', port: 47822 })
  assert.deepEqual(launch(true), { name: 'Faro', data: '/fixture/Faro', port: 47820 })
  assert.equal(serverPort(false, '51234'), 51234)
  assert.equal(serverPort(true, '51234'), 47820)
})


test('C033: the real startup language path follows the selected profile for reads and later writes', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { transformSync } = await import('esbuild')
  const { runInNewContext } = await import('node:vm')
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const prefix = main.slice(main.indexOf('// Her language before'), main.indexOf('/*\n * The packaged app starts'))
  for (const packaged of [false, true]) {
    let data = '/fixture/Faro', read = ''
    const context: any = {
      app: { isPackaged: packaged, setName() {}, getPath: (name: string) => name === 'appData' ? '/fixture' : data, setPath: (_: string, path: string) => { data = path } },
      configureAppProfile, join, readPlainFile: (path: string) => { read = path; return undefined },
      isLang: () => false, setLanguage() {}, pickLang: () => 'en', systemLanguages: () => ['en'], systemLocale: () => 'en-US',
    }
    runInNewContext(transformSync(prefix + '\nglobalThis.languageFile = LANG_FILE', { loader: 'ts' }).code, context)
    const expected = join('/fixture', packaged ? 'Faro' : 'Faro Dev', 'language.json')
    assert.equal(read, expected)
    assert.equal(context.languageFile, expected, 'followLanguage writes through this same constant')
  }
})


test('the Mac\'s «24-hour time» switch reaches the locale as an hour cycle; left alone, the region decides', () => {
  assert.equal(hourCycleTag(true, false), '-u-hc-h23')
  assert.equal(hourCycleTag(false, true), '-u-hc-h12')
  assert.equal(hourCycleTag(false, false), '')
  assert.equal(hourCycleTag(undefined, 1), '', 'only a real yes counts')
  // With it, a Spanish Faro on a Mac of the United States writes the hour as that Mac does.
  const at = new Date(2026, 10, 23, 20, 41)
  assert.equal(new Intl.DateTimeFormat(`es-US${hourCycleTag(true, false)}`, { hour: '2-digit', minute: '2-digit' }).format(at), '20:41')
})
