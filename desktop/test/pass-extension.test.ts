import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// Real PassExtension lifecycle, bundled in memory with Electron and the browser adapter replaced.
// No Electron process, Proton code, network, real profile or credentials are used.
const root = fileURLToPath(new URL('../', import.meta.url)), require = createRequire(import.meta.url)
// Public package identity only; fixtures contain no Proton application code or user data.
const publicKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAiZt8pKnvrDkvOuKzjfj1TtrPc0lwlUc/pvAOAoLmtQ9i5IdVisA7m4zqLKFONapyI3FWPsThpGRteYpLSgIf0LY8E2TGCHRDobYMLagS7OAbVySapvYCqj4LBQ7EOSYNVOEOUgyTAWqDB4udB6vgQXkRV6f2n2hAsAvrkutW1U4Unovg1zksp24bOTwyOxM5rJ6vbqGVzuhiblqaOpinmN+TQ53+8xCmVduWrQCMO3I+/hOPmw6S9nPMFj1Wsc+qIsNMCLT8kEGRGa51gw7ZK7TaYQ1MGB/O+lbUjcL5bjYYvcYXA7bL3Ol8vhSLN5yhhxox9w19O/+bwoyib4OAHQIDAQAB"
const entry = process.env.FARO_PASS_JUDGE_TARGET ?? join(root, 'src/pass-extension.ts')
const code = (await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'electron-chrome-extensions'], write: false, logLevel: 'silent' })).outputFiles[0]!.text
const PASS_ID = 'ghmbeldphafepmbegfdlkpapadhbakde'
type Cookie = { name: string; value: string; domain: string; path: string; secure: boolean; hostOnly: boolean }
/** A cookie as a site sets it: on its own host only, or (`wide`) for the whole domain. Fictional values. */
const cookie = (name: string, value: string, host: string, path = '/', wide = false): Cookie => ({ name, value, domain: wide ? `.${host}` : host, path, secure: true, hostOnly: !wide })
function fixture(t: TestContext, loader?: (path: string) => Promise<{ id: string }>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-pass-lifecycle-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const resources = join(dir, 'bundle', 'Contents', 'Resources'), source = join(resources, 'proton-pass'), profile = join(dir, 'profile')
  mkdirSync(join(source, '_metadata'), { recursive: true }); mkdirSync(profile)
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ key: publicKey, version: '1.43.0' }))
  writeFileSync(join(source, 'popup.html'), '<title>Synthetic only</title>')
  writeFileSync(join(source, 'worker.js'), 'synthetic worker')
  writeFileSync(join(source, '_metadata/verified_contents.json'), 'SEALED ORIGINAL')
  writeFileSync(join(profile, 'existing-session'), 'PRESERVE COOKIES AND STORAGE')
  const loads: string[] = [], removals: string[] = [], windows: any[] = []
  const loadsBySession = new Map<object, string[]>()
  function makeSession() {
    const ownedLoads: string[] = []
    // The profile's cookie jar and the origins whose stored data was cleared, as Electron's session keeps them.
    const jar: Cookie[] = [], cleared: string[] = [], failures = { remove: 0 }
    const ownedSession = { registerPreloadScript() {}, unregisterPreloadScript() {}, extensions: {
      async loadExtension(path: string) { loads.push(path); ownedLoads.push(path); return loader ? loader(path) : { id: PASS_ID } },
      removeExtension(id: string) { removals.push(id) },
    }, cookies: {
      async get() { return jar.map(c => ({ ...c })) },
      async remove(url: string, name: string) {
        if (failures.remove-- > 0) throw new Error('synthetic cookie failure')
        const at = new URL(url)
        for (const c of jar.filter(c => c.name === name && c.domain.replace(/^\./, '') === at.hostname && c.path === at.pathname)) jar.splice(jar.indexOf(c), 1)
      },
      async flushStore() {},
    }, clearStorageData(options?: { origin?: string }) { if (!options?.origin) throw new Error('must not clear the profile'); cleared.push(options.origin) }, jar, cleared, failures }
    loadsBySession.set(ownedSession, ownedLoads)
    return ownedSession
  }
  const session = makeSession()
  const sessions = new Set([session])
  class Window extends EventEmitter {
    destroyed = false
    webContents = Object.assign(new EventEmitter(), { id: windows.length + 1, setWindowOpenHandler() {}, isDestroyed: () => this.destroyed, getURL: () => `chrome-extension://${PASS_ID}/popup.html`, getTitle: () => 'Synthetic', close: () => this.destroy() })
    constructor(options: any) { super(); assert.ok(sessions.has(options.webPreferences.session)); windows.push(this) }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
    show() {} focus() {} async loadURL() {}
  }
  class Adapter { addTab() {} selectTab() {} }
  const electron = { app: { isPackaged: true, getPath: () => profile, getAppPath: () => root }, BrowserWindow: Window }
  const mod = { exports: {} as any }
  const execute = runInNewContext(`(function(require,module,exports,__dirname){${code}\n})`, { process: { ...process, resourcesPath: resources }, Buffer, URL, console, setTimeout, clearTimeout })
  execute((name: string) => name === 'electron' ? electron : name === 'electron-chrome-extensions' ? { ElectronChromeExtensions: Adapter } : require(name), mod, mod.exports, join(dir, 'dist'))
  const pass = new mod.exports.PassExtension(session)
  const copies = () => { const path = join(profile, 'runtimes/proton-pass-extension'); return existsSync(path) ? readdirSync(path) : [] }
  return { pass, source, profile, session, loads, loadsBySession, removals, windows, copies, exports: mod.exports, make: () => { const other = makeSession(); sessions.add(other); return { pass: new mod.exports.PassExtension(other), session: other } } }
}

