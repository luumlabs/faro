import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pageMenu } from '../src/page-menu.ts'

/*
 * The context menu the page asks the Mac to draw over a card or selected words (desktop/src/page-menu.ts): only a
 * short list of plain ids and short labels gets drawn, and the main process answers which one she chose, nothing more.
 */

test('a menu is a short list of lines, each an id of plain letters and a short label, or a separator', () => {
  assert.deepEqual(pageMenu([{ id: 'm-read', label: 'Leer' }, { separator: true }, { id: 'm-copy', label: 'Copiar el enlace' }]), [{ id: 'm-read', label: 'Leer' }, { separator: true }, { id: 'm-copy', label: 'Copiar el enlace' }])
  // Separators never pile up nor hang at the ends.
  assert.deepEqual(pageMenu([{ separator: true }, { id: 'a', label: 'A' }, { separator: true }, { separator: true }, { id: 'b', label: 'B' }, { separator: true }]), [{ id: 'a', label: 'A' }, { separator: true }, { id: 'b', label: 'B' }])
  // Marks that turn text around are spaces; the label is trimmed.
  assert.deepEqual(pageMenu([{ id: 'a', label: ' Le\u202Eer ' }]), [{ id: 'a', label: 'Le er' }])
})

test('anything else draws nothing', () => {
  for (const bad of [
    undefined,
    'Leer',
    [],
    [{ separator: true }],
    Array.from({ length: 13 }, (_, i) => ({ id: `a${'b'.repeat(i)}`, label: 'x' })),
    [{ id: 'Leer', label: 'Leer' }],
    [{ id: 'm_read', label: 'Leer' }],
    [{ id: 'x'.repeat(25), label: 'Leer' }],
    [{ id: 'a', label: 'x'.repeat(61) }],
    [{ id: 'a', label: '   ' }],
    [{ id: 'a', label: 7 }],
    [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }],
    [null],
    [['a', 'A']],
  ])
    assert.equal(pageMenu(bad), undefined, JSON.stringify(bad))
})

test('the door draws the checked menu over the window that asked and only answers which line she chose', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const at = main.indexOf("ipcMain.handle('faro:menu'")
  assert.ok(at > 0)
  const door = main.slice(at, main.indexOf('\n  })\n', at))
  assert.match(door, /if \(!isFaroPage\(e\)\) throw/)
  assert.match(door, /const items = pageMenu\(raw\)/)
  assert.match(door, /BrowserWindow\.fromWebContents\(e\.sender\)/)
  // Every line only says its id back: no role, no action of the system's, nothing that runs.
  assert.doesNotMatch(door, /role:|shell\.|exec|spawn|webContents\.(send|executeJavaScript)/)
  const preload = readFileSync(new URL('../src/preload.ts', import.meta.url), 'utf8')
  assert.match(preload, /menu: \(items: unknown\) => ipcRenderer\.invoke\('faro:menu', items\)/)
})
