import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LEGACY_KEEP_MS, LegacyKeychain, parseDump, SecretVault, SecretsUnavailable, type Cipher, type LegacyRead, type LegacySource } from '../src/secret-vault.ts'

/*
 * Faro's secret store (src/secret-vault.ts): one file encrypted with Faro's own key, and the one-time move of the old
 * /usr/bin/security Keychain items into it: read, write, read back, and only then delete; idempotent and safe to cut
 * short anywhere.
 */

/** Stand-in for safeStorage: a reversible wrapping with a marker, so a foreign or damaged file does not decrypt. */
function cipher(o: { available?: boolean; corruptReads?: () => boolean } = {}): Cipher & { writes: number } {
  const c = {
    writes: 0,
    available: async () => o.available ?? true,
    encrypt: async (plain: string) => {
      c.writes++
      return Buffer.from(`faro1:${Buffer.from(plain).toString('base64')}`)
    },
    decrypt: async (data: Buffer) => {
      const s = data.toString()
      if (!s.startsWith('faro1:')) throw new Error('Error while decrypting the ciphertext')
      const text = Buffer.from(s.slice(6), 'base64').toString()
      return { text: o.corruptReads?.() ? text.replace('"v":1', '"v":1,"x":0') : text }
    },
  }
  return c
}

/** The old Keychain items as a map name → value, with switches to make each step fail. */
function legacy(items: Record<string, string>, o: { listFails?: boolean; partial?: boolean; failRead?: string[]; failRemove?: () => boolean; orphans?: string[] } = {}) {
  const store = new Map(Object.entries(items))
  const orphans = new Set(o.orphans ?? [])
  const calls: string[] = []
  const source: LegacySource & { store: Map<string, string>; calls: string[]; orphans: Set<string> } = {
    store,
    calls,
    orphans,
    async names() {
      calls.push('names')
      return o.listFails ? null : { names: [...store.keys(), ...orphans], complete: !o.partial }
    },
    async read(name): Promise<LegacyRead> {
      calls.push(`read ${name}`)
      if (o.failRead?.includes(name)) return { status: 'error', message: 'security 36' }
      return store.has(name) ? { status: 'found', value: store.get(name)! } : { status: 'absent' }
    },
    async remove(name) {
      calls.push(`remove ${name}`)
      if (o.failRemove?.()) return false
      store.delete(name)
      orphans.delete(name)
      return true
    },
  }
  return source
}

const dir = () => mkdtempSync(join(tmpdir(), 'faro-secrets-'))

/** A clock the tests move: the first move happens at T0, the rollback window ends LEGACY_KEEP_MS later. */
const T0 = 1_800_000_000_000
const clock = (t = T0) => {
  const c = { t, now: () => c.t }
  return c
}
const AFTER = T0 + LEGACY_KEEP_MS + 1

