import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/*
 * A database written by a newer Faro is never opened by an older one (third audit, B057): an update that is undone, by
 * hand with «Volver» or by the update helper after a start that failed, hands the old build a schema it does not know.
 * It leaves the data as it was and says so; the desktop does not try again (desktop/test/server-files.test.ts).
 */

process.env.FARO_SECRETS = 'file'

const { Db, MIGRATIONS, NewerDatabase } = await import('../src/db.ts')

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-new-'))
  dirs.push(d)
  return d
}
const backupsOf = (dir: string) => (existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')) : [])

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

function newerDatabase(): string {
  const dir = tmp()
  const db = new Db(dir)
  db.run('UPDATE schema_version SET version = ?', MIGRATIONS.length + 1)
  db.close()
  return dir
}

test('a database written by a newer Faro is not opened, nor changed, nor copied by an older one', () => {
  const dir = newerDatabase()
  const before = sha(join(dir, 'faro.db'))
  assert.throws(() => new Db(dir), (e: unknown) => e instanceof NewerDatabase && e.found === MIGRATIONS.length + 1 && e.known === MIGRATIONS.length)
  assert.equal(sha(join(dir, 'faro.db')), before, 'faro.db is byte for byte what it was')
  assert.deepEqual(backupsOf(dir), [], 'no copy or migration ran')
  const raw = new DatabaseSync(join(dir, 'faro.db'), { readOnly: true })
  assert.equal(Number((raw.prepare('SELECT version FROM schema_version').get() as any).version), MIGRATIONS.length + 1)
  raw.close()
})

test('the server process of an older build exits with the newer-data code and leaves the data as it was', () => {
  const dir = newerDatabase()
  const before = sha(join(dir, 'faro.db'))
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, FARO_DATA_DIR: dir, FARO_SECRETS: 'file', FARO_PORT: '0' }
  const r = spawnSync(process.execPath, [new URL('../src/main.ts', import.meta.url).pathname], { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.status, 78, `exit code (stderr: ${r.stderr})`)
  assert.match(r.stdout + r.stderr, /los guardó una versión más nueva/)
  assert.equal(sha(join(dir, 'faro.db')), before)
  assert.deepEqual(backupsOf(dir), [])
})

test('a database at the schema this build knows opens as always', () => {
  const dir = tmp()
  new Db(dir).close()
  const db = new Db(dir)
  assert.equal(Number(db.get<{ version: number }>('SELECT version FROM schema_version')!.version), MIGRATIONS.length)
  db.close()
})
