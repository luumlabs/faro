import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * standing_instructions.bank is the one schema change that is not a numbered migration (db.ts ensureStandingBank, which
 * runs on every open, after the migrations): a database from before it gets the column when Faro opens it. No other test
 * opened such a table; the numbered migrations are replayed elsewhere (avisos-auditoria4). The first test guards that the
 * column is there afterwards, that what was in the table is still there, and that opening again changes nothing. The
 * second guards the only thing the upgrade works out: an instruction that was already saved takes the mark of the chat
 * she said it in, so the words of one said in a chat that read her bank stay with the agents that may read it. What the
 * marks mean everywhere else is the bank area's (the bank marks of memories, chats and instructions): not asserted here.
 */

process.env.FARO_SECRETS = 'file'

const { Db } = await import('../src/db.ts')

type Column = { name: string; notnull: number; dflt_value: string | null }
const columns = (db: InstanceType<typeof Db>) => db.raw.prepare('PRAGMA table_info(standing_instructions)').all() as unknown as Column[]

test('a standing_instructions table from before the bank column gets it when the database is opened, with its rows intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-standing-'))
  try {
    let db = new Db(dir)
    assert.ok(columns(db).some((c) => c.name === 'bank'), 'a new database has it from the start')
    db.run("INSERT INTO standing_instructions (id, kind, text, created_at) VALUES ('si_1', 'rule', 'Regla inventada: avisar a Marta antes de cada pago', '2026-01-01T00:00:00Z')")
    // The table as an older build left it.
    db.raw.exec('ALTER TABLE standing_instructions DROP COLUMN bank')
    assert.ok(!columns(db).some((c) => c.name === 'bank'))
    db.close()

    db = new Db(dir)
    const bank = columns(db).find((c) => c.name === 'bank')
    assert.ok(bank, 'the column is added on open')
    assert.equal(bank.notnull, 1)
    assert.equal(bank.dflt_value, '0', 'what is saved without a mark carries none')
    const row = db.get<{ id: string; text: string; bank: number }>("SELECT id, text, bank FROM standing_instructions WHERE id = 'si_1'")
    assert.equal(row?.text, 'Regla inventada: avisar a Marta antes de cada pago')
    assert.equal(typeof row?.bank, 'number')
    db.run("INSERT INTO standing_instructions (id, kind, text, created_at) VALUES ('si_2', 'rule', 'Otra regla inventada', '2026-01-02T00:00:00Z')")
    assert.equal(db.get<{ bank: number }>("SELECT bank FROM standing_instructions WHERE id = 'si_2'")?.bank, 0)
    db.close()

    // Opened once more it is a no-op: same columns, same rows.
    db = new Db(dir)
    assert.equal(columns(db).filter((c) => c.name === 'bank').length, 1)
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM standing_instructions')?.n, 2)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an instruction saved before the bank column takes the mark of the chat she said it in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-standing-chat-'))
  try {
    let db = new Db(dir)
    const at = '2026-01-01T00:00:00Z'
    db.run("INSERT INTO agents (id, name, glyph, color, provider, model, created_at, updated_at) VALUES ('ag_1', 'Agente inventado', 'a', '#000000', 'venice', 'modelo-inventado', ?, ?)", at, at)
    // Chats that read her bank: balances (1), movements (2); and one that read nothing of it.
    for (const [id, bank] of [['chat_movimientos', 2], ['chat_saldos', 1], ['chat_limpio', 0]] as const) {
      db.run('INSERT INTO conversations (id, agent_id, bank, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', id, 'ag_1', bank, at, at)
    }
    const said = (id: string, chat: string | null) => db.run("INSERT INTO standing_instructions (id, kind, text, conversation_id, created_at) VALUES (?, 'rule', ?, ?, ?)", id, `Regla inventada de ${id}`, chat, at)
    said('si_movimientos', 'chat_movimientos')
    said('si_saldos', 'chat_saldos')
    said('si_limpio', 'chat_limpio')
    // Said with no chat (or in one that is no longer there): nothing says it read any of her bank, so it carries none.
    said('si_sin_chat', null)
    said('si_chat_ausente', 'chat_que_ya_no_esta')
    // The table as an older build left it: no bank column, so no marks at all.
    db.raw.exec('ALTER TABLE standing_instructions DROP COLUMN bank')
    db.close()

    db = new Db(dir)
    const marks = Object.fromEntries(db.all<{ id: string; bank: number }>('SELECT id, bank FROM standing_instructions ORDER BY id').map((r) => [r.id, r.bank]))
    assert.deepEqual(marks, { si_chat_ausente: 0, si_limpio: 0, si_movimientos: 2, si_saldos: 1, si_sin_chat: 0 })
    // Worked out once, when the column is added: a mark that has changed since (the same instruction said again where she
    // read more of her bank) is not put back to what the chat carries.
    db.run("UPDATE standing_instructions SET bank = 1 WHERE id = 'si_limpio'")
    db.close()
    db = new Db(dir)
    assert.equal(db.get<{ bank: number }>("SELECT bank FROM standing_instructions WHERE id = 'si_limpio'")?.bank, 1)
    assert.equal(db.get<{ bank: number }>("SELECT bank FROM standing_instructions WHERE id = 'si_movimientos'")?.bank, 2)
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
