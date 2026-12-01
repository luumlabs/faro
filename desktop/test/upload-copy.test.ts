import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sealedCopy } from '../src/upload-copy.ts'

test('a page is handed only a copy the server made in the closed folder: never another path, a link or a second name', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-upload-copy-')))
  try {
    const id = '0f8c6a52-3b1e-4c7d-9a2f-5e6d7c8b9a01'
    const folder = join(dir, 'runtimes', 'subidas', id, '0')
    mkdirSync(folder, { recursive: true })
    const copy = join(folder, 'cv.pdf')
    writeFileSync(copy, 'pdf')
    assert.equal(sealedCopy(copy), true)

    // Anywhere else, even a real file: the box could still change it before Chromium reads it.
    writeFileSync(join(dir, 'faro.db'), 'secret')
    assert.equal(sealedCopy(join(dir, 'faro.db')), false)
    assert.equal(sealedCopy('runtimes/subidas/' + id + '/0/cv.pdf'), false)

    // A link where a copy should be, a second name of another file, or a copy reached through a linked folder.
    symlinkSync(join(dir, 'faro.db'), join(folder, 'enlace.pdf'))
    assert.equal(sealedCopy(join(folder, 'enlace.pdf')), false)
    linkSync(join(dir, 'faro.db'), join(folder, 'otro-nombre.pdf'))
    assert.equal(sealedCopy(join(folder, 'otro-nombre.pdf')), false)
    mkdirSync(join(dir, 'fuera', 'runtimes', 'subidas', id), { recursive: true })
    symlinkSync(folder, join(dir, 'fuera', 'runtimes', 'subidas', id, '0'))
    assert.equal(sealedCopy(join(dir, 'fuera', 'runtimes', 'subidas', id, '0', 'cv.pdf')), false)
    assert.equal(sealedCopy(join(folder, 'no-existe.pdf')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
