import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/*
 * The copies of faro.db and what a restore brings back (third audit, front «copias»): a copy is checked before it takes
 * a place, what a quit left half made is swept, copies dated in the future do not rule the rotation, payments made after
 * a restored copy are read back from the damaged file, and a database written by a newer Faro is never opened by an
 * older one. Every database lives in a temp folder; nothing here touches the person's data.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Db } = await import('../src/db.ts')
const { Backups, listBackups, snapshotSync, sweepLeftovers } = await import('../src/services/backups.ts')

const dirs: string[] = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'faro-cop-'))
  dirs.push(d)
  return d
}
const backupsOf = (dir: string) => (existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')) : [])
const copies = (dir: string) => listBackups(dir).map((b) => b.name)

/** A table with enough rows to fill leaf pages of its own, written to the file (checkpointed): its root page. */
function addFiller(db: InstanceType<typeof Db>, rows = 3000): number {
  db.raw.exec(`CREATE TABLE filler (id INTEGER PRIMARY KEY, x BLOB);
    INSERT INTO filler (x) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${rows}) SELECT randomblob(150) FROM c;
    PRAGMA wal_checkpoint(TRUNCATE);`)
  return Number((db.raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'filler'").get() as any).rootpage)
}

/** Overwrites the first leaf page of the filler table with garbage: quick_check fails, the other tables stay readable. */
function damageLeaf(dir: string, root: number) {
  const file = join(dir, 'faro.db')
  const pageSize = 4096
  const bytes = readFileSync(file)
  let leaf = 0
  for (let p = root + 1; p * pageSize <= bytes.length; p++) {
    if (bytes[(p - 1) * pageSize] === 0x0d) {
      leaf = p
      break
    }
  }
  assert.ok(leaf, 'a leaf page of the filler table was found')
  const fd = openSync(file, 'r+')
  writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (leaf - 1) * pageSize)
  closeSync(fd)
}

// ── B008 / B054: a copy that is not good never replaces the good ones ───────────────────────────────────────────

test('a page of the running faro.db goes bad: the copy of it is thrown away, the good copies stay, the debt stays owed and she is told once', async () => {
  const dir = tmp()
  const app = new App({ dataDir: dir, realMac: false })
  try {
    const good = (await app.backups.backup('buena'))!
    assert.ok(good)
    const root = addFiller(app.db)
    damageLeaf(dir, root)
    // The running connection must read the file again (its page cache would still hold the good page).
    app.db.raw.exec('PRAGMA shrink_memory')
    // She deletes something: the copies that hold it are owed a refresh.
    app.backups.refreshSoon(3_600_000)
    assert.equal(app.backups.owes(), true)
    await app.backups.refresh()
    assert.deepEqual(copies(dir), [good.split('/').pop()], 'the good copy was not replaced by the bad one')
    assert.equal(app.backups.owes(), true, 'the deletion is still owed to the copies')
    assert.deepEqual(backupsOf(dir).filter((n) => n.startsWith('.')), [], 'the bad copy left nothing behind')
    // And the daily path does the same.
    await app.backups.backup('diaria')
    assert.deepEqual(copies(dir), [good.split('/').pop()])
    const told = app.notifications.list().filter((n) => n.title === 'No he renovado las copias de tus datos')
    assert.equal(told.length, 1, 'she is told once, not at every try')
  } finally {
    app.backups.stop()
    // The damaged page is in the file; the handle is released without a checkpoint through it.
    try {
      app.db.close()
    } catch {}
  }
})

test('with four good copies, a copy made of a damaged page prunes none of them', async () => {
  const dir = tmp()
  const db = new Db(dir)
  const backups = new Backups(db, dir)
  try {
    for (let i = 0; i < 4; i++) assert.ok(await backups.backup(`b${i}`))
    const before = copies(dir)
    assert.equal(before.length, 4)
    const root = addFiller(db)
    damageLeaf(dir, root)
    db.raw.exec('PRAGMA shrink_memory')
    for (let i = 0; i < 3; i++) assert.equal(await backups.backup('mala'), undefined)
    assert.deepEqual(copies(dir), before)
  } finally {
    backups.stop()
    try {
      db.close()
    } catch {}
  }
})

// ── B009 / B023 / B111: what a quit leaves half made ────────────────────────────────────────────────────────────

test('a start sweeps what a quit left: the .tmp of a cut copy, orphan sidecars and a cut recovery, and keeps every real copy', () => {
  const dir = tmp()
  const db0 = new Db(dir)
  db0.close()
  const bdir = join(dir, 'backups')
  mkdirSync(bdir, { recursive: true })
  const real = 'faro-2026-01-01T00-00-00-000Z-diaria.db'
  for (const n of [real, `${real}-journal`, '.faro-2026-01-02T00-00-00-000Z-diaria.db.tmp', '.faro-2026-01-02T00-00-00-000Z-diaria.db.tmp-journal', '.faro-2026-01-02T00-00-00-000Z-diaria.db.tmp-wal', 'faro-2026-01-03T00-00-00-000Z-antes-v9.db-journal']) writeFileSync(join(bdir, n), 'x')
  writeFileSync(join(dir, 'faro.db.restoring'), 'x')
  writeFileSync(join(dir, 'faro.db.restoring-journal'), 'x')
  const db = new Db(dir)
  try {
    assert.deepEqual(readdirSync(bdir).sort(), [real, `${real}-journal`].sort(), 'only the real copy and its own sidecar remain')
    assert.equal(existsSync(join(dir, 'faro.db.restoring')), false)
    assert.equal(existsSync(join(dir, 'faro.db.restoring-journal')), false)
  } finally {
    db.close()
  }
})

test('sweepLeftovers does nothing where there are no copies yet', () => {
  const dir = tmp()
  sweepLeftovers(dir)
  assert.equal(existsSync(join(dir, 'backups')), false, 'it does not create the folder')
})

test('«Borrar todo» also removes the faro.db.restoring of a cut recovery, outside the backups folder', () => {
  const dir = tmp()
  const db = new Db(dir)
  try {
    writeFileSync(join(dir, 'faro.db.restoring'), 'a whole copy of faro.db')
    new Backups(db, dir).eraseAll()
    assert.equal(existsSync(join(dir, 'faro.db.restoring')), false)
  } finally {
    db.close()
  }
})

test('quitting waits for the copy being made, so it ends scrubbed and in its place', async () => {
  const dir = tmp()
  const db = new Db(dir)
  const backups = new Backups(db, dir)
  try {
    const run = backups.backup('al-cerrar')
    await backups.stop()
    // Already whole when stop() returns: the caller closes the database right after.
    assert.equal(copies(dir).length, 1, 'the copy is in its place before the quit goes on')
    assert.deepEqual(backupsOf(dir).filter((n) => n.startsWith('.')), [])
    assert.ok(await run, 'it was finished, not cut')
  } finally {
    db.close()
  }
})

test('quitting cuts a copy that would take longer than it waits, and removes its files', async () => {
  const dir = tmp()
  const db = new Db(dir)
  const backups = new Backups(db, dir)
  try {
    // Large enough that the copy is still being made when the wait is over.
    db.raw.exec(`PRAGMA synchronous = OFF;
      CREATE TABLE filler (id INTEGER PRIMARY KEY, k TEXT, x BLOB);
      INSERT INTO filler (k, x) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 150000) SELECT hex(randomblob(8)), randomblob(120) FROM c;
      PRAGMA synchronous = NORMAL;`)
    const run = backups.backup('al-cerrar')
    await backups.stop(1)
    assert.equal(await run, undefined, 'the copy was cut')
    assert.deepEqual(backupsOf(dir).filter((n) => n.startsWith('.')), [], 'nothing is left of it')
    assert.deepEqual(copies(dir), [])
  } finally {
    db.close()
  }
})

test('the copy made before migrations is built under a dot name and takes its own only when it is whole', () => {
  const dir = tmp()
  const db = new Db(dir)
  try {
    const real = db.raw
    const targets: string[] = []
    const spy = {
      prepare: (sql: string) => ({
        run: (target: string) => {
          if (/VACUUM INTO/.test(sql)) targets.push(target)
          return real.prepare(sql).run(target)
        },
      }),
    } as unknown as DatabaseSync
    const file = snapshotSync(spy, dir, 'antes-v9')
    assert.ok(file && /antes-v9\.db$/.test(file))
    assert.equal(targets.length, 1)
    assert.match(targets[0]!.split('/').pop()!, /^\.faro-.*antes-v9\.db\.tmp$/, 'written to a name that is not a copy')
    assert.deepEqual(copies(dir), [file.split('/').pop()])
    assert.deepEqual(backupsOf(dir).filter((n) => n.startsWith('.')), [])
  } finally {
    db.close()
  }
})

test('a copy before migrations that does not pass the check is thrown away, not kept as a copy', () => {
  const dir = tmp()
  const raw = new DatabaseSync(':memory:')
  // No schema_version table: not a Faro database, so the copy of it is not a usable one.
  raw.exec('CREATE TABLE t (a)')
  assert.equal(snapshotSync(raw, dir, 'antes-v9'), undefined)
  assert.deepEqual(backupsOf(dir), [])
  raw.close()
})

// ── B090: dates in the future ───────────────────────────────────────────────────────────────────────────────────

test('copies dated in the future (a clock that was ahead) do not stall the daily copy nor get a new copy pruned', async () => {
  const dir = tmp()
  const db = new Db(dir)
  const backups = new Backups(db, dir)
  try {
    const old = []
    for (let i = 0; i < 4; i++) old.push((await backups.backup(`vieja${i}`))!)
    const day = 24 * 3_600_000
    old.forEach((f, i) => {
      const t = new Date(Date.now() + (6 + i) * day)
      utimesSync(f, t, t)
    })
    // Newest by date is five days ahead: the daily copy is made all the same.
    const made = await backups.maybeDaily(false)
    assert.ok(made, 'a daily copy was made')
    assert.ok(copies(dir).includes(made.split('/').pop()!), 'and it is still there after the rotation')
    assert.equal(copies(dir).length, 4)
    assert.equal(listBackups(dir)[0]!.file, made, 'the new copy is the newest, whatever the old dates say')
    // And once it is the newest, the day rule is back: not another one within the day.
    assert.equal(await backups.maybeDaily(false), undefined)
  } finally {
    backups.stop()
    db.close()
  }
})

// ── B044: payments made after the restored copy ─────────────────────────────────────────────────────────────────

test('a restore reads the payments made after the copy back from the damaged file: the limits and the repeated-payment check still count them', async () => {
  const dir = tmp()
  const first = new App({ dataDir: dir, realMac: false })
  const agent = { id: 'agt_pago' }
  assert.ok(await first.backups.backup())
  // After the copy: a payment that went out, and what a model call cost.
  const input = { agentId: agent.id, conversationId: 'c_pay', approvalId: null, ruleId: null, merchant: 'Tienda', domain: 'tienda.example', amountCents: 9000, currency: 'EUR', description: 'cena', vaultItem: null, intentId: 'orden-1' }
  const entry = first.vault.authorize(input)
  first.db.run("UPDATE ledger SET status = 'submitted', rule_id = 'rule_pay' WHERE id = ?", entry.id)
  first.db.insert('model_spend', { id: 'sp_1', created_at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), month: new Date().toISOString().slice(0, 7), agent_id: agent.id, provider: 'p', model: 'm', state: 'settled', cost_usd: 1.25 } as any)
  assert.equal(first.policy.spentCents('rule_pay', 'day'), 9000)
  const root = addFiller(first.db)
  first.backups.stop()
  first.db.close()
  damageLeaf(dir, root)
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })

  const app = new App({ dataDir: dir, realMac: false })
  try {
    assert.ok(app.db.recovered?.restoredFrom, 'restored from the copy')
    assert.equal(app.db.recovered?.rescued?.payments, 1)
    assert.equal(app.db.recovered?.rescued?.incomplete, false)
    assert.equal(app.policy.spentCents('rule_pay', 'day'), 9000, 'the day total still counts it')
    assert.equal(app.policy.paymentCount('rule_pay', 'day'), 1)
    assert.throws(() => app.vault.authorize(input), /Ya se envió un intento de pago/, 'the same order is not paid twice')
    assert.equal(Number(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM model_spend WHERE id = 'sp_1'")!.n), 1)
    const note = app.notifications.list().find((n) => n.title === 'Recuperé tus datos de una copia')
    assert.ok(note, 'she is told about the restore')
    assert.match(note.body, /Pagos hechos después de esa copia que leí del archivo dañado y anoté otra vez: 1/)
  } finally {
    app.backups.stop()
    app.db.close()
  }
})

