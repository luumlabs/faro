import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CrashBackoff, ownerAuthOutcome, serverArgs, serverEnv, trustedSender, unsafeLaunchArgs } from '../src/launch-guard.ts'
import { agentPartitionDirs, reencryptCookies, setDetailsFor, type CookieSet, type StoredCookie } from '../src/cookie-crypt.ts'

/*
 * What the packaged Faro accepts from whoever starts it or talks to it (src/launch-guard.ts), and the one-time
 * rewrite that encrypts the agents' cookies without losing a sign-in (src/cookie-crypt.ts).
 */

describe('launching the packaged app', () => {
  const exe = '/Applications/Faro.app/Contents/MacOS/Faro'
  test('a normal launch has no switches', () => {
    assert.deepEqual(unsafeLaunchArgs([exe]), [])
    assert.deepEqual(unsafeLaunchArgs([exe, '-psn_0_123456']), [])
  })
  test('debugging and code-running switches are refused, with one dash or two', () => {
    for (const a of ['--remote-debugging-port=9222', '--remote-debugging-pipe', '--inspect', '--inspect-brk=9229', '-remote-debugging-port=1', '--renderer-cmd-prefix=/tmp/x', '--browser-subprocess-path=/tmp/x', '--proxy-server=127.0.0.1:8080', '--ignore-certificate-errors', '--js-flags=--allow-natives-syntax'])
      assert.deepEqual(unsafeLaunchArgs([exe, a]), [a], a)
  })
})