describe('SecretVault', () => {
  test('moves every old Keychain item into the encrypted store and keeps the old ones for the rollback window; the file is ciphertext, 0600', async () => {
    const d = dir()
    const file = join(d, 'secrets.enc')
    const old = legacy({ 'vault:abc': '{"password":"hunter2"}', 'provider:deepseek': 'sk-test', 'proton:pass': '{"token":"t"}' })
    const c = clock()
    const v = new SecretVault({ file, cipher: cipher(), legacy: old, now: c.now })
    await v.open()
    assert.equal(v.movedAt, T0)
    assert.equal(v.migrated, false)
    assert.equal(old.store.size, 3, 'the old items stay: the previous Faro still finds them')
    assert.ok(!old.calls.some((x) => x.startsWith('remove')))
    assert.equal(await v.get('vault:abc'), '{"password":"hunter2"}')
    assert.equal(await v.get('provider:deepseek'), 'sk-test')
    const raw = readFileSync(file, 'utf8')
    assert.ok(raw.startsWith('faro1:') && !raw.includes('hunter2') && !raw.includes('sk-test'))
    assert.equal(statSync(file).mode & 0o777, 0o600)
    rmSync(d, { recursive: true, force: true })
  })

  test('inside the window a start reads nothing from the old items; the first start after it deletes them all', async () => {
    const d = dir()
    const file = join(d, 'secrets.enc')
    const old = legacy({ 'vault:a': 'A', 'provider:x': 'X' })
    await new SecretVault({ file, cipher: cipher(), legacy: old, now: clock().now }).open()
    // 71 h later: no listing, no read, no delete; a miss is just a miss.
    old.calls.length = 0
    const during = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(T0 + LEGACY_KEEP_MS - 3_600_000).now })
    assert.equal(await during.get('vault:a'), 'A')
    assert.equal(await during.get('mcp:nothing'), undefined)
    assert.deepEqual(old.calls, [])
    assert.equal(old.store.size, 2)
    // After 72 h: deleted, and done for good.
    const after = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(AFTER).now })
    await after.open()
    assert.equal(after.migrated, true)
    assert.equal(old.store.size, 0)
    assert.ok(!old.calls.some((x: string) => x.startsWith('read')), 'nothing already in the store is copied again')
    old.calls.length = 0
    const later = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(AFTER + 10).now })
    assert.equal(await later.get('provider:x'), 'X')
    assert.deepEqual(old.calls, [])
    rmSync(d, { recursive: true, force: true })
  })

  test('inside the window, set and delete remove that one old copy at once, so an old value never comes back', async () => {
    const d = dir()
    const file = join(d, 'secrets.enc')
    const old = legacy({ 'vault:a': 'A', 'vault:b': 'B', 'vault:c': 'C' })
    const v = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock().now })
    await v.set('vault:b', 'B2')
    await v.delete('vault:c')
    assert.deepEqual([...old.store.keys()], ['vault:a'], 'only the untouched secret keeps its old copy')
    // Even if the previous Faro wrote those names again meanwhile, the store keeps its own values.
    old.store.set('vault:b', 'B-from-the-old-app')
    old.store.set('vault:new', 'N')
    const after = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(AFTER).now })
    assert.equal(await after.get('vault:b'), 'B2')
    assert.equal(await after.get('vault:c'), undefined)
    assert.equal(await after.get('vault:new'), 'N', 'a name the store lacked is moved before the old items go')
    assert.equal(old.store.size, 0)
    assert.equal(after.migrated, true)
    rmSync(d, { recursive: true, force: true })
  })

  test('deleting after the window cut short: the next start finishes it', async () => {
    const d = dir()
    const file = join(d, 'secrets.enc')
    let failing = true
    const old = legacy({ 'vault:a': 'A', 'vault:b': 'B' }, { failRemove: () => failing })
    await new SecretVault({ file, cipher: cipher(), legacy: old, now: clock().now }).open()
    const cut = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(AFTER).now })
    await cut.open()
    assert.equal(cut.migrated, false)
    assert.equal(old.store.size, 2)
    failing = false
    const next = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(AFTER + 60_000).now })
    await next.open()
    assert.equal(next.migrated, true)
    assert.equal(old.store.size, 0)
    assert.equal(await next.get('vault:a'), 'A')
    rmSync(d, { recursive: true, force: true })
  })

  test('a first move cut short before its write leaves nothing recorded; the next start does it all', async () => {
    const d = dir()
    const file = join(d, 'secrets.enc')
    const old = legacy({ 'vault:a': 'A' })
    let corrupt = true
    const c = cipher({ corruptReads: () => corrupt })
    const v = new SecretVault({ file, cipher: c, legacy: old, now: clock().now })
    await v.open()
    assert.equal(v.movedAt, undefined)
    corrupt = false
    const again = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(T0 + 5).now })
    await again.open()
    assert.equal(again.movedAt, T0 + 5, 'the window starts at the first move that was checked')
    assert.equal(await again.get('vault:a'), 'A')
    assert.equal(old.store.size, 1)
    rmSync(d, { recursive: true, force: true })
  })

  test('an old item that cannot be read now: the rest move, the window does not start, and it is retried', async () => {
    const d = dir()
    const file = join(d, 'secrets.enc')
    const old = legacy({ 'vault:a': 'A', 'vault:locked': 'L' }, { failRead: ['vault:locked'] })
    const v = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock().now })
    await v.open()
    assert.equal(v.movedAt, undefined)
    assert.equal(await v.get('vault:a'), 'A')
    const later = legacy({ 'vault:a': 'A-old', 'vault:locked': 'L' })
    const v2 = new SecretVault({ file, cipher: cipher(), legacy: later, now: clock(T0 + 1000).now })
    await v2.open()
    assert.equal(v2.movedAt, T0 + 1000)
    assert.equal(await v2.get('vault:locked'), 'L')
    assert.equal(await v2.get('vault:a'), 'A', 'already moved: not copied again')
    assert.ok(!later.calls.includes('read vault:a'))
    assert.equal(later.store.size, 2, 'kept for the window')
    rmSync(d, { recursive: true, force: true })
  })

  test('leftover pieces of an interrupted old write are kept through the window and deleted after; nothing is invented', async () => {
    const d = dir()
    const file = join(d, 's.enc')
    const old = legacy({ 'vault:a': 'A' }, { orphans: ['vault:half'] })
    const v = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock().now })
    await v.open()
    assert.equal(v.movedAt, T0)
    assert.equal(await v.get('vault:half'), undefined)
    const after = new SecretVault({ file, cipher: cipher(), legacy: old, now: clock(AFTER).now })
    await after.open()
    assert.equal(after.migrated, true)
    assert.equal(old.orphans.size, 0)
    assert.equal(old.store.size, 0)
    rmSync(d, { recursive: true, force: true })
  })

  test('nothing in the old store: done at once, nothing to keep', async () => {
    const d = dir()
    const v = new SecretVault({ file: join(d, 's.enc'), cipher: cipher(), legacy: legacy({}), now: clock().now })
    await v.open()
    assert.equal(v.migrated, true)
    rmSync(d, { recursive: true, force: true })
  })

  test('when the old items cannot be listed, each secret is still found (and moved) the first time it is asked for', async () => {
    const d = dir()
    const old = legacy({ 'provider:venice': 'vk' }, { listFails: true })
    const v = new SecretVault({ file: join(d, 's.enc'), cipher: cipher(), legacy: old, now: clock().now })
    await v.open()
    assert.equal(v.movedAt, undefined)
    assert.equal(await v.get('provider:venice'), 'vk')
    assert.equal(old.store.size, 1, 'kept, like every old item, until the window is over')
    assert.equal(await v.get('provider:nothing'), undefined)
    rmSync(d, { recursive: true, force: true })
  })

  test('a listing that stopped part way: what it showed moves, but the window does not start', async () => {
    const d = dir()
    const old = legacy({ 'vault:a': 'A' }, { partial: true })
    const v = new SecretVault({ file: join(d, 's.enc'), cipher: cipher(), legacy: old, now: clock().now })
    await v.open()
    assert.equal(v.movedAt, undefined)
    assert.equal(await v.get('vault:a'), 'A')
    rmSync(d, { recursive: true, force: true })
  })

  test('the Keychain key unavailable: nothing opens, the file is not touched, and a later call tries again', async () => {
    const d = dir()
    const file = join(d, 's.enc')
    await new SecretVault({ file, cipher: cipher() }).set('vault:a', 'A')
    const before = readFileSync(file)
    const old = legacy({ 'vault:b': 'B' })
    let available = false
    const c = cipher()
    c.available = async () => available
    const v = new SecretVault({ file, cipher: c, legacy: old, now: clock().now })
    await assert.rejects(v.get('vault:a'), SecretsUnavailable)
    assert.deepEqual(readFileSync(file), before)
    assert.deepEqual(old.calls, [], 'the old items are not touched before the store can be written')
    available = true
    assert.equal(await v.get('vault:a'), 'A')
    assert.equal(await v.get('vault:b'), 'B')
    rmSync(d, { recursive: true, force: true })
  })

  test('a store that does not decrypt (another key) is set aside, never overwritten, and Faro starts empty', async () => {
    const d = dir()
    const file = join(d, 's.enc')
    writeFileSync(file, 'not-ours')
    const v = new SecretVault({ file, cipher: cipher() })
    assert.equal(await v.get('vault:a'), undefined)
    await v.set('vault:a', 'A')
    const aside = readdirSync(d).filter((f) => f.startsWith('s.enc.unreadable-'))
    assert.equal(aside.length, 1)
    assert.equal(readFileSync(join(d, aside[0]!), 'utf8'), 'not-ours')
    rmSync(d, { recursive: true, force: true })
  })

  /** A cipher with a key the test can change: what one key wrote, another does not open. */
  const keyed = (state: { key: string }): Cipher => ({
    available: async () => true,
    encrypt: async (plain: string) => Buffer.from(`${state.key}:${Buffer.from(plain).toString('base64')}`),
    decrypt: async (data: Buffer) => {
      const s = data.toString()
      if (!s.startsWith(`${state.key}:`)) throw new Error('Error while decrypting the ciphertext')
      return { text: Buffer.from(s.slice(state.key.length + 1), 'base64').toString() }
    },
  })

  test('a store set aside is told to her, and a later start whose key is back recovers it (B047)', async () => {
    const d = dir()
    const file = join(d, 's.enc')
    const key = { key: 'old' }
    await new SecretVault({ file, cipher: keyed(key) }).set('provider:openai', 'sk-one')
    // The Keychain item is reset: this start cannot open the store. She is told, and Faro starts empty.
    key.key = 'reset'
    let told = 0
    const log: string[] = []
    const v = new SecretVault({ file, cipher: keyed(key), onUnreadable: () => void told++, log: (m) => void log.push(m) })
    assert.equal(await v.get('provider:openai'), undefined)
    assert.equal(told, 1)
    assert.equal(readdirSync(d).filter((f) => f.startsWith('s.enc.unreadable-')).length, 1)
    // A start under the same key tells nothing more: the copy is waiting and still does not open.
    assert.equal(await new SecretVault({ file, cipher: keyed(key), onUnreadable: () => void told++ }).get('provider:openai'), undefined)
    assert.equal(told, 1)
    // The right key returns: the secrets are back, and the copy that held them is gone.
    key.key = 'old'
    const back = new SecretVault({ file, cipher: keyed(key), onUnreadable: () => void told++, log: (m) => void log.push(m) })
    assert.equal(await back.get('provider:openai'), 'sk-one')
    assert.equal(told, 1)
    assert.deepEqual(readdirSync(d).filter((f) => f.includes('unreadable')), [])
    assert.ok(log.some((m) => /recuperé/.test(m)), log.join('\n'))
    // And it is in the store for good: a start after that reads it from there.
    assert.equal(await new SecretVault({ file, cipher: keyed(key) }).get('provider:openai'), 'sk-one')
    rmSync(d, { recursive: true, force: true })
  })

  test('deletions survive unavailable aside copies, legacy failures and later restarts (C083)', async () => {
    const d = dir(), file = join(d, 's.enc'), good = cipher()
    try {
      const first = new SecretVault({ file, cipher: good })
      await first.set('vault:gone', 'deleted password')
      await first.set('provider:keep', 'retained key')
      let unavailable = true
      const flaky = { ...good, decrypt: async (data: Buffer) => {
        const result = await good.decrypt(data)
        if (unavailable && result.text.includes('deleted password')) throw new Error('temporarily unavailable')
        return result
      } }
      const old = legacy({ 'vault:gone': 'deleted password' }, { failRead: ['vault:gone'], failRemove: () => true })
      const during = new SecretVault({ file, cipher: flaky, legacy: old })
      await during.delete('vault:gone') // Even though the empty view does not have it.
      await during.set('provider:new', 'new key')
      unavailable = false
      const recovered = new SecretVault({ file, cipher: good, legacy: old })
      assert.equal(await recovered.get('vault:gone'), undefined)
      assert.equal(await recovered.get('provider:keep'), 'retained key')
      assert.equal(await recovered.get('provider:new'), 'new key')
      assert.deepEqual(readdirSync(d).filter(n => n.includes('unreadable')), [])
      assert.equal(await new SecretVault({ file, cipher: good }).get('vault:gone'), undefined)
      await recovered.set('vault:gone', 'explicitly recreated')
      assert.equal(await new SecretVault({ file, cipher: good }).get('vault:gone'), 'explicitly recreated')
    } finally { rmSync(d, { recursive: true, force: true }) }
  })

  test('a deletion also survives returning to an earlier encryption key (C083)', async () => {
    const d = dir(), file = join(d, 's.enc'), key = { key: 'old' }
    try {
      await new SecretVault({ file, cipher: keyed(key) }).set('vault:gone', 'old password')
      key.key = 'reset'
      await new SecretVault({ file, cipher: keyed(key) }).delete('vault:gone')
      key.key = 'old'
      const restored = new SecretVault({ file, cipher: keyed(key) })
      assert.equal(await restored.get('vault:gone'), undefined)
      assert.doesNotMatch(readFileSync(`${file}.deleted`, 'utf8'), /vault:gone|old password/)
      await restored.set('vault:gone', 'recreated password')
      key.key = 'unavailable again'
      assert.equal(await new SecretVault({ file, cipher: keyed(key) }).get('vault:gone'), undefined)
      key.key = 'old'
      assert.equal(await new SecretVault({ file, cipher: keyed(key) }).get('vault:gone'), 'recreated password')
    } finally { rmSync(d, { recursive: true, force: true }) }
  })

  test('a deletion record cut short by a power cut never locks the store: it is set aside and rebuilt from the store', async () => {
    const d = dir(), file = join(d, 's.enc'), good = cipher(), log: string[] = []
    try {
      const first = new SecretVault({ file, cipher: good })
      await first.set('provider:openai', 'sk-one')
      await first.set('vault:gone', 'old password')
      await first.delete('vault:gone')
      // What a crash before the bytes reached the disk leaves: the new name, with nothing in it.
      writeFileSync(`${file}.deleted`, '')
      let told = 0
      const after = new SecretVault({ file, cipher: good, log: (m) => void log.push(m), onUnreadable: () => void told++ })
      assert.equal(await after.get('provider:openai'), 'sk-one')
      assert.equal(await after.get('vault:gone'), undefined)
      await after.set('provider:new', 'sk-two')
      assert.equal(told, 0, 'the secrets themselves were never unreadable')
      assert.ok(log.some((m) => /registro de borrados/.test(m)), log.join('\n'))
      assert.equal(readdirSync(d).filter((n) => n.startsWith('s.enc.deleted.unreadable-')).length, 1, 'the damaged record is kept aside')
      // Rebuilt from the store's own list: valid again, and still without names.
      const rebuilt = JSON.parse(readFileSync(`${file}.deleted`, 'utf8'))
      assert.equal(rebuilt.length, 1)
      assert.match(rebuilt[0], /^[a-f0-9]{64}$/)
      assert.equal(await new SecretVault({ file, cipher: good }).get('provider:new'), 'sk-two')
      // Any other damage too (not JSON, not a list of hashes).
      writeFileSync(`${file}.deleted`, '["not a hash"]')
      assert.equal(await new SecretVault({ file, cipher: good }).get('provider:openai'), 'sk-one')
    } finally { rmSync(d, { recursive: true, force: true }) }
  })

  test('the deletion record reaches the disk before a delete returns (file and folder synced)', async () => {
    const d = dir(), file = join(d, 's.enc')
    const fs = (await import('node:fs')).default
    const { syncBuiltinESMExports } = await import('node:module')
    const original = fs.fsyncSync
    const synced: { ino: number; folder: boolean }[] = []
    try {
      const v = new SecretVault({ file, cipher: cipher() })
      await v.set('vault:gone', 'old password')
      ;(fs as any).fsyncSync = (fd: number) => {
        const st = fs.fstatSync(fd)
        synced.push({ ino: st.ino, folder: st.isDirectory() })
        return original(fd)
      }
      syncBuiltinESMExports()
      await v.delete('vault:gone')
      const record = statSync(`${file}.deleted`).ino
      const i = synced.findIndex((x) => !x.folder && x.ino === record)
      assert.ok(i >= 0, 'the record file was synced')
      assert.ok(synced.slice(i + 1).some((x) => x.folder && x.ino === statSync(d).ino), 'and its folder after the rename')
    } finally {
      ;(fs as any).fsyncSync = original
      syncBuiltinESMExports()
      rmSync(d, { recursive: true, force: true })
    }
  })

  test('a superseded generation is deleted without a tombstone: an hourly refresh grows nothing', async () => {
    const d = dir(), file = join(d, 's.enc'), good = cipher()
    try {
      const v = new SecretVault({ file, cipher: good })
      for (let g = 1; g <= 30; g++) {
        await v.set(`provider:chatgpt:g${g}`, `session ${g}`)
        if (g > 1) await v.delete(`provider:chatgpt:g${g - 1}`, { superseded: true })
      }
      assert.equal(existsSync(`${file}.deleted`), false, 'no deletion record was written')
      const again = new SecretVault({ file, cipher: good })
      assert.equal(await again.get('provider:chatgpt:g29'), undefined)
      assert.equal(await again.get('provider:chatgpt:g30'), 'session 30')
      const stored = JSON.parse((await good.decrypt(readFileSync(file))).text)
      assert.deepEqual(stored.deleted ?? [], [], 'nor does the list inside the store grow')
      // A real deletion (signing out) still keeps its tombstone.
      await again.delete('provider:chatgpt:g30')
      assert.equal(JSON.parse(readFileSync(`${file}.deleted`, 'utf8')).length, 1)
    } finally { rmSync(d, { recursive: true, force: true }) }
  })

  test('legacy development plaintext moves once and only after an encrypted write verifies (C033)', async () => {
    const d = dir(), file = join(d, 's.enc'), plain = join(d, 'secrets.dev.json'), good = cipher()
    try {
      await new SecretVault({ file, cipher: good }).set('provider:current', 'encrypted current')
      writeFileSync(plain, JSON.stringify({ 'provider:current': 'old development key', 'vault:new': 'development password' }))
      const v = new SecretVault({ file, cipher: good, plaintextFile: plain })
      assert.equal(await v.get('provider:current'), 'encrypted current')
      assert.equal(await v.get('vault:new'), 'development password')
      assert.equal(existsSync(plain), false)
      assert.equal(await new SecretVault({ file, cipher: good }).get('vault:new'), 'development password')
      writeFileSync(plain, JSON.stringify({ 'provider:next': 'keep until verified' }))
      let told = 0
      const failing = { ...good, encrypt: async () => { throw new Error('disk unavailable') } }
      await new SecretVault({ file, cipher: failing, plaintextFile: plain, onPlaintextPending: () => told++ }).open()
      assert.equal(told, 1)
      assert.ok(existsSync(plain))
      await new SecretVault({ file, cipher: good, plaintextFile: plain }).open()
      assert.equal(existsSync(plain), false)
      assert.equal(await new SecretVault({ file, cipher: good }).get('provider:next'), 'keep until verified')
    } finally { rmSync(d, { recursive: true, force: true }) }
  })

  test('what the store holds now wins over a copy set aside, and a newer copy over an older one', async () => {
    const d = dir()
    const file = join(d, 's.enc')
    const key = { key: 'k' }
    const stored = async (name: string, items: Record<string, string>) => {
      const f = join(d, name)
      const v = new SecretVault({ file: f, cipher: keyed(key) })
      for (const [k, val] of Object.entries(items)) await v.set(k, val)
      return readFileSync(f)
    }
    writeFileSync(`${file}.unreadable-1700000000000`, await stored('a', { 'provider:x': 'older', 'vault:only-old': 'O' }))
    writeFileSync(`${file}.unreadable-1700000000001`, await stored('b', { 'provider:x': 'newer', 'provider:y': 'now-in-store-too' }))
    await new SecretVault({ file, cipher: keyed(key) }).set('provider:y', 'current')
    const v = new SecretVault({ file, cipher: keyed(key) })
    assert.equal(await v.get('provider:y'), 'current')
    assert.equal(await v.get('provider:x'), 'newer')
    assert.equal(await v.get('vault:only-old'), 'O')
    assert.deepEqual(readdirSync(d).filter((f) => f.includes('unreadable')), [])
    rmSync(d, { recursive: true, force: true })
  })

  test('a copy that still does not open stays where it is, and nothing is told again for it', async () => {
    const d = dir()
    const file = join(d, 's.enc')
    writeFileSync(`${file}.unreadable-1700000000000`, 'not-ours')
    let told = 0
    const v = new SecretVault({ file, cipher: cipher(), onUnreadable: () => void told++ })
    assert.equal(await v.get('vault:a'), undefined)
    assert.equal(told, 0)
    assert.equal(readFileSync(`${file}.unreadable-1700000000000`, 'utf8'), 'not-ours')
    rmSync(d, { recursive: true, force: true })
  })

  test('operations run one at a time: concurrent sets all land', async () => {
    const d = dir()
    const v = new SecretVault({ file: join(d, 's.enc'), cipher: cipher() })
    await Promise.all(Array.from({ length: 20 }, (_, i) => v.set(`vault:${i}`, String(i))))
    const v2 = new SecretVault({ file: join(d, 's.enc'), cipher: cipher() })
    for (let i = 0; i < 20; i++) assert.equal(await v2.get(`vault:${i}`), String(i))
    assert.ok(!existsSync(join(d, 's.enc.tmp')))
    rmSync(d, { recursive: true, force: true })
  })
})