test('PassExtension loads a private copy; Chromium metadata removal cannot invalidate the signed bundle', async t => {
  const f = fixture(t, async path => { rmSync(join(path, '_metadata/verified_contents.json')); return { id: PASS_ID } })
  await f.pass.start('conversation', true)
  assert.equal(readFileSync(join(f.source, '_metadata/verified_contents.json'), 'utf8'), 'SEALED ORIGINAL')
  assert.notEqual(f.loads[0], f.source); assert.equal(f.pass.phase, 'active'); assert.equal(f.windows.length, 1)
  assert.equal(JSON.parse(readFileSync(join(f.loads[0]!, 'manifest.json'), 'utf8')).key, publicKey)
  await f.pass.stop(); assert.deepEqual(f.copies(), [])
  assert.equal(readFileSync(join(f.profile, 'existing-session'), 'utf8'), 'PRESERVE COOKIES AND STORAGE')
})

test('two callers opening the same extension join one complete working copy', async t => {
  let release!: () => void, entered!: () => void
  const wait = new Promise<void>(r => { release = r }), ready = new Promise<void>(r => { entered = r })
  const f = fixture(t, async path => { assert.equal(readFileSync(join(path, 'worker.js'), 'utf8'), 'synthetic worker'); entered(); await wait; return { id: PASS_ID } })
  const first = f.pass.start('conversation', true), second = f.pass.start('conversation', true)
  await ready; assert.equal(f.loads.length, 1); release(); await Promise.all([first, second])
  assert.equal(f.windows.length, 1); await f.pass.stop(); assert.deepEqual(f.copies(), [])
})

test('simultaneous closers wait for a late load before deleting its assets', async t => {
  let release!: () => void, entered!: () => void
  const wait = new Promise<void>(r => { release = r }), ready = new Promise<void>(r => { entered = r })
  const f = fixture(t, async path => { entered(); await wait; assert.ok(existsSync(join(path, 'worker.js'))); return { id: PASS_ID } })
  const opening = f.pass.start('conversation', true); await ready
  const a = f.pass.stop(), b = f.pass.stop(); await Promise.resolve()
  assert.ok(existsSync(f.loads[0]!)); release(); await Promise.all([opening, a, b])
  assert.equal(f.pass.phase, 'idle'); assert.equal(f.windows.length, 0); assert.deepEqual(f.copies(), [])
  assert.equal(f.removals.at(-1), PASS_ID)
})

test('stop before preparation finishes never loads the late copy', async t => {
  const f = fixture(t), opening = f.pass.start('conversation', true)
  await Promise.all([f.pass.stop(), opening])
  assert.equal(f.loads.length, 0); assert.equal(f.pass.phase, 'idle'); assert.deepEqual(f.copies(), [])
})

