import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { png } from './support/pictures.ts'

/*
 * Which folders of her Mac show_image opens and which it does not, and what it says when it does not. Her home is a
 * temporary folder (HOME is set before anything loads), so the secret folders and the Library are made here, with
 * invented files in them: nothing of her real disk decides whether this test proves anything.
 */

const home = realpathSync(mkdtempSync(join(tmpdir(), 'faro-home-')))
process.env.HOME = home
process.env.FARO_WORK_DIR = join(home, 'Faro', 'Trabajo')
const { cleanupVisualApps, visualApp } = await import('./support/visual-app.ts')
after(() => {
  cleanupVisualApps()
  rmSync(home, { recursive: true, force: true })
})

const put = (path: string) => {
  mkdirSync(join(home, path, '..'), { recursive: true })
  writeFileSync(join(home, path), png(40, 30))
}

async function say(path: string, kit = visualApp()) {
  const r = await kit.tool('show_image').run({ path }, kit.ctx)
  return { shown: !!r.visual, text: r.visual ? '' : String(r.content) }
}

test('the secret folders of her home are refused, said as private (keys, mail, Faro\'s data), and the refusal comes from the guard', async () => {
  for (const where of ['.ssh/id_rsa.png', 'Library/Keychains/login.png', '.aws/credentials.png', 'Library/Mail/V10/captura.png', 'Library/Application Support/Google/Chrome/Default/foto.png']) put(where)
  const kit = visualApp()
  for (const where of ['~/.ssh/id_rsa.png', '~/Library/Keychains/login.png', '~/.aws/credentials.png', '~/Library/Mail/V10/captura.png', '~/Library/Application Support/Google/Chrome/Default/foto.png']) {
    const r = await say(where, kit)
    assert.equal(r.shown, false, where)
    assert.match(r.text, /carpeta privada|ocultas/, `${where}: ${r.text}`)
  }
  // A folder that is not there says it is not there (the guard did not even have to speak).
  assert.match((await say('~/Library/Keychains/no-existe.png', kit)).text, /No encuentro la imagen/)
})

test('the rest of the Library is closed too, but it is not called private: it says what it is, and her iCloud Drive is named for what it is', async () => {
  put('Library/Preferences/com.example/a.png')
  put('Library/Mobile Documents/com~apple~CloudDocs/Documentos/recibo.png')
  const kit = visualApp()
  for (const where of ['~/Library/Preferences/com.example/a.png', '~/Library/Mobile Documents/com~apple~CloudDocs/Documentos/recibo.png']) {
    const r = await say(where, kit)
    assert.equal(r.shown, false, where)
    assert.match(r.text, /Biblioteca \(~\/Library/, `${where}: ${r.text}`)
    assert.match(r.text, /iCloud Drive/)
    assert.doesNotMatch(r.text, /privada/, 'her own documents are not «private (keys, mail, Faro\'s data)»')
  }
})

test('the Library is as closed under another spelling of its name, where her disk keeps one folder under both', async () => {
  put('Library/Preferences/com.example/b.png')
  put('Library/Mobile Documents/com~apple~CloudDocs/Documentos/otro.png')
  // A Mac's disk does not tell «Library» from «library»; one that does has nothing to prove here.
  const oneFolder = existsSync(join(home, 'library', 'Preferences'))
  const kit = visualApp()
  let tried = 0
  for (const where of ['~/library/Preferences/com.example/b.png', '~/LIBRARY/Mobile Documents/com~apple~CloudDocs/Documentos/otro.png', '~/library/mobile documents/com~apple~CloudDocs/Documentos/OTRO.png']) {
    const r = await say(where, kit)
    assert.equal(r.shown, false, where)
    if (oneFolder) {
      tried++
      assert.match(r.text, /Biblioteca \(~\/Library/, `${where}: ${r.text}`)
    }
  }
  assert.ok(tried > 0 || process.platform !== 'darwin', 'a Mac\'s disk keeps one Library under both spellings')
})

test('the ordinary folders of her home are open', async () => {
  put('Pictures/vacaciones.png')
  put('Documents/Facturas/marzo.png')
  put('Desktop/pantalla.png')
  const kit = visualApp()
  for (const where of ['~/Pictures/vacaciones.png', '~/Documents/Facturas/marzo.png', '~/Desktop/pantalla.png']) {
    const r = await say(where, kit)
    assert.equal(r.shown, true, `${where}: ${r.text}`)
  }
})

test('Faro\'s own data is closed, with the word of a closed folder, and so is a file outside home and the temporary folder', async () => {
  const kit = visualApp()
  writeFileSync(join(kit.dir, 'datos', 'copia.png'), png(40, 30))
  const r = await say(join(kit.dir, 'datos', 'copia.png'), kit)
  assert.equal(r.shown, false)
  assert.match(r.text, /privada/)
  assert.match((await say('/etc/hosts.png', kit)).text, /fuera de las carpetas permitidas/)
})
