import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rememberNotNow, shouldAskToMove } from '../src/move-prompt.ts'

const root = mkdtempSync(join(tmpdir(), 'faro-move-'))
after(() => rmSync(root, { recursive: true, force: true }))

test('«Mover a Aplicaciones» is asked on a first launch by hand', () => {
  const dataDir = join(root, 'first')
  assert.equal(shouldAskToMove({ dataDir, version: '1.2.0', supervised: false }), true)
})

test('«Ahora no» is kept for that version only: later launches start without the question, the next version asks again', () => {
  const dataDir = join(root, 'declined')
  rememberNotNow(dataDir, '1.2.0')
  assert.equal(shouldAskToMove({ dataDir, version: '1.2.0', supervised: false }), false)
  assert.equal(shouldAskToMove({ dataDir, version: '1.3.0', supervised: false }), true)
})

test('a launch nobody asked for (the supervisor, the login item) never waits on the question', () => {
  const dataDir = join(root, 'supervised')
  assert.equal(shouldAskToMove({ dataDir, version: '1.2.0', supervised: true }), false)
})

test('a damaged answer, or a link put in its place, reads as never answered', () => {
  const dataDir = join(root, 'damaged')
  rememberNotNow(dataDir, '1.2.0')
  writeFileSync(join(dataDir, 'move-declined.json'), '{not json')
  assert.equal(shouldAskToMove({ dataDir, version: '1.2.0', supervised: false }), true)
  const victim = join(root, 'victim.json')
  writeFileSync(victim, JSON.stringify({ version: '1.2.0' }))
  rmSync(join(dataDir, 'move-declined.json'))
  symlinkSync(victim, join(dataDir, 'move-declined.json'))
  assert.equal(shouldAskToMove({ dataDir, version: '1.2.0', supervised: false }), true)
})