test('a failed load cleans only its copy and a later attempt starts fresh', async t => {
  let fail = true
  const f = fixture(t, async () => { if (fail) throw new Error('synthetic failure'); return { id: PASS_ID } })
  await assert.rejects(f.pass.start('conversation', true)); assert.equal(f.pass.phase, 'idle'); assert.deepEqual(f.copies(), [])
  fail = false; await f.pass.start('conversation', true); assert.notEqual(f.loads[0], f.loads[1]); await f.pass.stop()
  assert.deepEqual(f.copies(), []); assert.equal(readFileSync(join(f.source, '_metadata/verified_contents.json'), 'utf8'), 'SEALED ORIGINAL')
  assert.equal(readFileSync(join(f.profile, 'existing-session'), 'utf8'), 'PRESERVE COOKIES AND STORAGE')
})

test('independent sessions never share mutable unpacked assets', async t => {
  const f = fixture(t), other = f.make()
  await Promise.all([f.pass.start('one', true), other.pass.start('two', true)])
  assert.equal(new Set(f.loads).size, 2)
  const firstLoads = f.loadsBySession.get(f.session)!, otherLoads = f.loadsBySession.get(other.session)!
  assert.equal(firstLoads.length, 1); assert.equal(otherLoads.length, 1)
  const firstPath = firstLoads[0]!, otherPath = otherLoads[0]!
  assert.notEqual(firstPath, otherPath)
  rmSync(join(firstPath, '_metadata/verified_contents.json'))
  assert.ok(existsSync(join(otherPath, '_metadata/verified_contents.json')))
  await f.pass.stop(); assert.equal(existsSync(firstPath), false); assert.ok(existsSync(otherPath))
  await other.pass.stop(); assert.deepEqual(f.copies(), [])
})

// ── What closing the Pass view leaves of Proton's web in the profile (clearProtonSessions) ──

const names = (jar: Cookie[]) => jar.map(c => `${c.name}@${c.domain}`).sort()

test('closing Pass ends the Proton web session its sign-in started and leaves the one she already had in the profile', async t => {
  const f = fixture(t), { jar, cleared } = f.session
  // She is signed in to Proton's web mail in this agent's profile; other sites' cookies live there too.
  jar.push(cookie('AUTH-mail1', 'a1', 'mail.proton.me', '/api/'), cookie('REFRESH-mail1', 'r1', 'mail.proton.me', '/api/auth/refresh'), cookie('Tag', 'default', 'mail.proton.me'),
    cookie('sid', 'shop', 'shop.example'), cookie('x', '1', 'notproton.me'), cookie('y', '1', 'proton.me.evil.example'))
  await f.pass.start('conversation', true)
  // Signing in to the extension goes through Proton's account page: a web session of its own appears there, and a
  // cookie she had is given another value.
  jar.push(cookie('AUTH-pass9', 'a9', 'account.proton.me', '/api/'), cookie('REFRESH-pass9', 'r9', 'account.proton.me', '/api/auth/refresh'), cookie('Session-Id', 's9', 'proton.me', '/', true), cookie('AUTH-pass9', 'a9', 'pass.proton.me', '/api/'))
  jar.find(c => c.name === 'Tag')!.value = 'changed'
  await f.pass.stop(); await f.pass.endWebSessions()
  // New or changed since the view opened: gone. Hers, untouched since: still there. Nobody else's cookie is looked at.
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me', 'REFRESH-mail1@mail.proton.me', 'sid@shop.example', 'x@notproton.me', 'y@proton.me.evil.example'])
  // Stored data goes only where the profile had nothing: never her mail's, never the extension's own, never the whole profile.
  assert.ok(!cleared.includes('https://mail.proton.me'), 'her web mail was signed out')
  assert.ok(cleared.includes('https://account.proton.me') && cleared.includes('https://pass.proton.me') && cleared.includes('https://proton.me'))
  assert.ok(cleared.every(origin => /^https:\/\/([a-z-]+\.)?(proton\.(me|dev|black|pink)|protontech\.ch)$/.test(origin)), cleared.join(' '))
})

