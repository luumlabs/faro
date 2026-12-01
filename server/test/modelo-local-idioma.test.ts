import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The model that runs on her Mac is named in her language: Ajustes › Modelo says «Local model · …» in English and
 * «Modelo local · …» in Spanish (ui/src/ajustes/logic.ts modelLine), as does every other place that names it.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { providerById } = await import('../src/providers/catalog.ts')
const { setLanguage } = await import('../src/i18n/index.ts')

const dir = mkdtempSync(join(tmpdir(), 'faro-modelo-local-'))
after(() => rmSync(dir, { recursive: true, force: true }))

test('the local model is «Local model» in English and «Modelo local» in Spanish, also in what the server sends', async () => {
  const app = new App({ dataDir: dir })
  const local = () => app.providers.list().find((p) => p.id === 'local')!
  try {
    setLanguage('en')
    try {
      assert.equal(providerById('local')!.label, 'Local model')
      assert.equal(local().label, 'Local model')
      assert.equal(JSON.parse(JSON.stringify(local())).label, 'Local model')
    } finally {
      setLanguage('auto')
    }
    assert.equal(providerById('local')!.label, 'Modelo local')
    assert.equal(local().label, 'Modelo local')
    // The brands stay their own names in every language.
    assert.equal(providerById('deepseek')!.label, 'DeepSeek')
    setLanguage('en')
    try {
      assert.equal(providerById('deepseek')!.label, 'DeepSeek')
    } finally {
      setLanguage('auto')
    }
  } finally {
    await app.stop().catch(() => undefined)
  }
})
