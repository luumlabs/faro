import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTUAL_PARTITION, AGENTS_MARKER, AGENTS_PROGRESS, AGENTS_TRIES, FORGOTTEN_MARKER, forgetActualInAgents, forgetActualView, LOOPBACK_STORAGES, loopbackOrigins } from '../src/forget-actual.ts'

/*
 * Finances left on 1 December 2026, and with them Actual Budget's window on the Mac, whose partition
 * (`persist:faro-actual`, <data>/Partitions/faro-actual) held her budget. Once, Chromium empties it and its folder
 * goes (src/forget-actual.ts); never anything outside the data folder, and never the partition opened again later.
 * The agents could open Actual too, in their own profiles: there, once, Chromium clears the origins of this Mac and
 * nothing else.
 */

/** A data folder like Electron's userData, with Actual's partition in it (and an agent's, which stays). */
function dataFolder(withActual = true) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  mkdirSync(join(dir, 'Partitions', 'agent-agt_1'), { recursive: true })
  writeFileSync(join(dir, 'Partitions', 'agent-agt_1', 'Cookies'), 'sesión de otro sitio')
  if (withActual) {
    mkdirSync(join(dir, 'Partitions', 'faro-actual', 'IndexedDB', 'http_127.0.0.1_5006.indexeddb.leveldb'), { recursive: true })
    writeFileSync(join(dir, 'Partitions', 'faro-actual', 'IndexedDB', 'http_127.0.0.1_5006.indexeddb.leveldb', '000003.log'), 'presupuesto')
    writeFileSync(join(dir, 'Partitions', 'faro-actual', 'Cookies'), 'token de Actual')
  }
  return dir
}

/** Electron's session.fromPartition, as far as this file uses it. */
function sessions(clear: () => Promise<void> = async () => {}) {
  const asked: string[] = []
  return { asked, fromPartition: (partition: string) => (asked.push(partition), { clearStorageData: () => clear() }) }
}

const actualFolder = (dir: string) => join(dir, 'Partitions', 'faro-actual')