test('a cookie she had for all of Proton covers every Proton origin under it: none of their stored data is cleared', async t => {
  const f = fixture(t), { jar, cleared } = f.session
  jar.push(cookie('Session-Id', 's1', 'proton.me', '/', true), cookie('AUTH-acct1', 'a1', 'account.proton.me', '/api/'))
  await f.pass.start('conversation', true)
  jar.push(cookie('AUTH-pass9', 'a9', 'account.proton.me', '/api/'))
  await f.pass.stop(); await f.pass.endWebSessions()
  assert.deepEqual(names(jar), ['AUTH-acct1@account.proton.me', 'Session-Id@.proton.me'])
  assert.deepEqual(cleared.filter(origin => origin.endsWith('proton.me')), [])
  // Another Proton domain she had nothing for is cleaned as always.
  assert.ok(cleared.includes('https://account.proton.dev'))
})

test('with no Proton session in the profile before, everything the sign-in left is removed', async t => {
  const f = fixture(t), { jar, cleared } = f.session
  jar.push(cookie('sid', 'shop', 'shop.example'))
  await f.pass.start('conversation', true)
  jar.push(cookie('AUTH-pass9', 'a9', 'account.proton.me', '/api/'), cookie('Session-Id', 's9', 'proton.me', '/', true), cookie('Tag', 'default', 'lumo.proton.me'))
  await f.pass.stop(); await f.pass.endWebSessions()
  assert.deepEqual(names(jar), ['sid@shop.example'])
  for (const origin of ['https://proton.me', 'https://account.proton.me', 'https://pass.proton.me', 'https://pass-api.proton.me', 'https://lumo.proton.me']) assert.ok(cleared.includes(origin), origin)
})

test('a cleanup that failed is finished later, also when Pass was opened again in between: what the first view left is never taken for hers', async t => {
  const f = fixture(t), { jar, failures } = f.session
  jar.push(cookie('AUTH-mail1', 'a1', 'mail.proton.me', '/api/'))
  await f.pass.start('conversation', true)
  jar.push(cookie('AUTH-pass9', 'a9', 'account.proton.me', '/api/'))
  await f.pass.stop()
  failures.remove = 1
  await assert.rejects(f.pass.endWebSessions(), /synthetic cookie failure/)
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me', 'AUTH-pass9@account.proton.me'])
  // Opened again before a cleanup succeeded: the profile's «before» is still the one of the first view.
  await f.pass.start('conversation', true); await f.pass.stop(); await f.pass.endWebSessions()
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me'])
  // Cleaned: the next view starts from the profile as it is now.
  jar.push(cookie('Tag', 'default', 'mail.proton.me'))
  await f.pass.start('conversation', true); await f.pass.stop(); await f.pass.endWebSessions()
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me', 'Tag@mail.proton.me'])
})

test('a view that never opened made no web session: nothing is removed or cleared', async t => {
  const f = fixture(t), { jar, cleared } = f.session
  jar.push(cookie('AUTH-mail1', 'a1', 'mail.proton.me', '/api/'))
  await f.pass.endWebSessions()
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me']); assert.deepEqual(cleared, [])
})

// ── A Pass view open when Faro ends: a quit, an update's restart, a kill or a crash runs no cleanup ──

test('a Pass view open when Faro ends: the next start ends the session the extension\'s sign-in left, and leaves hers', async t => {
  const f = fixture(t), { jar } = f.session
  const kept = { file: join(f.profile, 'pass-web', 'agent-a1.json'), partition: 'persist:agent-a1' }
  jar.push(cookie('AUTH-mail1', 'valor-de-ella', 'mail.proton.me', '/api/'), cookie('sid', 'shop', 'shop.example'))
  const pass = new f.exports.PassExtension(f.session, kept)
  await pass.start('conversation', true)
  // The picture is on disk while the view is open: where each cookie lives and a digest of its value, never the value.
  const saved = readFileSync(kept.file, 'utf8')
  assert.equal(JSON.parse(saved).partition, 'persist:agent-a1')
  assert.ok(saved.includes('mail.proton.me') && !saved.includes('valor-de-ella'), saved)
  jar.push(cookie('AUTH-pass9', 'a9', 'account.proton.me', '/api/'), cookie('Session-Id', 's9', 'proton.me', '/', true))
  // Faro ends here: nothing of the view's own cleanup runs. At the next start, before anything uses the profile:
  const asked: string[] = []
  await f.exports.endLeftoverWebSessions(join(f.profile, 'pass-web'), (partition: string) => (asked.push(partition), partition === kept.partition ? f.session : undefined))
  assert.deepEqual(asked, ['persist:agent-a1'])
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me', 'sid@shop.example'])
  assert.equal(existsSync(kept.file), false)
  // Nothing left to do: a second start finds nothing.
  await f.exports.endLeftoverWebSessions(join(f.profile, 'pass-web'), () => { throw new Error('nothing to ask') })
})

