import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { protectedPaths, realPath, within } from '../src/tools/seatbelt.ts'
import { uploadable } from '../src/tools/browser.ts'

/*
 * Protected folders are protected however their name is written (audit 2026-11-10, A3): the Mac's volumes ignore
 * letter case, so `~/.SSH/id` is `~/.ssh/id`. The checks compare text, so the path must first be the one the disk
 * gives (tools/seatbelt.ts realPath). What uses it: browser_upload (uploadable), shell_run's folder (tools/mac.ts)
 * and vault_import_file (which resolves with fs.promises.realpath, the same realpath(3)).
 */

function scene() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'faro-case-')))
  const home = join(root, 'home')
  const dataDir = join(root, 'data')
  for (const d of [join(home, '.ssh'), join(home, 'Library', 'Keychains'), dataDir]) mkdirSync(d, { recursive: true })
  writeFileSync(join(home, '.ssh', 'id_test'), 'llave-privada')
  writeFileSync(join(home, 'Library', 'Keychains', 'login.keychain-db'), 'llavero')
  writeFileSync(join(dataDir, 'faro.db'), 'secreto-de-faro')
  // A volume that tells `.SSH` from `.ssh` has no such folder: nothing to protect there, nothing to test.
  const insensitive = existsSync(join(home, '.SSH'))
  return { root, home, dataDir, insensitive, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('a protected folder written in another letter case is still protected', (t) => {
  const s = scene()
  try {
    if (!s.insensitive) return t.skip('este volumen distingue mayúsculas')
    const closed = protectedPaths(s.dataDir, s.home)
    const blocked = (path: string) => closed.some((p) => within(realPath(path), p))
    assert.ok(blocked(join(s.home, '.ssh', 'id_test')))
    assert.ok(blocked(join(s.home, '.SSH', 'id_test')), '.SSH is .ssh')
    assert.ok(blocked(join(s.home, 'LIBRARY', 'KEYCHAINS', 'login.keychain-db')), 'LIBRARY/KEYCHAINS is Library/Keychains')
    // The folder itself (shell_run's cwd), and a file that does not exist yet inside it.
    assert.ok(blocked(join(s.home, '.Ssh')))
    assert.ok(blocked(join(s.home, '.SSH', 'nuevo.txt')))
    assert.equal(realPath(join(s.home, '.SSH', 'id_test')), join(s.home, '.ssh', 'id_test'))
    // What is not protected stays open, whatever its case.
    assert.ok(!blocked(join(s.root, 'publico.txt')))
  } finally {
    s.cleanup()
  }
})

test('browser_upload refuses a private file named in another letter case', (t) => {
  const s = scene()
  const prev = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(s.root, 'Trabajo')
  try {
    if (!s.insensitive) return t.skip('este volumen distingue mayúsculas')
    mkdirSync(join(s.root, 'Trabajo', 'agt_web'), { recursive: true })
    assert.throws(() => uploadable('agt_web', s.dataDir, [join(s.dataDir, 'faro.db')]), /privada/)
    assert.throws(() => uploadable('agt_web', s.dataDir, [join(s.root, 'DATA', 'faro.db')]), /privada/)
    assert.throws(() => uploadable('agt_web', s.dataDir, [join(s.root, 'Data', 'FARO.DB')]), /privada/)
  } finally {
    if (prev === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = prev
    s.cleanup()
  }
})

test('browser_upload takes what she really posts (a video of some hundred MB) and refuses only what can be nothing but a mistake', () => {
  const s = scene()
  const prev = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(s.root, 'Trabajo')
  try {
    const work = join(s.root, 'Trabajo', 'agt_web')
    mkdirSync(work, { recursive: true })
    // Files with a size and no bytes on disk.
    const sized = (name: string, bytes: number) => {
      const path = join(work, name)
      writeFileSync(path, '')
      truncateSync(path, bytes)
      return path
    }
    // A reported case: a file over 50 MB was refused twice when Faro was asked to post it.
    assert.equal(uploadable('agt_web', s.dataDir, [sized('corto.mp4', 180 * 1024 * 1024)]).length, 1)
    assert.throws(() => uploadable('agt_web', s.dataDir, [sized('disco.img', 2 * 1024 ** 3 + 1)]), /disco\.img pesa más de 2 GB/)
  } finally {
    if (prev === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = prev
    s.cleanup()
  }
})