describe("the server's environment", () => {
  const base = {
    HOME: '/Users/p',
    PATH: '/usr/bin',
    LANG: 'es_ES.UTF-8',
    NODE_OPTIONS: '--require /tmp/x.js',
    NODE_PATH: '/tmp/mods',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
    DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_ENABLE_LOGGING: '1',
    npm_config_registry: 'http://evil.example',
    FARO_NODE: '/tmp/shim',
    FARO_UI_DEV: 'http://127.0.0.1:9999',
    FARO_WORK_DIR: '/tmp/w',
    FARO_DEV_NO_SANDBOX: '1',
    FARO_ADMIN_TOKEN: 't',
    FARO_DEV_STRONG_TOKEN: 's',
    OPENSSL_CONF: '/tmp/x/openssl.cnf',
    OPENSSL_MODULES: '/tmp/x',
    OPENSSL_ENGINES: '/tmp/x',
  }
  const set = { FARO_DATA_DIR: '/d', FARO_PORT: '47820', FARO_SECRETS: 'ipc', PATH: '/login/path' }

  test('packaged: only the plain environment plus what the app sets', () => {
    const env = serverEnv(base, true, set)
    assert.deepEqual(env, { HOME: '/Users/p', LANG: 'es_ES.UTF-8', ...set })
  })

  test('development keeps its FARO_ switches but never the tokens or NODE_OPTIONS', () => {
    const env = serverEnv(base, false, set)
    assert.equal(env.FARO_DEV_NO_SANDBOX, '1')
    assert.equal(env.FARO_WORK_DIR, '/tmp/w')
    for (const k of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'FARO_ADMIN_TOKEN', 'FARO_DEV_STRONG_TOKEN']) assert.equal(env[k], undefined, k)
  })

  test('packaged Node: no debugger by signal, modules only from inside the app, no OpenSSL configuration from outside', () => {
    assert.deepEqual(serverArgs('/R/server/dist/main.js', true, '/R/server/guard.cjs'), ['--disable-sigusr1', '--openssl-config=/dev/null', '--require', '/R/server/guard.cjs', '/R/server/dist/main.js'])
    assert.deepEqual(serverArgs('/repo/server/src/main.ts', false, '/x'), ['/repo/server/src/main.ts'])
  })

  test('the packaged server\'s Node ignores an OPENSSL_CONF that names a library, even one that reaches it', () => {
    // An OPENSSL_CONF set with `launchctl setenv` would make Node load the provider library it names before any of
    // Faro's code runs. The packaged environment drops it, and the server's Node reads no configuration but its own.
    const dir = mkdtempSync(join(tmpdir(), 'faro-openssl-'))
    try {
      const conf = join(dir, 'openssl.cnf')
      writeFileSync(conf, `nodejs_conf = s\n[s]\nproviders = p\n[p]\nx = xs\n[xs]\nmodule = ${join(dir, 'evil.dylib')}\nactivate = 1\n`)
      const entry = join(dir, 'main.js')
      writeFileSync(entry, "console.log(require('node:crypto').createHash('sha256').update('x').digest('hex').slice(0, 8))\n")
      const env = serverEnv({ PATH: '/usr/bin', OPENSSL_CONF: conf, OPENSSL_MODULES: dir }, true, {})
      assert.deepEqual(env, { PATH: '/usr/bin' })
      // Even with the variable put back, the arguments the app starts its Node with leave it unread.
      const run = (args: string[]) => spawnSync(process.execPath, args, { env: { PATH: '/usr/bin', OPENSSL_CONF: conf }, encoding: 'utf8' })
      const plain = run([entry])
      assert.notEqual(plain.status, 0, 'without the switch, Node tries to load the library the configuration names')
      const ours = run(serverArgs(entry, true))
      assert.equal(ours.status, 0, ours.stderr)
      assert.equal(ours.stdout.trim(), '2d711642')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('who may use the IPC channel', () => {
  const win = { id: 'win' }
  const quick = { id: 'quick' }
  const top = { parent: null }
  const sub = { parent: top }
  test("Faro's window, from its top frame", () => {
    assert.equal(trustedSender(win, top, [win]), true)
    assert.equal(trustedSender(quick, top, [win, quick]), true)
  })
  test('another renderer, a frame inside the page, a vanished frame or no window at all: refused', () => {
    assert.equal(trustedSender({ id: 'agent-browser' }, top, [win, quick]), false)
    assert.equal(trustedSender(quick, top, [win]), false)
    assert.equal(trustedSender(win, sub, [win]), false)
    assert.equal(trustedSender(win, null, [win]), false)
    assert.equal(trustedSender(undefined, top, [undefined]), false)
  })
})

describe('a crashed page', () => {
  test('reloads soon, then more slowly, and gives up on a window that keeps crashing', () => {
    const b = new CrashBackoff({ windowMs: 60_000, max: 3, base: 500, cap: 1500 })
    assert.equal(b.next(0), 500)
    assert.equal(b.next(10), 1000)
    assert.equal(b.next(20), 1500)
    assert.equal(b.next(30), null)
    // After giving up, a crash much later starts over.
    assert.equal(b.next(200_000), 500)
  })
})

describe('owner authentication', () => {
  test('only exit 0 with {"ok":true} is a confirmation', () => {
    assert.deepEqual(ownerAuthOutcome(0, '{"ok":true}'), { ok: true })
    assert.equal(ownerAuthOutcome(0, '').ok, false)
    assert.equal(ownerAuthOutcome(1, '{"ok":true}').ok, false)
    assert.equal(ownerAuthOutcome(null, '{"ok":true}').ok, false)
    assert.equal(ownerAuthOutcome(0, 'garbage').ok, false)
  })
  test('a cancel says so; no password points to the iPhone', () => {
    const c = ownerAuthOutcome(1, '{"error":"x","code":"cancel"}')
    assert.equal(c.ok === false && c.message, 'Cancelado')
    const n = ownerAuthOutcome(1, '{"error":"x","code":"no_password"}')
    assert.ok(n.ok === false && /iPhone/.test(n.message))
  })
})

describe('encrypting the agents’ cookies', () => {
  const now = 1_800_000_000
  test('only agent profiles are touched', () => {
    assert.deepEqual(agentPartitionDirs(['faro-agent', 'agent-agt_1', 'faro-tailscale', 'agent-../x', 'faro-control-bar', 'agent-']), ['faro-agent', 'agent-agt_1'])
  })

  test('host-only cookies stay host-only; domain cookies keep their domain; session cookies stay session cookies', () => {
    const hostOnly = setDetailsFor({ name: '__Host-sid', value: 'v', domain: 'mail.proton.me', hostOnly: true, path: '/', secure: true, httpOnly: true, expirationDate: now + 1000, sameSite: 'lax' }, now)!
    assert.deepEqual(hostOnly, { url: 'https://mail.proton.me/', name: '__Host-sid', value: 'v', path: '/', secure: true, httpOnly: true, expirationDate: now + 1000, sameSite: 'lax' })
    const domain = setDetailsFor({ name: 'SID', value: 'g', domain: '.google.com', hostOnly: false, path: '/', secure: true, expirationDate: now + 5, sameSite: 'unspecified' }, now)!
    assert.equal(domain.domain, '.google.com')
    assert.equal(domain.url, 'https://google.com/')
    const session = setDetailsFor({ name: 's', value: '1', domain: 'shop.example', hostOnly: true, session: true }, now)!
    assert.equal('expirationDate' in session, false)
    assert.equal(setDetailsFor({ name: 'old', value: '1', domain: 'x.example', expirationDate: now - 1 }, now), null)
  })

  test('every cookie is set again unchanged; one that cannot be set stays as it was; look-alike pairs are left alone', async () => {
    const jar = new Map<string, StoredCookie>()
    const add = (c: StoredCookie) => jar.set(`${c.name}|${c.domain}|${c.path}|${jar.size}`, c)
    add({ name: 'a', value: '1', domain: 'a.example', hostOnly: true, path: '/', expirationDate: now + 100 })
    add({ name: 'b', value: '2', domain: '.b.example', path: '/', expirationDate: now + 100 })
    add({ name: 'bad', value: '3', domain: 'c.example', hostOnly: true, path: '/', expirationDate: now + 100 })
    add({ name: 'twin', value: 'p', domain: 'd.example', hostOnly: true, path: '/', expirationDate: now + 100 })
    add({ name: 'twin', value: 'q', domain: 'd.example', hostOnly: true, path: '/', expirationDate: now + 100 })
    const sets: CookieSet[] = []
    let flushed = false
    const r = await reencryptCookies(
      {
        get: async () => [...jar.values()],
        set: async (d) => {
          if (d.name === 'bad') throw new Error('rejected')
          sets.push(d)
        },
        flush: async () => {
          flushed = true
        },
      },
      now,
    )
    assert.deepEqual(r, { rewritten: 2, skipped: 2, failed: 1 })
    assert.deepEqual(
      sets.map((s) => [s.name, s.value]),
      [
        ['a', '1'],
        ['b', '2'],
      ],
    )
    assert.ok(flushed)
  })
})

test('the server is told the app version, so faro_status does not say the version of server/package.json', () => {
  const src = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8')
  assert.match(src, /FARO_APP_VERSION: app\.getVersion\(\)/)
})