test('the picture on disk goes with a cleanup that worked; one that failed stands for the next view, also after a restart', async t => {
  const f = fixture(t), { jar, failures } = f.session
  const kept = { file: join(f.profile, 'pass-web', 'agent-a2.json'), partition: 'persist:agent-a2' }
  jar.push(cookie('AUTH-mail1', 'a1', 'mail.proton.me', '/api/'))
  let pass = new f.exports.PassExtension(f.session, kept)
  await pass.start('conversation', true)
  jar.push(cookie('AUTH-pass9', 'a9', 'account.proton.me', '/api/'))
  await pass.stop(); failures.remove = 1
  await assert.rejects(pass.endWebSessions(), /synthetic cookie failure/)
  assert.ok(existsSync(kept.file), 'the picture stays while its cleanup has not worked')
  // A restart: a new view of the same profile takes the picture on disk, not the profile as it is now.
  pass = new f.exports.PassExtension(f.session, kept)
  await pass.start('conversation', true); await pass.stop(); await pass.endWebSessions()
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me'])
  assert.equal(existsSync(kept.file), false)
  // A picture of a profile that is not an agent's, or that cannot be read, goes without touching anything.
  mkdirSync(join(f.profile, 'pass-web'), { recursive: true })
  writeFileSync(join(f.profile, 'pass-web', 'otro.json'), JSON.stringify({ partition: 'persist:otro', cookies: [] }))
  writeFileSync(join(f.profile, 'pass-web', 'roto.json'), '{')
  await f.exports.endLeftoverWebSessions(join(f.profile, 'pass-web'), () => undefined)
  assert.deepEqual(readdirSync(join(f.profile, 'pass-web')), [])
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me'])
})

test('the picture is written and read only as a plain file of its own: a link at its name or at any temporary name never reaches faro.db', async t => {
  const f = fixture(t), { jar } = f.session
  const dir = join(f.profile, 'runtimes', 'pass-web')
  mkdirSync(dir, { recursive: true })
  const db = join(f.profile, 'faro.db')
  writeFileSync(db, 'BASE DE DATOS')
  const kept = { file: join(dir, 'agent-a3.json'), partition: 'persist:agent-a3' }
  // What a boxed process could have put there: a link at the picture's own name and at the name the old code used.
  symlinkSync(db, kept.file)
  symlinkSync(db, `${kept.file}.${process.pid}.tmp`)
  jar.push(cookie('AUTH-mail1', 'a1', 'mail.proton.me', '/api/'))
  // A link at the picture's name is not read as one: the profile as it is now is taken.
  const pass = new f.exports.PassExtension(f.session, kept)
  await pass.start('conversation', true)
  assert.equal(readFileSync(db, 'utf8'), 'BASE DE DATOS')
  assert.equal(lstatSync(kept.file).isSymbolicLink(), false)
  assert.equal(JSON.parse(readFileSync(kept.file, 'utf8')).partition, 'persist:agent-a3')
  await pass.stop(); await pass.endWebSessions()
  assert.equal(readFileSync(db, 'utf8'), 'BASE DE DATOS')
  // A folder of pictures that is a link is not read at start; the old folder goes unread.
  const old = join(f.profile, 'pass-web')
  mkdirSync(old)
  writeFileSync(join(old, 'agent-a3.json'), JSON.stringify({ partition: 'persist:agent-a3', cookies: [] }))
  const linked = join(f.profile, 'enlazada')
  symlinkSync(old, linked)
  await f.exports.endLeftoverWebSessions(linked, () => { throw new Error('a linked folder is not read') })
  await f.exports.endLeftoverWebSessions(dir, () => undefined, old)
  assert.equal(existsSync(old), false)
  assert.deepEqual(names(jar), ['AUTH-mail1@mail.proton.me'])
})