test('a restore from a damaged file that cannot be read says that a payment after the copy may be missing', async () => {
  const dir = tmp()
  const first = new App({ dataDir: dir, realMac: false })
  assert.ok(await first.backups.backup())
  first.backups.stop()
  first.db.close()
  writeFileSync(join(dir, 'faro.db'), 'esto ya no es una base de datos '.repeat(400))
  for (const s of ['-wal', '-shm']) rmSync(join(dir, `faro.db${s}`), { force: true })
  const app = new App({ dataDir: dir, realMac: false })
  try {
    assert.equal(app.db.recovered?.rescued?.incomplete, true)
    const note = app.notifications.list().find((n) => n.title === 'Recuperé tus datos de una copia')
    assert.match(note!.body, /un pago hecho después de esa copia podría faltar/)
  } finally {
    app.backups.stop()
    app.db.close()
  }
})


test('C144: corrupt copies back off across both schedulers, preserve debt, and a successful explicit copy resets the backoff', async () => {
  const { mock } = await import('node:test')
  const dir = tmp(), db = new Db(dir), backups = new Backups(db, dir)
  let attempts = 0
  backups.freeSpace = () => { attempts++; return 1e12 }
  assert.ok(await backups.backup('good'))
  const root = addFiller(db)
  const goodBytes = readFileSync(join(dir, 'faro.db'))
  damageLeaf(dir, root)
  db.raw.exec('PRAGMA shrink_memory')
  attempts = 0
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  try {
    backups.refreshSoon(3_600_000)
    await backups.refresh()
    assert.equal(attempts, 1)
    await backups.maybeDaily()
    await backups.refresh()
    assert.equal(attempts, 1)
    mock.timers.tick(5 * 60_000)
    await backups.refresh()
    assert.equal(attempts, 2)
    mock.timers.tick(5 * 60_000)
    await backups.maybeDaily()
    await backups.refresh()
    assert.equal(attempts, 2, 'second damage waits ten minutes, including the hourly scheduler')
    assert.equal(backups.owes(), true)
    mock.timers.tick(5 * 60_000)
    await backups.refresh()
    assert.equal(attempts, 3)
    // Repair only the synthetic damaged page; an explicit copy is still possible during the backoff.
    const fd = openSync(join(dir, 'faro.db'), 'r+')
    writeSync(fd, goodBytes); closeSync(fd)
    db.raw.exec('PRAGMA shrink_memory')
    assert.ok(await backups.backup('repaired'))
    await backups.refresh()
    assert.equal(backups.owes(), false)
    assert.equal(backups.list().length, 1)
  } finally { mock.timers.reset(); await backups.stop(); db.close() }
})