describe('the old Keychain items', () => {
  const DUMP = `keychain: "/Users/x/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="Faro"
    "acct"<blob>="vault:abc#0"
    "svce"<blob>="Faro"
keychain: "/Users/x/Library/Keychains/login.keychain-db"
class: "genp"
attributes:
    "acct"<blob>="vault:abc#n"
    "svce"<blob>="Faro"
keychain: "/Users/x/Library/Keychains/login.keychain-db"
class: "genp"
attributes:
    "acct"<blob>="Faro"
    "svce"<blob>="Faro Safe Storage"
keychain: "/Users/x/Library/Keychains/login.keychain-db"
class: "genp"
attributes:
    "acct"<blob>="someone#0"
    "svce"<blob>="Other app"
keychain: "/Users/x/Library/Keychains/login.keychain-db"
class: "inet"
attributes:
    "acct"<blob>="proton:pass#0"
    "svce"<blob>="Faro"
keychain: "/Users/x/Library/Keychains/login.keychain-db"
class: "genp"
attributes:
    "acct"<blob>=0x70726F746F6E3A70617373236E  "proton:pass#n"
    "svce"<blob>="Faro"
`
  test('only service «Faro» generic passwords named <name>#<n> are Faro’s old secrets', () => {
    const found = parseDump(DUMP)
    assert.deepEqual([...found.keys()].sort(), ['proton:pass', 'vault:abc'])
    assert.deepEqual([...found.get('vault:abc')!].sort(), ['vault:abc#0', 'vault:abc#n'])
  })

  // A throwaway keychain in a temp folder (never the login keychain): the old format end to end through
  // /usr/bin/security, then the move.
  test('read, move and delete through /usr/bin/security on a throwaway keychain', { skip: process.platform !== 'darwin' || !existsSync('/usr/bin/security') }, async () => {
    const d = dir()
    const kc = join(d, 'test.keychain-db')
    const sec = (...args: string[]) => execFileSync('/usr/bin/security', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
    sec('create-keychain', '-p', 'throwaway', kc)
    try {
      // The old writer: base64, cut in 120-character chunks, then the count.
      const put = (name: string, value: string) => {
        const parts = Buffer.from(value).toString('base64').match(/.{1,120}/g) ?? ['']
        parts.forEach((p, i) => sec('add-generic-password', '-s', 'Faro', '-a', `${name}#${i}`, '-w', p, kc))
        sec('add-generic-password', '-s', 'Faro', '-a', `${name}#n`, '-w', String(parts.length), kc)
      }
      const long = JSON.stringify({ number: '4111111111111111', cvc: '123', note: 'x'.repeat(300) })
      put('vault:card', long)
      put('provider:deepseek', 'sk-test-key')
      sec('add-generic-password', '-s', 'Faro', '-a', 'vault:half#0', '-w', 'AAAA', kc)
      sec('add-generic-password', '-s', 'Somebody', '-a', 'keep#0', '-w', 'mine', kc)

      const file = join(d, 'secrets.enc')
      const v = new SecretVault({ file, cipher: cipher(), legacy: new LegacyKeychain({ keychain: kc }), now: clock().now })
      await v.open()
      assert.equal(v.movedAt, T0)
      assert.equal(await v.get('vault:card'), long)
      assert.equal(await v.get('provider:deepseek'), 'sk-test-key')
      assert.deepEqual([...parseDump(sec('dump-keychain', kc)).keys()].sort(), ['provider:deepseek', 'vault:card', 'vault:half'], 'kept for the rollback window')
      const after = new SecretVault({ file, cipher: cipher(), legacy: new LegacyKeychain({ keychain: kc }), now: clock(AFTER).now })
      await after.open()
      assert.equal(after.migrated, true)
      assert.equal(await after.get('vault:card'), long)
      const left = parseDump(sec('dump-keychain', kc))
      assert.equal(left.size, 0, 'no Faro item left in the keychain')
      assert.ok(parseDump(sec('dump-keychain', kc), 'Somebody').has('keep'), 'other services untouched')
    } finally {
      try {
        sec('delete-keychain', kc)
      } catch {}
      rmSync(d, { recursive: true, force: true })
    }
  })
})