test('once: Chromium empties the partition, its folder goes, and nothing else of the data folder is touched', async () => {
  const dir = dataFolder()
  try {
    let folderWhenCleared: boolean | undefined
    const s = sessions(async () => {
      folderWhenCleared = existsSync(actualFolder(dir))
    })
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition }), 'forgotten')
    assert.deepEqual(s.asked, [ACTUAL_PARTITION])
    assert.equal(folderWhenCleared, true, 'Chromium empties it before the folder goes')
    assert.equal(existsSync(actualFolder(dir)), false)
    assert.equal(readFileSync(join(dir, 'Partitions', 'agent-agt_1', 'Cookies'), 'utf8'), 'sesión de otro sitio')
    assert.ok(existsSync(join(dir, FORGOTTEN_MARKER)))

    // The next start: done, and the partition is not opened again.
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition }), 'already')
    assert.deepEqual(s.asked, [ACTUAL_PARTITION])

    // What Chromium wrote back into the folder as that session closed goes at a later start, still unopened.
    mkdirSync(actualFolder(dir), { recursive: true })
    writeFileSync(join(actualFolder(dir), 'Preferences'), '{}')
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition }), 'swept')
    assert.equal(existsSync(actualFolder(dir)), false)
    assert.deepEqual(s.asked, [ACTUAL_PARTITION])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a Mac that never opened Actual: no session is made for nothing, and it is not asked again', async () => {
  const dir = dataFolder(false)
  try {
    const s = sessions()
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition }), 'nothing')
    assert.deepEqual(s.asked, [])
    assert.ok(existsSync(join(dir, FORGOTTEN_MARKER)))
    assert.deepEqual(readdirSync(join(dir, 'Partitions')), ['agent-agt_1'])
    // Not even a data folder yet (the very first start): nothing to do, and nothing breaks.
    const fresh = join(dir, 'fresh')
    mkdirSync(fresh)
    assert.equal(await forgetActualView({ dataDir: fresh, fromPartition: s.fromPartition }), 'nothing')
    assert.deepEqual(s.asked, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the folder goes even when Chromium fails to empty it or never answers', async () => {
  for (const clear of [async () => Promise.reject(new Error('sin sesión')), () => new Promise<void>(() => {})]) {
    const dir = dataFolder()
    try {
      const said: string[] = []
      const s = sessions(clear)
      assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m), patienceMs: 20 }), 'forgotten')
      assert.equal(existsSync(actualFolder(dir)), false)
      assert.ok(existsSync(join(dir, FORGOTTEN_MARKER)))
      assert.ok(said.every((m) => !/presupuesto|token/.test(m)), 'the log names no data')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('nothing outside the data folder is removed: a Partitions that leads elsewhere, or a link where the folder was', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'faro-forget-actual-outside-'))
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  try {
    // Partitions is a link to a folder elsewhere: Chromium empties the partition, but its folder there stays.
    mkdirSync(join(outside, 'Partitions', 'faro-actual'), { recursive: true })
    writeFileSync(join(outside, 'Partitions', 'faro-actual', 'Cookies'), 'x')
    symlinkSync(join(outside, 'Partitions'), join(dir, 'Partitions'))
    const said: string[] = []
    const s = sessions()
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m) }), 'outside')
    assert.deepEqual(s.asked, [ACTUAL_PARTITION])
    assert.ok(existsSync(join(outside, 'Partitions', 'faro-actual', 'Cookies')))
    assert.equal(said.length, 1)
    // Done once: not asked again, and nothing is said again.
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m) }), 'already')
    assert.equal(said.length, 1)

    // A link where the folder was: the link goes, never what it points to.
    const other = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
    try {
      mkdirSync(join(other, 'Partitions'))
      mkdirSync(join(outside, 'kept'))
      writeFileSync(join(outside, 'kept', 'file'), 'suyo')
      symlinkSync(join(outside, 'kept'), join(other, 'Partitions', 'faro-actual'))
      assert.equal(await forgetActualView({ dataDir: other, fromPartition: sessions().fromPartition }), 'forgotten')
      assert.equal(existsSync(join(other, 'Partitions', 'faro-actual')), false)
      assert.equal(readFileSync(join(outside, 'kept', 'file'), 'utf8'), 'suyo')
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a folder that cannot be removed now is tried again at the next start', { skip: process.getuid?.() === 0 && 'root removes it anyway' }, async () => {
  const dir = dataFolder()
  try {
    chmodSync(join(dir, 'Partitions'), 0o500)
    const said: string[] = []
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: sessions().fromPartition, log: (m) => said.push(m) }), 'failed')
    assert.equal(existsSync(join(dir, FORGOTTEN_MARKER)), false)
    assert.equal(said.length, 1)
    chmodSync(join(dir, 'Partitions'), 0o700)
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: sessions().fromPartition }), 'forgotten')
    assert.equal(existsSync(actualFolder(dir)), false)
  } finally {
    chmodSync(join(dir, 'Partitions'), 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('main.ts runs it once Electron is ready, and nothing else of the desktop opens that partition', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const ready = main.slice(main.indexOf('app.whenReady().then('))
  assert.match(ready, /forgetActualView\(\{ dataDir: paths\.data\(\), fromPartition: \(partition\) => session\.fromPartition\(partition\)/)
  const src = new URL('../src/', import.meta.url)
  for (const f of readdirSync(src, { recursive: true }) as string[]) {
    if (!/\.m?ts$/.test(f) || f === 'forget-actual.ts') continue
    assert.doesNotMatch(readFileSync(new URL(f, src), 'utf8'), /faro-actual/, f)
  }
})

// ── The agents' profiles ─────────────────────────────────────────────────────────────────────────────────────────

/** Writes `files` (relative path → text, binary bytes and all) under `dir`. */
function put(dir: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), Buffer.from(text, 'latin1'))
  }
}

/**
 * An agent's profile as Electron 45 lays it out (measured with Actual's kind of page on 127.0.0.1 and a public site in
 * the same profile): where each store keeps the origin, with the bytes around it that LevelDB and SQLite write.
 */
function agentProfile(dir: string, port = 5006) {
  const own = `http://127.0.0.1:${port}`
  put(dir, {
    [`IndexedDB/http_127.0.0.1_${port}.indexeddb.leveldb/000003.log`]: 'presupuesto',
    'IndexedDB/https_tienda.example_0.indexeddb.leveldb/000003.log': 'pedido',
    // A public site's own values may name addresses that only look like this Mac: never an origin of it.
    'Local Storage/leveldb/000003.log': `VERSION\x011\x00"_https://tienda.example\x00\x01server\x01http://127.0.0.10:80 http://localhost.example.com/ http://127.0.0.1.nip.io/\x00META:https://tienda.example\x00#_${own}\x00\x01server-url\x00META:${own}`,
    'Session Storage/000003.log': `namespace-5f1a-${own}/\x00map-0-tab`,
    'Service Worker/Database/000003.log': `.INITDATA_UNIQUE_ORIGIN:${own}/\x00REG:${own}/\x00\x08${own}/sw.js`,
    'File System/Origins/000003.log': `LAST_PATH\x00ORIGIN:https_tienda.example_0\x00ORIGIN:http_127.0.0.1_${port}`,
    'Service Worker/CacheStorage/3e4c2c12/index.txt': `\n\x16${own}\x12\x04v1`,
    'WebStorage/QuotaManager': `SQLite format 3\x00${own}/\x01default\x00https://tienda.example/\x01default`,
    // Cookies keep the host and never the port.
    Cookies: 'SQLite format 3\x00\x17127.0.0.1token\x15tienda.examplesid',
    // What is not a store of origins is not read, whatever it says.
    'Cache/Cache_Data/7dcd52d3d196f984_0': `1/0/${'http://localhost:9999'}/`,
    Preferences: '{"zoom":{"http://localhost:7777":1}}',
  })
}

