import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isFaroServer, newerDataFailure, pidFileText, readPidFile, RotatingLog, scrubOldLines } from '../src/server-files.ts'
import { NEWER_DATA_EXIT } from '../../shared/newer-data.ts'

/*
 * The server's files (src/server-files.ts): its log never grows without bound and survives being emptied by «Borrar
 * todo»; a stale pid is signalled only if it is still a Faro server (docs/jueces/20).
 */

const dir = mkdtempSync(join(tmpdir(), 'faro-logs-'))
after(() => rmSync(dir, { recursive: true, force: true }))

test('log: rotates past its cap, keeps only a couple of old files, and never exceeds the cap', () => {
  const path = join(dir, 'server.log')
  const log = new RotatingLog(path, 1000, 2)
  for (let i = 0; i < 100; i++) log.write(`línea ${i} ${'x'.repeat(40)}\n`)
  log.close()
  assert.ok(statSync(path).size <= 1000)
  assert.ok(existsSync(`${path}.1`) && existsSync(`${path}.2`))
  assert.equal(existsSync(`${path}.3`), false)
  assert.match(readFileSync(path, 'utf8'), /línea 99/)
})

test('log: emptied in place by «Borrar todo», it goes on appending from the start (no stale offset, no rotation)', () => {
  const path = join(dir, 'renderer.log')
  const log = new RotatingLog(path, 1000, 2)
  for (let i = 0; i < 15; i++) log.write(`${'y'.repeat(50)}\n`)
  truncateSync(path, 0)
  log.write('después\n')
  log.write('z'.repeat(300))
  log.close()
  assert.equal(readFileSync(path, 'utf8'), `después\n${'z'.repeat(300)}`)
  assert.equal(existsSync(`${path}.1`), false)
})

test('stale pid: signalled only when that pid still runs the Faro server', () => {
  const entry = '/Applications/Faro.app/Contents/Resources/server/dist/main.js'
  assert.deepEqual(readPidFile('4242'), { pid: 4242 })
  assert.deepEqual(readPidFile(pidFileText(4242, entry)), { pid: 4242, entry })
  assert.equal(readPidFile(''), undefined)
  assert.equal(readPidFile('1'), undefined, 'never launchd')
  assert.equal(readPidFile('{"pid":"x"}'), undefined)
  const ps = (cmds: Record<number, string>) => (pid: number) => cmds[pid]
  assert.equal(isFaroServer({ pid: 4242 }, entry, ps({ 4242: `/Applications/Faro.app/Contents/Resources/node/bin/node --disable-sigusr1 ${entry}` })), true)
  // After a reboot the old pid belongs to the person's editor: it is left alone.
  assert.equal(isFaroServer({ pid: 4242 }, entry, ps({ 4242: '/Applications/TextEdit.app/Contents/MacOS/TextEdit' })), false)
  assert.equal(isFaroServer({ pid: 4242 }, entry, ps({})), false, 'nothing runs with that pid')
  // Faro was moved: the recorded entry counts only if it is the same server file.
  const moved = '/Users/ana/Desktop/Faro.app/Contents/Resources/server/dist/main.js'
  assert.equal(isFaroServer({ pid: 7, entry: moved }, entry, ps({ 7: `node ${moved}` })), true)
  assert.equal(isFaroServer({ pid: 7, entry: '/usr/bin/vim' }, entry, ps({ 7: '/usr/bin/vim notas.txt' })), false, 'a forged pid file cannot name any process')
})

test('log: personal lines an older version left are rewritten once, the rest kept', () => {
  const path = join(dir, 'old.log')
  writeFileSync(path, '[faro] Faro escuchando\n[faro] reflection cnv_abc: dropped «vive en la calle X» (sin cita literal); «tiene asma» (sin cita literal)\n[faro] compacted cnv_abc up to seq 9\n')
  assert.equal(scrubOldLines(path), 1)
  const text = readFileSync(path, 'utf8')
  assert.doesNotMatch(text, /calle X|asma/)
  assert.match(text, /reflection cnv_abc: dropped \(borrado: contenía texto personal\)/)
  assert.match(text, /compacted cnv_abc/)
  assert.equal(scrubOldLines(join(dir, 'no-existe.log')), 0)
})

test('a server that exited because her data belongs to a newer Faro is a failure of its own, not a crash to retry (B057)', () => {
  const e = newerDataFailure(NEWER_DATA_EXIT, 'your data is from a newer Faro')
  assert.ok(e instanceof Error)
  assert.equal(e.message, 'your data is from a newer Faro')
  assert.equal(e.newerData, true, 'the failure dialog offers no way back to an even older version')
  for (const code of [0, 1, 137, null, undefined]) assert.equal(newerDataFailure(code, 'x'), undefined, `exit ${code} is an ordinary exit`)
})
