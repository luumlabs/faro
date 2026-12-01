import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildSync } from 'esbuild'
import { codeHost } from '../src/tools/provenance.ts'
import { openedCodeHost } from '../src/services/code-host-history.ts'

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-code-host-'))
  const file = join(dir, 'faro.db'), raw = new DatabaseSync(file)
  raw.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE conversations(id TEXT PRIMARY KEY,tainted INTEGER DEFAULT 0,tainted_from_seq INTEGER DEFAULT 0,incognito INTEGER DEFAULT 0);
    CREATE TABLE messages(seq INTEGER PRIMARY KEY,conversation_id TEXT,role TEXT,tool_calls TEXT,tool_call_id TEXT,content TEXT);
    CREATE INDEX messages_conversation ON messages(conversation_id,seq);
    CREATE TABLE settings(k TEXT PRIMARY KEY,v TEXT);`)
  t.after(() => { raw.close(); rmSync(dir, { recursive: true, force: true }) })
  const db: any = { raw, get: (sql: string, ...args: any[]) => raw.prepare(sql).get(...args), all: (sql: string, ...args: any[]) => raw.prepare(sql).all(...args) }
  const ctx: any = { app: { db, vault: { list: () => [] } }, conversationId: 'current', signal: new AbortController().signal }
  const open = (host: string, conv = 'prior', seq = 1, content = 'Opened') => {
    raw.prepare('INSERT OR IGNORE INTO conversations(id) VALUES(?)').run(conv)
    raw.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(seq, conv, 'assistant', JSON.stringify([{ id: 'call-' + seq, function: { name: 'browser_open', arguments: JSON.stringify({ url: `https://${host}/` }) } }]), null, '')
    raw.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(seq + 1, conv, 'tool', null, 'call-' + seq, content)
  }
  return { dir, file, raw, db, ctx, open }
}

function large(f: ReturnType<typeof fixture>) {
  f.raw.exec(`BEGIN;
    INSERT INTO conversations(id) VALUES('noise');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<800000)
      INSERT INTO messages SELECT i,'noise','tool',NULL,'irrelevant','Fixture' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO conversations(id) SELECT 'prior-'||i FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO messages SELECT 800000+i*2,'prior-'||i,'assistant',json_array(json_object('id','call-'||i,'name','browser_open','arguments',json_object('url','https://site-'||i||'.example/'))),NULL,'' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO messages SELECT 800001+i*2,'prior-'||i,'tool',NULL,'call-'||i,'Opened' FROM n;
    COMMIT;`)
}

test('cold and invalidated history over 900,000 messages yields to the server, including cancellation', async t => {
  const f = fixture(t); large(f)
  let beats = 0
  const timer = setInterval(() => beats++, 2)
  try {
    const cold = performance.now()
    assert.equal(await codeHost(f.ctx, 'site-50000.example', 'name'), true)
    t.diagnostic(`900000 messages / 50000 opens: cold ${Math.round(performance.now() - cold)} ms, ${beats} heartbeat ticks`)
    assert.ok(beats > 0, 'the first history lookup must let heartbeat/Stop/HTTP run')
    f.raw.exec("UPDATE settings SET v='unrelated'; INSERT INTO settings VALUES('rhythm','changed')")
    const start = performance.now()
    assert.equal(await codeHost(f.ctx, 'site-50000.example', 'name'), true)
    assert.ok(performance.now() - start < 250, 'unrelated writes keep a valid indexed proof')
    f.raw.exec("UPDATE messages SET content='Error: failed' WHERE seq=900001")
    const before = beats
    assert.equal(await codeHost(f.ctx, 'site-50000.example', 'name'), false)
    assert.ok(beats > before, 'legitimate history invalidation also yields')
    const abort = new AbortController()
    const pending = codeHost({ ...f.ctx, signal: abort.signal }, 'absent.example', 'name')
    setImmediate(() => abort.abort(new Error('fixture Stop')))
    await assert.rejects(pending, /fixture Stop/)
  } finally { clearInterval(timer) }
})

