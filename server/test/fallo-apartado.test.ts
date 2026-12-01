import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { health, HealthBoard, noteProviderCall } from '../src/services/health.ts'

/*
 * Asked for: a way to put aside a trouble Faro reports (a provider out of credit, say), which otherwise stays in
 * the feed until it is fixed, when the person does not want to fix it right now.
 *   - a trouble she puts aside leaves the Bitácora while it is that same trouble (the part has not worked since);
 *   - it is still on the board: Ajustes says it, and Faro knows of it when asked how it is;
 *   - once the part works again it is forgotten: if it breaks another day, it is said again;
 *   - it survives a restart, and only a part that is failing can be put aside.
 */

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-apartado-'))
  const db = new Db(dir)
  return { db, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

const venice = { id: 'venice', label: 'Venice.ai' }
const noCredit = Object.assign(new Error('402'), { status: 402 })
const part = (board: HealthBoard, id = 'provider:venice') => board.parts('es').find((p) => p.id === id)

test('put aside, a trouble stays out of the Bitácora while it lasts, and is still on the board', () => {
  const { db, cleanup } = fresh()
  try {
    const board = new HealthBoard(db)
    board.fail('provider:venice', { label: { key: 'health.partProvider', params: { label: 'Venice.ai' } }, detail: { key: 'health.providerQuota', params: { label: 'Venice.ai', status: 402 } }, fix: { key: 'health.providerQuotaFix', params: { label: 'Venice.ai' } } })
    assert.equal(part(board)!.aside, false)
    assert.equal(board.putAside('provider:venice'), true)
    assert.equal(part(board)!.aside, true)
    // It goes on failing (every call of hers that tries it): the same trouble, still aside, and worse on the board.
    for (let i = 0; i < 4; i++) board.fail('provider:venice', { label: { key: 'health.partProvider', params: { label: 'Venice.ai' } }, detail: { key: 'health.providerQuota', params: { label: 'Venice.ai', status: 402 } }, fix: { key: 'health.providerQuotaFix', params: { label: 'Venice.ai' } } })
    assert.equal(part(board)!.aside, true)
    assert.equal(part(board)!.state, 'error')
    // What Faro says of itself (faro_status) and Ajustes read the whole list: it is there.
    assert.deepEqual(board.failing('es').map((p) => p.id), ['provider:venice'])
    assert.match(board.failing('es')[0]!.detail, /Venice\.ai/)
  } finally {
    cleanup()
  }
})

test('once it works again that is forgotten: breaking another day, it is said again', () => {
  const { db, cleanup } = fresh()
  try {
    noteProviderCall(db, venice, noCredit)
    const board = health(db)
    assert.equal(board.putAside('provider:venice'), true)
    noteProviderCall(db, venice) // she topped it up: a call that worked
    assert.equal(part(board)!.state, 'ok')
    assert.equal(part(board)!.aside, false)
    assert.equal(db.setting('health.aside', null), null, 'nothing is kept of a trouble that is over')
    noteProviderCall(db, venice, noCredit)
    assert.equal(part(board)!.aside, false, 'a new trouble is said')
  } finally {
    cleanup()
  }
})

test('a different trouble on the same failing part clears aside and reappears automatically', () => {
  const { db, cleanup } = fresh()
  try {
    const board = new HealthBoard(db)
    const quota = {
      label: { key: 'health.partProvider', params: { label: 'Venice.ai' } },
      detail: { key: 'health.providerQuota', params: { label: 'Venice.ai', status: 402 } },
      fix: { key: 'health.providerQuotaFix', params: { label: 'Venice.ai' } },
    } as const
    const auth = {
      label: { key: 'health.partProvider', params: { label: 'Venice.ai' } },
      detail: { key: 'health.providerAuth', params: { label: 'Venice.ai', status: 401 } },
      fix: { key: 'health.providerAuthFix', params: { label: 'Venice.ai' } },
    } as const
    board.fail('provider:venice', quota)
    assert.equal(board.putAside('provider:venice'), true)
    assert.equal(part(board)!.aside, true)
    // Same trouble again (3 total): stays dismissed and escalates to error on the same streak.
    board.fail('provider:venice', quota)
    board.fail('provider:venice', quota)
    assert.equal(part(board)!.aside, true)
    assert.equal(part(board)!.state, 'error')
    assert.equal(part(board)!.failures, 3)
    // Different trouble on the same part: clears aside AND resets failures back to 1 (degraded).
    board.fail('provider:venice', auth)
    assert.equal(part(board)!.aside, false)
    assert.equal(part(board)!.state, 'degraded')
    assert.equal(part(board)!.failures, 1)
    assert.equal(db.setting('health.aside', null), null)
    // Manual restore brings back an aside trouble cleanly and persists removal.
    assert.equal(board.putAside('provider:venice'), true)
    assert.equal(part(board)!.aside, true)
    assert.equal(board.restoreAside('provider:venice'), true)
    assert.equal(part(board)!.aside, false)
    assert.equal(board.restoreAside('provider:venice'), false, 'already visible')
    assert.equal(db.setting('health.aside', null), null)
    // Same behavior for degraded(): different standing trouble reappears, same stays aside.
    assert.equal(board.putAside('provider:venice'), true)
    board.degraded('provider:venice', auth)
    assert.equal(part(board)!.aside, true)
    board.degraded('provider:venice', quota)
    assert.equal(part(board)!.aside, false)
  } finally {
    cleanup()
  }
})

test('it survives a restart; only a part that is failing can be put aside; a part that goes takes it along', () => {
  const { db, cleanup } = fresh()
  try {
    const board = new HealthBoard(db)
    const trouble = { label: { key: 'health.partProvider', params: { label: 'Venice.ai' } }, detail: { key: 'health.providerQuota', params: { label: 'Venice.ai', status: 402 } }, fix: { key: 'health.providerQuotaFix', params: { label: 'Venice.ai' } } } as const
    board.fail('provider:venice', trouble)
    board.ok('provider:otro')
    assert.equal(board.putAside('provider:otro'), false, 'it works: nothing to put aside')
    assert.equal(board.putAside('no-existe'), false)
    assert.equal(board.putAside('provider:venice'), true)

    const again = new HealthBoard(db)
    assert.equal(again.parts('es').find((p) => p.id === 'provider:venice')!.aside, true)
    again.forget('provider:venice')
    assert.equal(db.setting('health.aside', null), null)
  } finally {
    cleanup()
  }
})

test('the page can ask for it, and it is no more than hiding a line', async () => {
  process.env.FARO_SECRETS = 'file'
  const { App } = await import('../src/app.ts')
  const { Auth } = await import('../src/api/auth.ts')
  const { createApi } = await import('../src/api/http.ts')
  const { createServer } = await import('node:http')
  const dir = mkdtempSync(join(tmpdir(), 'faro-apartado-api-'))
  const app = new App({ dataDir: dir })
  const ADMIN = 'a'.repeat(32)
  const handle = createApi(app, new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
  const aside = async (body: unknown) => ((await (await fetch(`http://127.0.0.1:${port}/api/health/aside`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as { ok: boolean })
  try {
    const board = health(app.db)
    board.fail('provider:venice', { label: { key: 'health.partProvider', params: { label: 'Venice.ai' } }, detail: { key: 'health.providerQuota', params: { label: 'Venice.ai', status: 402 } }, fix: { key: 'health.providerQuotaFix', params: { label: 'Venice.ai' } } })
    assert.equal(part(board)!.aside, false, 'failing and not put aside')
    assert.deepEqual(await aside({}), { ok: false }, 'no id: nothing')
    assert.deepEqual(await aside({ id: 'no-existe' }), { ok: false })
    assert.deepEqual(await aside({ id: 'provider:venice' }), { ok: true })
    assert.equal(part(board)!.aside, true, 'hidden from the feed, and still on the board')
    assert.notEqual(part(board)!.state, 'ok')
    assert.deepEqual(await aside({ id: 'provider:venice', aside: false }), { ok: true })
    assert.equal(part(board)!.aside, false, 'restored back to top notices via aside: false')
    assert.deepEqual(await aside({ id: 'provider:venice', aside: false }), { ok: false }, 'already restored')
  } finally {
    server.closeAllConnections()
    server.close()
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
