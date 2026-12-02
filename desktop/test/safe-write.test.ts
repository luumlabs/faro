import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendFileNoFollow, readPlainFile, readPlainPieces, writeFileReplacing } from '../src/safe-write.ts'
import { RotatingLog, scrubOldLines } from '../src/server-files.ts'
import { markRefused, markStayRunning } from '../src/stay-running.ts'

/*
 * The main process writes Faro's files in the data folder outside every box, and the terminal's box in «Automático»
 * may write in that folder: it can put a link (or a pipe) where one of those files goes. Nothing the main process
 * writes may land on what the link points to (faro.db, secrets.enc, her Keychain), and nothing may hang on a pipe.
 */

function place() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-safe-write-'))
  const victim = join(dir, 'faro.db')
  writeFileSync(victim, 'her database')
  return { dir, victim, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('a whole file replaces a link put in its place, and leaves what it pointed to alone', () => {
  const p = place()
  try {
    const file = join(p.dir, 'notices-shown.json')
    symlinkSync(p.victim, file)
    writeFileReplacing(file, '["x"]')
    assert.equal(readFileSync(p.victim, 'utf8'), 'her database')
    assert.equal(lstatSync(file).isSymbolicLink(), false)
    assert.equal(readFileSync(file, 'utf8'), '["x"]')
    // The mode asked for, and nothing left beside it.
    writeFileReplacing(file, 'y', 0o600)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(p.dir).sort(), ['faro.db', 'notices-shown.json'])
  } finally {
    p.done()
  }
})

test('an append never goes through a link, never waits on a pipe, and refuses a folder', () => {
  const p = place()
  try {
    const log = join(p.dir, 'server.log')
    symlinkSync(p.victim, log)
    appendFileNoFollow(log, 'a line\n')
    appendFileNoFollow(log, 'another\n')
    assert.equal(readFileSync(p.victim, 'utf8'), 'her database')
    assert.equal(readFileSync(log, 'utf8'), 'a line\nanother\n')
    // A pipe nobody reads: opening it to write would wait forever.
    const pipe = join(p.dir, 'quit.log')
    execFileSync('/usr/bin/mkfifo', [pipe])
    appendFileNoFollow(pipe, 'quit\n')
    assert.equal(readFileSync(pipe, 'utf8'), 'quit\n')
    const folder = join(p.dir, 'launch.log')
    mkdirSync(folder)
    assert.throws(() => appendFileNoFollow(folder, 'x'))
  } finally {
    p.done()
  }
})

test('a link is not read as if it were the file', () => {
  const p = place()
  try {
    const file = join(p.dir, 'window.json')
    symlinkSync(p.victim, file)
    assert.equal(readPlainFile(file), undefined)
    assert.equal(readPlainFile(join(p.dir, 'missing')), undefined)
    assert.equal(readPlainFile(p.victim), 'her database')
  } finally {
    p.done()
  }
})

test('a file read in pieces: all of it, in order; nothing through a link, from a folder, a pipe, or past its limit', async () => {
  const p = place()
  try {
    const pieces = async (file: string, piece?: number, max?: number) => {
      const got: string[] = []
      for await (const b of readPlainPieces(file, piece, max)) got.push(b.toString('latin1'))
      return got
    }
    const file = join(p.dir, 'store.log')
    writeFileSync(file, 'abcdefghij')
    assert.deepEqual(await pieces(file, 4), ['abcd', 'efgh', 'ij'])
    assert.deepEqual(await pieces(file, 4, 9), [], 'over its limit: nothing')
    assert.deepEqual(await pieces(join(p.dir, 'missing')), [])
    symlinkSync(p.victim, join(p.dir, 'link'))
    assert.deepEqual(await pieces(join(p.dir, 'link')), [])
    mkdirSync(join(p.dir, 'folder'))
    assert.deepEqual(await pieces(join(p.dir, 'folder')), [])
    // A pipe nobody writes to: in a child with a time limit, so a read that waits ends in red instead of hanging.
    execFileSync('/usr/bin/mkfifo', [join(p.dir, 'pipe')])
    const code = `const { readPlainPieces } = await import(${JSON.stringify(new URL('../src/safe-write.ts', import.meta.url).href)}); let n = 0; for await (const _ of readPlainPieces(${JSON.stringify(join(p.dir, 'pipe'))})) n++; console.log(n)`
    assert.equal(execFileSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' }).trim(), '0')
  } finally {
    p.done()
  }
})

test("the server's log: a link put in its place is neither written through nor rewritten into the log", () => {
  const p = place()
  try {
    const log = join(p.dir, 'server.log')
    // What the old-lines rewrite would change, in what the link points to.
    writeFileSync(p.victim, '[faro] reflection a1: dropped «something of hers»\n')
    symlinkSync(p.victim, log)
    assert.equal(scrubOldLines(log), 0)
    assert.equal(readFileSync(p.victim, 'utf8'), '[faro] reflection a1: dropped «something of hers»\n')
    const r = new RotatingLog(log, 1024)
    r.write('[desktop] up\n')
    r.close()
    assert.equal(readFileSync(p.victim, 'utf8'), '[faro] reflection a1: dropped «something of hers»\n')
    assert.equal(readFileSync(log, 'utf8'), '[desktop] up\n')
  } finally {
    p.done()
  }
})

test('the stay-running marker and the refusal record replace a link instead of writing through it', () => {
  const p = place()
  try {
    symlinkSync(p.victim, join(p.dir, 'stay-running'))
    assert.ok(markStayRunning(p.dir, 4242))
    assert.equal(readFileSync(p.victim, 'utf8'), 'her database')
    assert.equal(JSON.parse(readFileSync(join(p.dir, 'stay-running'), 'utf8')).pid, 4242)
    for (const name of readdirSync(p.dir)) if (name !== 'faro.db') rmSync(join(p.dir, name), { force: true })
    const names = new Set(readdirSync(p.dir))
    markRefused(p.dir, 1, 4242)
    const made = readdirSync(p.dir).filter((n) => !names.has(n))
    assert.equal(made.length, 1)
    rmSync(join(p.dir, made[0]!))
    symlinkSync(p.victim, join(p.dir, made[0]!))
    assert.equal(markRefused(p.dir, 1, 4242), true)
    assert.equal(readFileSync(p.victim, 'utf8'), 'her database')
    assert.equal(lstatSync(join(p.dir, made[0]!)).isSymbolicLink(), false)
  } finally {
    p.done()
  }
})