test('history keeps exact hosts, old sites, success and other-conversation rules, and rechecks live edits/taint/deletion', async t => {
  const f = fixture(t)
  f.open('www.older.example.', 'prior')
  f.open('current.example', 'current', 3)
  f.open('failed.example', 'prior', 5, 'Error: failed')
  assert.equal(await codeHost(f.ctx, 'older.example', 'name'), true)
  assert.equal(await codeHost(f.ctx, 'current.example', 'name'), false)
  assert.equal(await codeHost(f.ctx, 'current.example', 'site'), true)
  assert.equal(await codeHost(f.ctx, 'failed.example'), false)
  assert.equal(await codeHost(f.ctx, 'sibling.older.example'), false)
  f.raw.exec("UPDATE conversations SET tainted=1,tainted_from_seq=1 WHERE id='prior'")
  assert.equal(await codeHost(f.ctx, 'older.example'), false)
  f.raw.exec("UPDATE conversations SET tainted_from_seq=2 WHERE id='prior'")
  assert.equal(await codeHost(f.ctx, 'older.example'), true)
  f.raw.exec("UPDATE messages SET tool_calls='[]' WHERE seq=1")
  assert.equal(await codeHost(f.ctx, 'older.example'), false)
  f.open('older.example', 'prior', 7)
  f.raw.exec("UPDATE conversations SET tainted=0 WHERE id='prior'")
  assert.equal(await codeHost(f.ctx, 'older.example'), true)
  const other = new DatabaseSync(f.file)
  try { other.exec("DELETE FROM messages WHERE conversation_id='prior'; DELETE FROM conversations WHERE id='prior'") } finally { other.close() }
  assert.equal(await codeHost(f.ctx, 'older.example'), false)
})

test('erasing the incognito conversation while a cold reader is pending cannot produce a grant', async t => {
  const f = fixture(t); f.open('private.example', 'incognito')
  f.raw.exec("UPDATE conversations SET incognito=1 WHERE id='incognito'")
  const pending = codeHost(f.ctx, 'private.example', 'name')
  // Just as endIncognito does, remove its evidence before the asynchronous answer reaches the tool.
  f.raw.exec("DELETE FROM messages WHERE conversation_id='incognito'; DELETE FROM conversations WHERE id='incognito'")
  assert.equal(await pending, false)
})

test('an uncommitted test database preserves the same history rule', async t => {
  const f = fixture(t); f.raw.exec('BEGIN'); f.open('pending.example')
  assert.equal(await openedCodeHost(f.db, 'pending.example', ''), true)
  f.raw.exec('ROLLBACK')
  assert.equal(await openedCodeHost(f.db, 'pending.example', ''), false)
})