test('the origins of this Mac a profile kept are found where Chromium keeps storage by origin, and nowhere else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  try {
    agentProfile(join(dir, 'a'))
    // The cookie of 127.0.0.1 goes with that origin: no other is added for it.
    assert.deepEqual(await loopbackOrigins(join(dir, 'a')), ['http://127.0.0.1:5006'])
    // localhost and [::1] as well, written as keys (after any byte) and as IndexedDB names Chromium gives them.
    put(join(dir, 'b'), { 'Local Storage/leveldb/000005.ldb': '\x00_http://localhost:3000\x00\x01k', 'IndexedDB/http_[__1]_8080.indexeddb.blob/1': 'x' })
    assert.deepEqual(await loopbackOrigins(join(dir, 'b')), ['http://[::1]:8080', 'http://localhost:3000'])
    // Only a cookie: the origin with no port stands for every port of that host.
    put(join(dir, 'c'), { 'Network/Cookies': 'SQLite format 3\x00\x0dlocalhostlh' })
    assert.deepEqual(await loopbackOrigins(join(dir, 'c')), ['http://localhost'])
    // A public site's profile, and an empty one.
    put(join(dir, 'd'), { 'Local Storage/leveldb/000003.log': 'META:https://tienda.example\x00', Cookies: 'tienda.example' })
    mkdirSync(join(dir, 'e'))
    assert.deepEqual([await loopbackOrigins(join(dir, 'd')), await loopbackOrigins(join(dir, 'e'))], [[], []])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a big store is read a piece at a time: the main process keeps its turns, and an origin across two pieces is whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  try {
    // 6 MB of a site's own values, with an origin of this Mac written right across the first piece's end (1 MiB).
    const filler = (n: number) => 'x'.repeat(n)
    const origin = 'http://127.0.0.1:5123'
    put(dir, { 'Local Storage/leveldb/000007.ldb': `${filler((1 << 20) - 10)}META:${origin}\x00${filler(5 << 20)}` })
    let turns = 0
    const tick = setInterval(() => turns++, 0)
    const found = await loopbackOrigins(dir).finally(() => clearInterval(tick))
    assert.deepEqual(found, [origin])
    assert.ok(turns >= 2, `the main process had ${turns} turn(s) while a 6 MB store was read`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Electron's session.fromPartition for the agents' profiles: what is asked of each. */
function agentSessions(fail?: (partition: string) => boolean) {
  const asked: Record<string, { storage: { origin: string; storages: string[] }[]; cache: { dataTypes: string[]; origins: string[] }[] }> = {}
  const fromPartition = (partition: string) => {
    const calls = (asked[partition] ??= { storage: [], cache: [] })
    return {
      clearStorageData: async (o: { origin: string; storages: string[] }) => {
        if (fail?.(partition)) throw new Error('sin sesión')
        calls.storage.push(o)
      },
      clearData: async (o: { dataTypes: string[]; origins: string[] }) => void calls.cache.push(o),
    }
  }
  return { asked, fromPartition }
}

/** A data folder with agents' profiles, one that never met this Mac, and partitions that are not agents'. */
function agentsData() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  const partitions = join(dir, 'Partitions')
  agentProfile(join(partitions, 'agent-agt_1'))
  agentProfile(join(partitions, 'faro-agent'), 5007)
  put(join(partitions, 'agent-agt_2'), { 'Local Storage/leveldb/000003.log': 'META:https://tienda.example\x00' })
  // Not an agent's profile: never asked here (Actual's own partition has its part, the others are none of this).
  agentProfile(join(partitions, 'faro-tailscale'))
  agentProfile(join(partitions, 'agent-'))
  return { dir, partitions }
}

test('once: Chromium clears the origins of this Mac in each agent\'s profile, and only there', async () => {
  const { dir } = agentsData()
  try {
    const s = agentSessions()
    const said: string[] = []
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m) }), 'forgotten')
    assert.deepEqual(Object.keys(s.asked).sort(), ['persist:agent-agt_1', 'persist:faro-agent'])
    assert.deepEqual(s.asked['persist:agent-agt_1'], { storage: [{ origin: 'http://127.0.0.1:5006', storages: [...LOOPBACK_STORAGES] }], cache: [{ dataTypes: ['cache'], origins: ['http://127.0.0.1:5006'] }] })
    assert.deepEqual(s.asked['persist:faro-agent']!.storage.map((c) => c.origin), ['http://127.0.0.1:5007'])
    assert.deepEqual([...LOOPBACK_STORAGES].sort(), ['cachestorage', 'cookies', 'filesystem', 'indexdb', 'localstorage', 'serviceworkers'])
    assert.ok(existsSync(join(dir, AGENTS_MARKER)))
    assert.equal(existsSync(join(dir, AGENTS_PROGRESS)), false, 'once done, the progress goes')
    assert.ok(said.length === 2 && said.every((m) => !/presupuesto|token|tienda/.test(m)), 'the log names no data')
    // The next start: done, and no profile is opened again.
    const again = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: again.fromPartition }), 'already')
    assert.deepEqual(again.asked, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the agents\' part is its own: a Faro that already forgot Actual\'s window still clears their profiles', async () => {
  const { dir } = agentsData()
  try {
    writeFileSync(join(dir, FORGOTTEN_MARKER), 'done\n')
    const s = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition }), 'forgotten')
    assert.equal(Object.keys(s.asked).length, 2)
    // And the reverse: with the agents' part done, Actual's window still has its own.
    rmSync(join(dir, FORGOTTEN_MARKER))
    assert.equal(await forgetActualView({ dataDir: dir, fromPartition: sessions().fromPartition }), 'nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a profile Chromium could not clear is tried again at the next start; the ones done are not read again', async () => {
  const { dir } = agentsData()
  try {
    const s = agentSessions((p) => p === 'persist:agent-agt_1')
    const said: string[] = []
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m) }), 'failed')
    assert.equal(existsSync(join(dir, AGENTS_MARKER)), false)
    assert.deepEqual(s.asked['persist:faro-agent']!.storage.map((c) => c.origin), ['http://127.0.0.1:5007'])
    assert.ok(said.some((m) => m.startsWith('agent-agt_1:')))
    // What it finished is remembered: faro-agent is neither read nor opened again, only agent-agt_1 is.
    rmSync(join(dir, 'Partitions', 'faro-agent', 'Local Storage'), { recursive: true })
    put(join(dir, 'Partitions', 'faro-agent'), { 'Local Storage/leveldb/000009.log': 'META:http://127.0.0.1:6000' })
    const next = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: next.fromPartition }), 'forgotten')
    assert.deepEqual(Object.keys(next.asked), ['persist:agent-agt_1'])
    assert.ok(existsSync(join(dir, AGENTS_MARKER)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a profile that keeps failing is given up after three starts, said once, and nothing is read again after that', async () => {
  const { dir } = agentsData()
  try {
    const said: string[] = []
    const run = (s: ReturnType<typeof agentSessions>) => forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m) })
    const starts: string[] = []
    const opened: string[][] = []
    for (let i = 0; i < 4; i++) {
      const s = agentSessions((p) => p === 'persist:agent-agt_1')
      starts.push(await run(s))
      opened.push(Object.keys(s.asked).sort())
    }
    assert.deepEqual(starts, ['failed', 'failed', 'failed', 'nothing'])
    // The first start does every profile; the next two only the failing one; the fourth gives it up without reading it.
    assert.deepEqual(opened, [['persist:agent-agt_1', 'persist:faro-agent'], ['persist:agent-agt_1'], ['persist:agent-agt_1'], []])
    assert.equal(said.filter((m) => /given up/.test(m)).length, 1)
    assert.ok(existsSync(join(dir, AGENTS_MARKER)))
    assert.equal(await run(agentSessions()), 'already')
    assert.equal(said.filter((m) => /given up/.test(m)).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the start never waits longer than the patience: a clearing that never ends is left behind, and counts as a try', async () => {
  const { dir } = agentsData()
  try {
    const hang = () => ({ clearStorageData: () => new Promise<void>(() => {}), clearData: async () => {} })
    for (let i = 0; i < AGENTS_TRIES; i++) {
      const began = Date.now()
      assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: hang, patienceMs: 50 }), 'unfinished')
      assert.ok(Date.now() - began < 2_000, 'the start went on')
    }
    assert.equal(existsSync(join(dir, AGENTS_MARKER)), false)
    // agent-agt_1 hung each time and is given up; the rest is done with Chromium answering again.
    const said: string[] = []
    const s = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition, log: (m) => said.push(m) }), 'forgotten')
    assert.deepEqual(Object.keys(s.asked), ['persist:faro-agent'])
    assert.ok(said.some((m) => m === `agent-agt_1: given up after ${AGENTS_TRIES} starts`))
    assert.ok(existsSync(join(dir, AGENTS_MARKER)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a damaged progress file reads as nothing done', async () => {
  const { dir } = agentsData()
  try {
    writeFileSync(join(dir, AGENTS_PROGRESS), '{"done": "agent-agt_1", "tries": {"agent-agt_1": "many"}, "gaveUp": [7]')
    const s = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition }), 'forgotten')
    assert.deepEqual(Object.keys(s.asked).sort(), ['persist:agent-agt_1', 'persist:faro-agent'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nothing outside the data folder is read: no link is followed, and a Partitions that leads elsewhere is left alone', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'faro-forget-actual-outside-'))
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  try {
    agentProfile(join(outside, 'agent-agt_9'))
    agentProfile(join(outside, 'kept'))
    const partitions = join(dir, 'Partitions')
    mkdirSync(partitions)
    // An agent's profile that is a link, and one whose stores are links: what they lead to is never read.
    symlinkSync(join(outside, 'agent-agt_9'), join(partitions, 'agent-agt_9'))
    const linked = join(partitions, 'agent-agt_3')
    mkdirSync(linked)
    for (const store of ['Local Storage', 'IndexedDB', 'Service Worker', 'File System', 'WebStorage']) symlinkSync(join(outside, 'kept', store), join(linked, store))
    symlinkSync(join(outside, 'kept', 'Cookies'), join(linked, 'Cookies'))
    assert.deepEqual(await loopbackOrigins(linked), [])
    const s = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition }), 'nothing')
    assert.deepEqual(s.asked, {})

    // Partitions itself leads out of the data folder: left alone, said once, not tried again at every start.
    const other = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
    try {
      symlinkSync(outside, join(other, 'Partitions'))
      const said: string[] = []
      const t = agentSessions()
      assert.equal(await forgetActualInAgents({ dataDir: other, fromPartition: t.fromPartition, log: (m) => said.push(m) }), 'outside')
      assert.deepEqual(t.asked, {})
      assert.equal(said.length, 1)
      assert.equal(await forgetActualInAgents({ dataDir: other, fromPartition: t.fromPartition, log: (m) => said.push(m) }), 'already')
      assert.equal(said.length, 1)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a pipe where a store or the cookies go is no store: nothing waits on it (audit 3, B060)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  try {
    mkdirSync(join(dir, 'Local Storage', 'leveldb'), { recursive: true })
    for (const f of ['Local Storage/leveldb/000003.log', 'Cookies']) assert.equal(spawnSync('/usr/bin/mkfifo', [join(dir, f)]).status, 0)
    // In a child with a time limit: a read that blocks ends in red instead of hanging the suite.
    const code = `const { loopbackOrigins } = await import(${JSON.stringify(new URL('../src/forget-actual.ts', import.meta.url).href)}); console.log(JSON.stringify(await loopbackOrigins(${JSON.stringify(dir)})))`
    const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
    assert.equal(r.error, undefined, `a pipe blocked the read (${r.error?.message})`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), '[]')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a Faro with no profiles yet has nothing to clear, and is not asked again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-forget-actual-'))
  try {
    const s = agentSessions()
    assert.equal(await forgetActualInAgents({ dataDir: dir, fromPartition: s.fromPartition }), 'nothing')
    assert.deepEqual(s.asked, {})
    assert.ok(existsSync(join(dir, AGENTS_MARKER)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('main.ts clears the agents\' profiles before their cookies are written back and before their browser opens', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const ready = main.slice(main.indexOf('app.whenReady().then('))
  const at = ready.search(/forgetActualInAgents\(\{ dataDir: paths\.data\(\), fromPartition: \(partition\) => session\.fromPartition\(partition\)/)
  assert.ok(at > 0, 'main.ts calls it once Electron is ready')
  assert.ok(at < ready.indexOf('await encryptAgentCookies()') && at < ready.indexOf('new AgentBrowser('))
})