test('C049: recovery restores proven completed checks and answered questions while retaining unread or still-pending work', async () => {
  const dir = tmp(), first = new App({ dataDir: dir, realMac: false })
  const created = '2026-01-01T08:00:00.000Z', due = '2026-01-01T17:00:00.000Z'
  for (const id of ['done', 'pending']) first.db.insert('checks', { id, agent_id: 'fixture', due_at: due, reason: id, what: id, created_at: created })
  for (const id of ['answered', 'open']) first.db.insert('asks', { id, agent_id: 'fixture', thread: id, question: id, expires_at: '2099-01-01T00:00:00Z', created_at: created, updated_at: created })
  assert.ok(await first.backups.backup('before'))
  first.db.update('checks', 'done', { status: 'done', result: 'Delivered once', ran_at: due, attempts: 1, notified: 1 })
  first.db.update('asks', 'answered', { status: 'answered', answer: 'yes', updated_at: due })
  const root = addFiller(first.db)
  await first.stop()
  damageLeaf(dir, root)
  const restored = new App({ dataDir: dir, realMac: false })
  try {
    assert.deepEqual(restored.db.recovered?.progress, { checks: 1, asks: 1, incomplete: false })
    assert.equal(restored.db.get("SELECT status FROM checks WHERE id = 'done'")?.status, 'done')
    assert.equal(restored.db.get("SELECT result FROM checks WHERE id = 'done'")?.result, 'Delivered once')
    assert.equal(restored.db.get("SELECT status FROM checks WHERE id = 'pending'")?.status, 'pending')
    assert.equal(restored.db.get("SELECT status FROM asks WHERE id = 'answered'")?.status, 'answered')
    assert.equal(restored.db.get("SELECT answer FROM asks WHERE id = 'answered'")?.answer, 'yes')
    assert.equal(restored.db.get("SELECT status FROM asks WHERE id = 'open'")?.status, 'open')
    const body = restored.notifications.list().find(n => /Recuperé tus datos/.test(n.title))?.body ?? ''
    assert.match(body, /1 comprobaciones.*1 preguntas/)
    assert.match(body, /pending/)
    assert.match(body, /open/)
  } finally { await restored.stop() }
})

test('C049: unreadable progress remains pending and recovery says questions and checks may return', async () => {
  const dir = tmp(), first = new App({ dataDir: dir, realMac: false })
  first.db.insert('checks', { id: 'pending', agent_id: 'fixture', due_at: '2026-01-01T17:00:00Z', reason: 'pending-check', what: 'fixture', created_at: '2026-01-01T08:00:00Z' })
  assert.ok(await first.backups.backup('before'))
  await first.stop()
  writeFileSync(join(dir, 'faro.db'), 'unreadable synthetic database')
  const restored = new App({ dataDir: dir, realMac: false })
  try {
    assert.equal(restored.db.recovered?.progress?.incomplete, true)
    assert.equal(restored.db.get("SELECT status FROM checks WHERE id = 'pending'")?.status, 'pending')
    assert.match(restored.notifications.list().find(n => /Recuperé tus datos/.test(n.title))?.body ?? '', /No pude leer todas las comprobaciones y preguntas/)
  } finally { await restored.stop() }
})