test('ESM release and CJS harness bundles execute a cold history lookup using the shipped worker', async t => {
  const f = fixture(t); f.open('bundle.example')
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(packageJson.scripts.build, /src\/services\/opened-host\.ts --bundle/)
  assert.match(readFileSync(new URL('../../desktop/scripts/assemble-mac.sh', import.meta.url), 'utf8'), /cp "\$ROOT\/server\/dist\/opened-host\.js" "\$RES\/server\/dist\/"/)
  writeFileSync(join(f.dir, 'package.json'), '{"type":"module"}')
  buildSync({ entryPoints: [new URL('../src/services/opened-host.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', outfile: join(f.dir, 'opened-host.js') })
  buildSync({ entryPoints: [new URL('../../desktop/src/integrity.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', outfile: join(f.dir, 'integrity.js') })
  const { buildManifest, verifyManifestSync } = await import(join(f.dir, 'integrity.js'))
  const shipped = join(f.dir, 'server', 'dist'); mkdirSync(shipped, { recursive: true })
  writeFileSync(join(shipped, 'opened-host.js'), readFileSync(join(f.dir, 'opened-host.js')))
  const manifest = JSON.stringify(buildManifest(f.dir, ['server']))
  assert.equal(verifyManifestSync(f.dir, manifest).ok, true)
  rmSync(join(shipped, 'opened-host.js'))
  assert.equal(verifyManifestSync(f.dir, manifest).ok, false, 'the shipped worker is covered by bundle integrity')
  for (const format of ['esm', 'cjs'] as const) {
    const out = join(f.dir, format === 'esm' ? 'main.js' : 'main.cjs')
    buildSync({ entryPoints: [new URL('../src/services/code-host-history.ts', import.meta.url).pathname], bundle: true, platform: 'node', format, outfile: out,
      ...(format === 'cjs' ? { define: { 'import.meta.url': '__importMetaUrl' }, banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" } } : {}) })
    const script = `import { DatabaseSync } from 'node:sqlite'; import { openedCodeHost } from ${JSON.stringify(out)};
      const raw = new DatabaseSync(${JSON.stringify(f.file)}); const db = { raw, get: (s,...a) => raw.prepare(s).get(...a) };
      try { if (!await openedCodeHost(db, 'bundle.example', 'current')) process.exitCode=1; } finally {raw.close()}`
    const runner = join(f.dir, `check-${format}.mjs`); writeFileSync(runner, script)
    const run = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 20000 })
    assert.equal(run.status, 0, `${format}: ${run.stderr}`)
  }
})

test('revoking the first snapshot proof keeps another continuously valid opening for the same host', async t => {
  const f = fixture(t)
  f.open('constant.example', 'prior-a', 1)
  f.open('constant.example', 'prior-b', 3)
  let reads = 0
  const get = f.db.get
  f.db.get = (sql: string, ...args: any[]) => {
    // The worker chose the first opening; revoke it exactly before the live recheck. The second opening has
    // remained valid throughout, so a new search must find it instead of changing the answer to false.
    if (sql.includes('total_changes') && ++reads === 2) f.raw.exec('DELETE FROM messages WHERE seq IN (1,2)')
    return get(sql, ...args)
  }
  assert.equal(await openedCodeHost(f.db, 'constant.example', ''), true)
})

test('memoization forgets former destinations and chats, and a privacy cleanup cannot be refilled by an older reader', async t => {
  const f = fixture(t); f.open('private-history.example', 'private-chat')
  writeFileSync(join(f.dir, 'package.json'), '{"type":"module"}')
  buildSync({ entryPoints: [new URL('../src/services/opened-host.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', outfile: join(f.dir, 'opened-host.js') })
  // Inspection exists only in this test's temporary bundle, not in the production API.
  const source = readFileSync(new URL('../src/services/code-host-history.ts', import.meta.url), 'utf8') + `
    export function memoForTest(db) { const value = kept.get(db); return value instanceof Map ? [...value] : value; }`
  const bundle = join(f.dir, 'inspected.js')
  buildSync({ stdin: { contents: source, loader: 'ts', resolveDir: new URL('../src/services/', import.meta.url).pathname }, bundle: true, platform: 'node', format: 'esm', outfile: bundle })
  const mod = await import(bundle)
  assert.equal(await mod.openedCodeHost(f.db, 'private-history.example', 'private-chat-other'), true)
  assert.match(JSON.stringify(mod.memoForTest(f.db)), /private-history/)
  f.raw.exec('DELETE FROM messages; DELETE FROM conversations')
  for (let i = 0; i < 30; i++) assert.equal(await mod.openedCodeHost(f.db, `absent-${i}.example`, 'current-chat'), false)
  const memo = JSON.stringify(mod.memoForTest(f.db))
  assert.doesNotMatch(memo, /private-history|private-chat|absent-0\.example/, 'forgetting a chat and querying elsewhere cannot retain an accumulating host/chat list')
  mod.forgetCodeHostHistory()
  assert.equal(mod.memoForTest(f.db), undefined)
  f.open('still-valid.example', 'prior', 9)
  const pending = mod.openedCodeHost(f.db, 'still-valid.example', '')
  mod.forgetCodeHostHistory()
  assert.equal(await pending, true, 'cache cleanup does not withdraw an authorization supported by live history')
  assert.equal(mod.memoForTest(f.db), undefined, 'an old worker cannot repopulate the cleared generation')
})

test('forgetIncognitoSites clears the code-history memo even when live normal history remains', async t => {
  const f = fixture(t); f.open('normal.example')
  assert.equal(await codeHost(f.ctx, 'normal.example', 'name'), true)
  const { forgetIncognitoSites } = await import('../src/tools/provenance.ts')
  forgetIncognitoSites()
  let yielded = false
  setImmediate(() => { yielded = true })
  assert.equal(await codeHost(f.ctx, 'normal.example', 'name'), true)
  assert.equal(yielded, true, 'privacy cleanup evicted the memo; a new cold query ran off thread')
})
