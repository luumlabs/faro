import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Backups, listBackups } from '../src/services/backups.ts'
import { Db } from '../src/db.ts'

/*
 * The copy of faro.db is made, cleaned of incognito chats and compacted (VACUUM) without holding the server's thread:
 * a copy of a few hundred MB used to freeze streams, approvals and the bridge for seconds, 30 s after every forget or
 * deleted chat.
 */

test('compacting a large copy does not block the server\'s thread, and the copy still has no incognito chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-copia-'))
  const db = new Db(dir)
  try {
    db.insert('agents', { id: 'agt_1', name: 'Faro', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    db.insert('conversations', { id: 'c_keep', agent_id: 'agt_1', title: 'se queda', created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any)
    db.insert('conversations', { id: 'c_inc', agent_id: 'agt_1', title: 'incógnito', incognito: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any)
    // Many rows and an index, as the messages table is: what VACUUM has to rebuild. A third of the rows are gone.
    // Without syncing to the disk while it is built: the test is about the copy, not about filling the file.
    db.raw.exec(`PRAGMA synchronous = OFF;
      CREATE TABLE filler (id INTEGER PRIMARY KEY, k TEXT, x BLOB);
      CREATE INDEX filler_k ON filler(k);
      INSERT INTO filler (k, x) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 300000) SELECT hex(randomblob(8)), randomblob(120) FROM c;
      DELETE FROM filler WHERE id % 3 = 0;
      PRAGMA synchronous = NORMAL;`)
    // What compacting this same file holds a thread for, on this machine and under its load right now.
    const probe = join(dir, 'sonda.db')
    db.raw.prepare('VACUUM INTO ?').run(probe)
    const p = new DatabaseSync(probe)
    p.exec("PRAGMA secure_delete = ON; DELETE FROM conversations WHERE id = 'c_inc'; PRAGMA journal_mode = DELETE;")
    let t0 = Date.now()
    p.exec('VACUUM')
    const held = Date.now() - t0
    p.close()
    const backups = new Backups(db, dir)
    // The longest the thread went without answering a timer while the copy was made.
    let worst = 0
    let last = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      worst = Math.max(worst, now - last)
      last = now
    }, 5)
    t0 = Date.now()
    const file = await backups.backup('prueba')
    // A tick after the copy ends: a thread held until then shows its gap at that tick.
    await new Promise((r) => setTimeout(r, 30))
    clearInterval(timer)
    assert.ok(file, 'the copy was made')
    // A synchronous VACUUM of this copy holds the thread about `held` ms; a worker leaves it free.
    assert.ok(worst < Math.max(60, held / 2), `the thread was held ${worst} ms (compacting takes ${held} ms)`)
    const copy = new DatabaseSync(listBackups(dir)[0]!.file, { readOnly: true })
    assert.deepEqual((copy.prepare('SELECT id FROM conversations ORDER BY id').all() as any[]).map((r) => r.id), ['c_keep'])
    assert.ok(Number((copy.prepare('SELECT COUNT(*) AS n FROM filler').get() as any).n) === 200000)
    copy.close()
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the build makes the scrub worker as a file of its own and the Mac assembly carries it', async () => {
  const { readFileSync } = await import('node:fs')
  const build = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts.build as string
  assert.match(build, /src\/services\/backup-scrub\.ts/)
  const assemble = readFileSync(new URL('../../desktop/scripts/assemble-mac.sh', import.meta.url), 'utf8')
  assert.match(assemble, /cp "\$ROOT\/server\/dist\/backup-scrub\.js" "\$RES\/server\/dist\/"/)
})
