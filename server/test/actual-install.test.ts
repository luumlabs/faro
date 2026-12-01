import { PINS_FROZEN_AT } from '../src/services/pins.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { bus } from '../src/bus.ts'
import type { SecretStore } from '../src/secrets.ts'
import { sandboxAvailable, sandboxProfile, SANDBOX_EXEC } from '../src/tools/seatbelt.ts'
import {
  ACTUAL_IMAGE,
  ActualBusy,
  ActualInstaller,
  actualJson,
  appleRunArgs,
  bootstrapActual,
  rotateActualPassword,
  sameServer,
  CONTAINER_NAME,
  detectEngine,
  dockerRunArgs,
  engineName,
  friendlyFailure,
  imageRef,
  isLimaEndpoint,
  listenAddresses,
  loopbackOnly,
  type Exec,
  type ExecOptions,
  type ExecResult,
} from '../src/services/actual-install.ts'

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `faro-actual-${p}-`))
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' })
const fail = (stderr = 'error'): ExecResult => ({ code: 1, stdout: '', stderr })

class MemorySecrets implements SecretStore {
  data = new Map<string, string>()
  async get(name: string) {
    return this.data.get(name)
  }
  async set(name: string, value: string) {
    this.data.set(name, value)
  }
  async delete(name: string) {
    this.data.delete(name)
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A stand-in for Actual's sync server: health, info, bootstrap and login. */
function fakeActual() {
  const calls: { path: string; body: any; at: number }[] = []
  let hash: string | null = null
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path: url.pathname, body, at: Date.now() })
    switch (url.pathname) {
      case '/health':
        return json({ status: 'UP' })
      case '/info':
        return json({ build: { name: '@actual-app/sync-server', version: ACTUAL_IMAGE.tag } })
      case '/account/needs-bootstrap':
        return json({ status: 'ok', data: { bootstrapped: hash !== null } })
      case '/account/bootstrap':
        if (hash !== null) return json({ status: 'error', reason: 'already-bootstrapped' }, 400)
        hash = body.password
        return json({ status: 'ok', data: { token: 'tok-boot' } })
      case '/account/login': {
        if (!(body?.password && body.password === hash)) return json({ status: 'error', reason: 'invalid-password' }, 400)
        const token = `tok-${++logins}`
        sessions.add(token)
        return json({ status: 'ok', data: { token } })
      }
      case '/account/logout':
        sessions.delete(body?.token)
        return json({ status: 'ok', data: {} })
      case '/account/change-password':
        if (!sessions.has(body?.token) || body?.currentPassword !== hash) return json({ status: 'error', reason: 'unauthorized' }, 403)
        hash = body.password
        // Actual drops every password session with it.
        sessions.clear()
        return json({ status: 'ok', data: {} })
    }
    return json({}, 404)
  }) as typeof fetch
  let logins = 0
  const sessions = new Set<string>()
  return { fetch: f, calls, sessions, password: () => hash, preset: (p: string) => (hash = p) }
}

function captureEvents() {
  const events: any[] = []
  const off = bus.subscribe((e) => {
    if ((e.type as string) === 'actual.install') events.push(e)
  })
  return { events, off }
}

/** A fresh install that starts on a test port (5190–5199): the port picker never probes the person's own 5006. */
const freshRecord = (db: Db, port = 5192) => db.setSetting('actual.install', { runtime: 'docker', engine: null, port, installed: false, job: true, version: ACTUAL_IMAGE.tag, installedAt: null })

// ── Runtime detection ──────────────────────────────────────────────────────────────────────────────────────

function detectScene(files: string[], replies: (bin: string, args: string[]) => ExecResult) {
  const home = '/Users/ana'
  const calls: { bin: string; args: string[] }[] = []
  const exec: Exec = async (bin, args) => {
    calls.push({ bin, args })
    return replies(bin, args)
  }
  return { home, calls, deps: { exec, exists: (p: string) => files.includes(p), home, pathEnv: '' } }
}

test('detect: no engine on this Mac → null (Faro uses its sandbox)', async () => {
  const s = detectScene([], () => fail())
  assert.equal(await detectEngine(s.deps), null)
  assert.equal(s.calls.length, 0)
})

test('detect: Docker Desktop answering `docker info` is used, with its CLI path', async () => {
  const bin = '/Users/ana/.docker/bin/docker'
  const s = detectScene([bin], (_b, args) => {
    if (args[0] === 'context') return ok('unix:///Users/ana/.docker/run/docker.sock\n')
    if (args[0] === 'info') return ok('Docker Desktop|docker-desktop\n')
    return fail()
  })
  assert.deepEqual(await detectEngine(s.deps), { kind: 'docker', bin, name: 'Docker Desktop' })
})

test('detect: a docker CLI whose engine is closed is skipped; Apple container is next', async () => {
  const s = detectScene(['/usr/local/bin/docker', '/usr/local/bin/container'], (bin, args) => {
    if (bin.endsWith('/docker') && args[0] === 'context') return ok('unix:///Users/ana/.docker/run/docker.sock')
    if (bin.endsWith('/docker')) return fail('Cannot connect to the Docker daemon')
    if (bin.endsWith('/container') && args.join(' ') === 'system status') return ok('apiserver is running')
    return fail()
  })
  assert.deepEqual(await detectEngine(s.deps), { kind: 'apple', bin: '/usr/local/bin/container', name: 'contenedores de Apple' })
})

test('detect: Apple container installed but its service stopped → null', async () => {
  const s = detectScene(['/opt/homebrew/bin/container'], () => ({ code: 1, stdout: '', stderr: 'apiserver is not running' }))
  assert.equal(await detectEngine(s.deps), null)
})

test('detect: a Docker context inside ~/.lima (the person’s own VMs) is never contacted', async () => {
  const s = detectScene(['/opt/homebrew/bin/docker'], (_b, args) => {
    if (args[0] === 'context') return ok('unix:///Users/ana/.lima/docker-vm/sock/docker.sock')
    return ok('Ubuntu|docker-vm')
  })
  assert.equal(await detectEngine(s.deps), null)
  assert.ok(!s.calls.some((c) => c.args[0] === 'info'), 'docker info must not reach a Lima VM')
  assert.equal(isLimaEndpoint('unix:///Users/ana/.lima/x/sock/docker.sock', '/Users/ana'), true)
  assert.equal(isLimaEndpoint('unix:///Users/ana/.colima/default/docker.sock', '/Users/ana'), false)
  assert.equal(isLimaEndpoint('tcp://127.0.0.1:2375', '/Users/ana'), false)
})

test('detect: OrbStack and Colima are named as such', () => {
  assert.equal(engineName('OrbStack|orbstack', 'unix:///Users/ana/.orbstack/run/docker.sock'), 'OrbStack')
  assert.equal(engineName('Ubuntu 24.04 LTS|colima', 'unix:///Users/ana/.colima/default/docker.sock'), 'Colima')
  assert.equal(engineName('Docker Desktop|docker-desktop', ''), 'Docker Desktop')
  assert.equal(engineName('Debian|server', 'unix:///var/run/docker.sock'), 'Docker')
})

// ── The container command ──────────────────────────────────────────────────────────────────────────────────

const DATA = '/Users/ana/Library/Application Support/Faro/actual-server/data'

function flag(args: string[], name: string): string[] {
  const out: string[] = []
  args.forEach((a, i) => a === name && out.push(args[i + 1]!))
  return out
}

test('docker run: hardened, pinned by digest, published on 127.0.0.1 only', () => {
  const args = dockerRunArgs({ port: 5006, dataPath: DATA, uid: 501, gid: 20 })
  assert.equal(args[0], 'run')
  for (const f of ['--detach', '--read-only']) assert.ok(args.includes(f), f)
  assert.deepEqual(flag(args, '--cap-drop'), ['ALL'])
  assert.deepEqual(flag(args, '--security-opt'), ['no-new-privileges:true'])
  assert.deepEqual(flag(args, '--pids-limit'), ['256'])
  assert.deepEqual(flag(args, '--memory'), ['1g'])
  assert.deepEqual(flag(args, '--restart'), ['unless-stopped'])
  assert.deepEqual(flag(args, '--name'), [CONTAINER_NAME])
  assert.deepEqual(flag(args, '--user'), ['501:20'])
  assert.deepEqual(flag(args, '--publish'), ['127.0.0.1:5006:5006'])
  assert.ok(flag(args, '--tmpfs')[0]!.startsWith('/tmp:'))
  assert.deepEqual(flag(args, '--mount'), [`type=bind,source=${DATA},target=/data`])
  assert.ok(flag(args, '--env').includes('ACTUAL_ALLOWED_LOGIN_METHODS=password'))
  assert.ok(flag(args, '--health-cmd').length === 1)
  // The image is the last argument, by digest, never a moving tag.
  assert.equal(args.at(-1), imageRef())
  assert.match(imageRef(), /^docker\.io\/actualbudget\/actual-server@sha256:[a-f0-9]{64}$/)
  // No secret travels in the command line.
  assert.ok(!args.some((a) => /PASSWORD=|password=/i.test(a) && !a.includes('LOGIN_METHOD')))
})

test('docker run: never root, never a bad port or a path Docker would split', () => {
  assert.deepEqual(flag(dockerRunArgs({ port: 5007, dataPath: DATA, uid: 0, gid: 0 }), '--user'), ['1001:1001'])
  for (const port of [80, 47820, 47821, 70000, 5006.5]) assert.throws(() => dockerRunArgs({ port, dataPath: DATA, uid: 501, gid: 20 }), /Puerto/)
  for (const dataPath of ['relative/data', '/Users/ana/a,b/data', '/Users/ana/a:b/data', '/Users/ana/../x']) {
    assert.throws(() => dockerRunArgs({ port: 5006, dataPath, uid: 501, gid: 20 }), /carpeta/)
  }
})

test('Apple container run: also loopback-only, read-only, no capabilities', () => {
  const args = appleRunArgs({ port: 5010, dataPath: DATA, uid: 501, gid: 20 })
  assert.deepEqual(flag(args, '--publish'), ['127.0.0.1:5010:5006'])
  assert.deepEqual(flag(args, '--cap-drop'), ['ALL'])
  assert.ok(args.includes('--read-only'))
  assert.deepEqual(flag(args, '--volume'), [`${DATA}:/data`])
  assert.equal(args.at(-1), imageRef())
})

test('sandbox profile: a box may listen on its one loopback port and nowhere else', () => {
  const root = tmp('sb')
  const profile = sandboxProfile({ workDir: join(root, 'data', 'actual-server', 'data'), dataDir: join(root, 'data'), home: join(root, 'home'), network: 'internet', listen: 5006 })
  assert.match(profile, /\(deny network-bind\)\n\(allow network-bind \(local ip "localhost:5006"\)\)/)
  assert.match(profile, /\(deny network-outbound \(remote ip "localhost:\*"\)\)/)
  assert.doesNotMatch(sandboxProfile({ workDir: join(root, 'w'), dataDir: join(root, 'data'), home: join(root, 'home'), network: 'internet' }), /network-bind/)
  for (const listen of [80, 47820, 1.5]) assert.throws(() => sandboxProfile({ workDir: join(root, 'w'), dataDir: join(root, 'data'), home: join(root, 'home'), network: 'internet', listen }), /Puerto/)
  rmSync(root, { recursive: true, force: true })
})

test('sandboxed server: its listening sockets must be loopback only (Seatbelt pins only the port)', () => {
  assert.deepEqual(listenAddresses('p123\nf21\nn127.0.0.1:5006\n'), ['127.0.0.1:5006'])
  assert.equal(loopbackOnly(['127.0.0.1:5006', '[::1]:5006']), true)
  assert.equal(loopbackOnly(listenAddresses('p1\nf3\nn*:5006\n')), false)
  assert.equal(loopbackOnly(['192.168.1.54:5006']), false)
})

test('errors in plain Spanish, from output the person never sees', () => {
  assert.match(friendlyFailure('npm ERR! code ENOSPC', 'x'), /espacio/)
  assert.match(friendlyFailure('getaddrinfo ENOTFOUND registry.npmjs.org', 'x'), /conexión/)
  assert.equal(friendlyFailure('something odd', 'No pude instalar Actual.'), 'No pude instalar Actual.')
})

// ── Password ───────────────────────────────────────────────────────────────────────────────────────────────

test('bootstrap: a strong password is in the Keychain before Actual receives it, then Finanzas uses it', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  let storedWhenSent: string | undefined
  const f = (async (input: any, init?: RequestInit) => {
    if (String(input).endsWith('/account/bootstrap')) storedWhenSent = await secrets.get('actual:local')
    return actual.fetch(input, init)
  }) as typeof fetch
  assert.equal(await bootstrapActual('http://127.0.0.1:5006', secrets, f), 'new')
  const password = actual.password()!
  assert.match(password, /^[A-Za-z0-9_-]{43}$/) // 256 random bits
  assert.equal(storedWhenSent, password)
  assert.equal(await secrets.get('actual:local'), password)
  assert.equal(await secrets.get('actual:password'), password)
  // A second install keeping the data: no new password, the stored one still signs in.
  assert.equal(await bootstrapActual('http://127.0.0.1:5006', secrets, actual.fetch), 'existing')
  assert.equal(actual.password(), password)
  assert.equal(actual.calls.filter((c) => c.path === '/account/bootstrap').length, 1)
})

test('bootstrap: data from an Actual whose password Faro does not know is not overwritten', async () => {
  const actual = fakeActual()
  actual.preset('la-de-otra-persona')
  const secrets = new MemorySecrets()
  await assert.rejects(bootstrapActual('http://127.0.0.1:5006', secrets, actual.fetch), /contraseña que Faro no conoce/)
  assert.equal(await secrets.get('actual:password'), undefined)
  assert.equal(actual.calls.filter((c) => c.path === '/account/bootstrap').length, 0)
})

// ── The job, with a mocked engine ──────────────────────────────────────────────────────────────────────────

test('install with Docker: pulls the pinned image, runs it hardened, sets the password, connects Finanzas; uninstall restores', async () => {
  const root = tmp('docker')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  mkdirSync(join(home, '.docker', 'bin'), { recursive: true })
  const bin = join(home, '.docker', 'bin', 'docker')
  writeFileSync(bin, '') // never executed: exec is mocked
  const db = new Db(dataDir)
  const secrets = new MemorySecrets()
  // Someone else's Actual was connected before: it comes back on uninstall.
  db.setSetting('finance.actual', { serverURL: 'https://actual.example.com', syncId: 'abc' })
  await secrets.set('actual:password', 'la-anterior')
  const actual = fakeActual()
  const calls: string[][] = []
  let created = false
  const exec: Exec = async (file, args, opts?: ExecOptions) => {
    calls.push([file, ...args])
    if (file !== bin) return fail()
    const cmd = args.slice(0, 2).join(' ')
    if (args[0] === 'context') return ok(`unix://${home}/.docker/run/docker.sock`)
    if (args[0] === 'info') return ok('Docker Desktop|docker-desktop')
    if (cmd === 'container inspect') return created ? ok('running|actual') : fail('No such container')
    if (cmd === 'image inspect') return fail('No such image')
    if (args[0] === 'pull') {
      for (const l of ['aaaaaaaaaaaa: Pulling fs layer', 'bbbbbbbbbbbb: Pulling fs layer', 'aaaaaaaaaaaa: Pull complete', 'bbbbbbbbbbbb: Pull complete']) opts?.onLine?.(l)
      return ok()
    }
    if (args[0] === 'run') {
      created = true
      return ok('c0ffee')
    }
    return ok()
  }
  const notices: string[] = []
  freshRecord(db, 5190)
  const installer = new ActualInstaller({ db, secrets, dataDir, exec, fetch: actual.fetch, home, pathEnv: '', uid: 501, gid: 20, pollMs: 5, platform: 'darwin', notify: (t) => notices.push(t) })
  const { events, off } = captureEvents()
  try {
    const first = installer.install()
    assert.equal(first.busy, true)
    assert.equal(installer.install().busy, true, 'a second click joins the same install')
    await installer.settled()
    const s = installer.status()
    assert.equal(s.phase, 'ready', s.error ?? '')
    assert.equal(s.runtime, 'docker')
    assert.equal(s.engine, 'Docker Desktop')
    assert.equal(s.step, 3)
    assert.match(s.url!, /^http:\/\/127\.0\.0\.1:\d+$/)
    const port = new URL(s.url!).port

    const run = calls.find((c) => c[1] === 'run')!
    assert.ok(run, 'docker run was called')
    assert.equal(calls.filter((c) => c[1] === 'run').length, 1)
    assert.deepEqual(flag(run, '--publish'), [`127.0.0.1:${port}:5006`])
    assert.deepEqual(flag(run, '--cap-drop'), ['ALL'])
    assert.ok(run.includes('--read-only'))
    assert.equal(run.at(-1), imageRef())
    assert.deepEqual(flag(run, '--mount'), [`type=bind,source=${join(dataDir, 'actual-server', 'data')},target=/data`])
    assert.ok(calls.some((c) => c[1] === 'pull' && c[2] === imageRef()))

    // Finanzas points at it with the generated password; nobody typed anything.
    assert.deepEqual(db.setting('finance.actual', null), { serverURL: s.url })
    const password = actual.password()!
    assert.equal(await secrets.get('actual:password'), password)
    assert.equal(s.connected, true)
    assert.deepEqual(notices, ['Actual está listo'])

    // The password never reaches the UI, the events or the command lines.
    assert.ok(!JSON.stringify(s).includes(password))
    assert.ok(events.length > 2)
    assert.ok(!JSON.stringify(events).includes(password))
    assert.ok(!JSON.stringify(calls).includes(password))
    assert.ok(events.some((e) => e.status.phase === 'downloading'))
    assert.equal(events.at(-1).status.phase, 'ready')

    // Uninstall keeping the data: container and image go, Finanzas goes back to the previous Actual.
    await installer.uninstall({ deleteData: false })
    assert.ok(calls.some((c) => c[1] === 'rm' && c.includes('--force') && c.includes(CONTAINER_NAME)))
    assert.ok(calls.some((c) => c[1] === 'image' && c[2] === 'rm' && c[3] === imageRef()))
    assert.deepEqual(db.setting('finance.actual', null), { serverURL: 'https://actual.example.com', syncId: 'abc' })
    assert.equal(await secrets.get('actual:password'), 'la-anterior')
    assert.equal(await secrets.get('actual:local'), password, 'kept with the data, for a reinstall')
    assert.ok(existsSync(join(dataDir, 'actual-server', 'data')))
    assert.equal(installer.status().installed, false)
    assert.equal(installer.status().phase, 'idle')
  } finally {
    off()
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('cancel: stops the download, removes the half-installed files, keeps the data folder', { skip: !sandboxAvailable() }, async () => {
  const root = tmp('cancel')
  const dataDir = join(root, 'data')
  const db = new Db(dataDir)
  let aborted = false
  let npm: { file: string; args: string[] } | null = null
  const exec: Exec = (file, args, opts) => {
    if (!args.includes('install')) return Promise.resolve(fail()) // no engine anywhere: the sandbox path
    npm = { file, args }
    opts?.onLine?.('npm http fetch GET 200 https://registry.npmjs.org/express 12ms (cache miss)')
    return new Promise((done) => {
      opts?.signal?.addEventListener('abort', () => {
        aborted = true
        done({ code: 130, stdout: '', stderr: 'cancelado' })
      })
    })
  }
  db.setSetting('actual.install', { runtime: 'sandbox', engine: null, port: 5194, installed: false, job: true, version: ACTUAL_IMAGE.tag, installedAt: null })
  const installer = new ActualInstaller({ db, secrets: new MemorySecrets(), dataDir, exec, fetch: fakeActual().fetch, home: join(root, 'home'), pathEnv: '', npmCli: '/fake/npm-cli.js', pollMs: 5, platform: 'darwin' })
  try {
    installer.install()
    for (let i = 0; i < 200 && installer.status().phase !== 'downloading'; i++) await new Promise((r) => setTimeout(r, 10))
    for (let i = 0; i < 200 && !npm; i++) await new Promise((r) => setTimeout(r, 10))
    const during = installer.status()
    assert.equal(during.phase, 'downloading')
    assert.equal(during.runtime, 'sandbox')
    assert.ok(during.progress > 0.08)
    assert.ok(existsSync(join(dataDir, 'actual-server', 'app', 'package.json')))
    // npm itself runs inside the Seatbelt box, with internet but not this Mac.
    assert.equal(npm!.file, SANDBOX_EXEC)
    assert.equal(npm!.args[0], '-p')
    assert.match(npm!.args[1]!, /\(deny network-outbound \(remote ip "localhost:\*"\)\)/)
    assert.ok(npm!.args.includes(`@actual-app/sync-server@${ACTUAL_IMAGE.tag}`))
    // Its dependencies are the ones that existed the day this version was pinned, not what a range finds today.
    assert.ok(npm!.args.includes(`--before=${PINS_FROZEN_AT}`))

    const after = await installer.cancel()
    assert.equal(aborted, true)
    assert.equal(after.phase, 'idle')
    assert.equal(after.busy, false)
    assert.equal(after.installed, false)
    assert.equal(installer.record(), null)
    assert.equal(existsSync(join(dataDir, 'actual-server', 'app')), false)
    assert.ok(existsSync(join(dataDir, 'actual-server', 'data')))
    assert.equal(db.setting('finance.actual', null), null)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('install: an error is plain Spanish with no tool output, and «Reintentar» starts again', async () => {
  const root = tmp('error')
  const dataDir = join(root, 'data')
  const db = new Db(dataDir)
  let attempts = 0
  const exec: Exec = async (_file, args) => {
    if (!args.includes('install')) return fail()
    attempts++
    return { code: 1, stdout: '', stderr: 'npm ERR! code ENOTFOUND\nnpm ERR! getaddrinfo ENOTFOUND registry.npmjs.org' }
  }
  const notices: string[] = []
  const installer = new ActualInstaller({ db, secrets: new MemorySecrets(), dataDir, exec, fetch: fakeActual().fetch, home: join(root, 'home'), pathEnv: '', npmCli: '/fake/npm-cli.js', pollMs: 5, platform: 'darwin', notify: (t) => notices.push(t) })
  try {
    if (!sandboxAvailable()) return
    db.setSetting('actual.install', { runtime: 'sandbox', engine: null, port: 5195, installed: false, job: true, version: ACTUAL_IMAGE.tag, installedAt: null })
    installer.install()
    await installer.settled()
    const s = installer.status()
    assert.equal(s.phase, 'error')
    assert.match(s.error!, /conexión a internet/)
    assert.doesNotMatch(s.error!, /npm|ENOTFOUND/)
    assert.deepEqual(notices, ['No se pudo instalar Actual'])
    installer.install()
    await installer.settled()
    assert.equal(attempts, 2)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('install: refused outside macOS', () => {
  const root = tmp('linux')
  const db = new Db(join(root, 'data'))
  const installer = new ActualInstaller({ db, secrets: new MemorySecrets(), dataDir: join(root, 'data'), platform: 'linux' })
  assert.throws(() => installer.install(), /macOS/)
  assert.equal(installer.status().supported, false)
  db.close()
  rmSync(root, { recursive: true, force: true })
})

// ── Sessions, the view's sign-in, and what earlier versions left (04-actual M1, M2, A1, A5) ──────────────────

test('bootstrap: the session that checks the password is closed again (Actual never expires them)', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  await bootstrapActual('http://127.0.0.1:5190', secrets, actual.fetch)
  await bootstrapActual('http://127.0.0.1:5190', secrets, actual.fetch)
  assert.equal(actual.calls.filter((c) => c.path === '/account/login').length, 2)
  assert.equal(actual.calls.filter((c) => c.path === '/account/logout').length, 2)
  assert.equal(actual.sessions.size, 0, 'no session left open')
})

test('rotation: a new password once, in the Keychain before Actual hears it; every old session ends', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  actual.preset('vieja')
  await secrets.set('actual:local', 'vieja')
  await secrets.set('actual:password', 'vieja')
  // Sessions earlier versions left open (one per start, one per «Abrir Actual»).
  for (const t of ['s1', 's2', 's3']) actual.sessions.add(t)
  let storedWhenSent: string | undefined
  const f = (async (input: any, init?: RequestInit) => {
    if (String(input).endsWith('/account/change-password')) storedWhenSent = await secrets.get('actual:local:next')
    return actual.fetch(input, init)
  }) as typeof fetch
  assert.equal(await rotateActualPassword('http://127.0.0.1:5190', secrets, f), true)
  const now = actual.password()!
  assert.notEqual(now, 'vieja')
  assert.match(now, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(storedWhenSent, now, 'the new password was kept before Actual took it')
  assert.equal(await secrets.get('actual:local'), now)
  assert.equal(await secrets.get('actual:password'), now)
  assert.equal(await secrets.get('actual:local:next'), undefined)
  assert.equal(actual.sessions.size, 0, 'the old sessions are gone, and the check one closed')
})

test('rotation with no clear answer: a password Actual took is adopted, never deleted', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  actual.preset('vieja')
  await secrets.set('actual:local', 'vieja')
  await secrets.set('actual:password', 'vieja')
  // Actual applies the change but the answer never arrives (a timeout, a cut connection).
  const f = (async (input: any, init?: RequestInit) => {
    const r = await actual.fetch(input, init)
    if (String(input).endsWith('/account/change-password')) throw new Error('The operation was aborted due to timeout')
    return r
  }) as typeof fetch
  assert.equal(await rotateActualPassword('http://127.0.0.1:5190', secrets, f), true)
  const now = actual.password()!
  assert.notEqual(now, 'vieja')
  assert.equal(await secrets.get('actual:local'), now)
  assert.equal(await secrets.get('actual:password'), now)
  assert.equal(await secrets.get('actual:local:next'), undefined)
})

test('rotation with no clear answer and Actual unreachable: the new password stays for the next start', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  actual.preset('vieja')
  await secrets.set('actual:local', 'vieja')
  let cut = false
  const f = (async (input: any, init?: RequestInit) => {
    if (cut) throw new Error('fetch failed')
    const r = await actual.fetch(input, init)
    if (String(input).endsWith('/account/change-password')) {
      cut = true
      return new Response('<html>', { status: 502 })
    }
    return r
  }) as typeof fetch
  await assert.rejects(rotateActualPassword('http://127.0.0.1:5190', secrets, f), ActualBusy)
  assert.equal(await secrets.get('actual:local:next'), actual.password(), 'the one Actual took is still in the Keychain')
})

test('rotation that Actual refused clearly: the new password is dropped, the old one stays', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  actual.preset('otra')
  await secrets.set('actual:local', 'vieja')
  assert.equal(await rotateActualPassword('http://127.0.0.1:5190', secrets, actual.fetch), false)
  assert.equal(await secrets.get('actual:local:next'), undefined)
})

test('rotation cut halfway: the next start finds the new password and keeps it', async () => {
  const actual = fakeActual()
  const secrets = new MemorySecrets()
  actual.preset('nueva')
  await secrets.set('actual:local', 'vieja')
  await secrets.set('actual:local:next', 'nueva')
  assert.equal(await bootstrapActual('http://127.0.0.1:5190', secrets, actual.fetch), 'existing')
  assert.equal(await secrets.get('actual:local'), 'nueva')
  assert.equal(await secrets.get('actual:password'), 'nueva')
  assert.equal(await secrets.get('actual:local:next'), undefined)
})

test('Actual busy: a 429 is «Actual está ocupado», not a broken JSON', async () => {
  const f = (async () => new Response('Too many requests, please try again later.', { status: 429 })) as unknown as typeof fetch
  await assert.rejects(actualJson(f, 'http://127.0.0.1:5190/account/login', { method: 'POST', body: {} }), (e: any) => e instanceof ActualBusy && /ocupado/.test(e.message))
})

test('the same server written two ways: localhost, 127.0.0.1 and [::1] with the same port are one', () => {
  assert.equal(sameServer('http://localhost:5006', 'http://127.0.0.1:5006/'), true)
  assert.equal(sameServer('http://[::1]:5006', 'http://localhost:5006'), true)
  assert.equal(sameServer('http://localhost:5006', 'http://127.0.0.1:5007'), false)
  assert.equal(sameServer('https://actual.example.com', 'https://actual.example.com:443'), true)
  assert.equal(sameServer('nada', 'nada'), false)
})

/** An installer whose Actual is installed and running (Docker, mocked), on a test port. */
async function readyInstaller(extra: Partial<ConstructorParameters<typeof ActualInstaller>[0]> = {}) {
  const root = tmp('ready')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  mkdirSync(join(home, '.docker', 'bin'), { recursive: true })
  const bin = join(home, '.docker', 'bin', 'docker')
  writeFileSync(bin, '')
  const db = new Db(dataDir)
  const secrets = new MemorySecrets()
  const actual = fakeActual()
  const calls: string[][] = []
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args])
    if (file !== bin) return fail()
    if (args[0] === 'context') return ok(`unix://${home}/.docker/run/docker.sock`)
    if (args[0] === 'info') return ok('Docker Desktop|docker-desktop')
    if (args.slice(0, 2).join(' ') === 'container inspect') return ok('running|actual')
    return ok()
  }
  db.setSetting('actual.install', { runtime: 'docker', engine: { kind: 'docker', bin, name: 'Docker Desktop' }, port: 5191, installed: true, job: false, version: ACTUAL_IMAGE.tag, installedAt: '2026-11-03T02:09:00.000Z' })
  const installer = new ActualInstaller({ db, secrets, dataDir, exec, fetch: actual.fetch, home, pathEnv: '', uid: 501, gid: 20, pollMs: 5, platform: 'darwin', ...extra })
  return { root, db, secrets, actual, calls, installer, cleanup: () => (db.close(), rmSync(root, { recursive: true, force: true })) }
}

test('boot of an existing install: the password is rotated once (old sessions end), then never again', async () => {
  const s = await readyInstaller()
  try {
    s.actual.preset('de-antes')
    await s.secrets.set('actual:local', 'de-antes')
    for (const t of ['vieja-1', 'vieja-2']) s.actual.sessions.add(t)
    await s.installer.boot()
    assert.equal(s.installer.status().phase, 'ready', s.installer.status().error ?? '')
    assert.notEqual(s.actual.password(), 'de-antes')
    assert.equal(s.actual.sessions.size, 0)
    const after = s.actual.password()
    await s.installer.boot()
    assert.equal(s.actual.password(), after, 'only once')
    assert.equal(s.actual.calls.filter((c) => c.path === '/account/change-password').length, 1)
  } finally {
    s.cleanup()
  }
})

// ── A pin moved: what is installed follows it, and never loses the Actual that works ───────────────────────────

const OLD_IMAGE = 'actualbudget/actual-server:26.10.0@sha256:' + '0'.repeat(64)

test('a pin moved with Docker: the new image is pulled, the container is made again on the same data and port, and the version is written then', async () => {
  const calls: string[][] = []
  let image = OLD_IMAGE
  let pullFails = false
  const s = await readyInstaller()
  const bin = join(s.root, 'home', '.docker', 'bin', 'docker')
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args])
    if (file !== bin) return fail()
    const cmd = args.slice(0, 2).join(' ')
    if (args[0] === 'context') return ok(`unix://${join(s.root, 'home')}/.docker/run/docker.sock`)
    if (args[0] === 'info') return ok('Docker Desktop|docker-desktop')
    if (cmd === 'container inspect') return ok(`running|actual|${image}`)
    if (cmd === 'image inspect') return fail('No such image')
    if (args[0] === 'pull') return pullFails ? fail('network is unreachable') : ok()
    if (args[0] === 'run') {
      image = args.at(-1)!
      return ok('c0ffee')
    }
    return ok()
  }
  const installer = new ActualInstaller({ db: s.db, secrets: s.secrets, dataDir: join(s.root, 'data'), exec, fetch: s.actual.fetch, home: join(s.root, 'home'), pathEnv: '', uid: 501, gid: 20, pollMs: 5, platform: 'darwin' })
  try {
    const record = () => s.db.setting<{ version: string }>('actual.install', null as any).version
    s.db.setSetting('actual.install', { ...s.db.setting<object>('actual.install', {} as any), version: '26.10.0' })
    // The pull fails (offline): the container that works is left alone, and the record does not claim the new version.
    pullFails = true
    await installer.boot()
    assert.equal(installer.status().phase, 'ready', installer.status().error ?? '')
    assert.equal(calls.some((c) => c[1] === 'rm' || c[1] === 'run'), false)
    assert.equal(record(), '26.10.0')
    // Online: pulled, replaced on the same data and port, and only then the version.
    calls.length = 0
    pullFails = false
    await installer.boot()
    assert.equal(installer.status().phase, 'ready', installer.status().error ?? '')
    const pulled = calls.findIndex((c) => c[1] === 'pull' && c[2] === imageRef())
    const removed = calls.findIndex((c) => c[1] === 'rm' && c.includes(CONTAINER_NAME))
    const ran = calls.findIndex((c) => c[1] === 'run')
    assert.ok(pulled >= 0 && removed > pulled && ran > removed, JSON.stringify(calls.map((c) => c.slice(1, 3))))
    assert.equal(calls[ran]!.at(-1), imageRef())
    assert.deepEqual(flag(calls[ran]!, '--publish'), ['127.0.0.1:5191:5006'])
    assert.deepEqual(flag(calls[ran]!, '--mount'), [`type=bind,source=${join(s.root, 'data', 'actual-server', 'data')},target=/data`])
    assert.equal(record(), ACTUAL_IMAGE.tag)
    // Now it is the pinned one: nothing is pulled or made again.
    calls.length = 0
    await installer.boot()
    assert.equal(calls.some((c) => c[1] === 'pull' || c[1] === 'rm' || c[1] === 'run'), false)
  } finally {
    s.cleanup()
  }
})

test('a pin moved in the sandbox: the earlier Actual stays until the new one is complete, and comes back if it cannot be installed', { skip: !sandboxAvailable() }, async () => {
  const root = tmp('pin')
  const dataDir = join(root, 'data')
  const db = new Db(dataDir)
  let install: 'offline' | 'ok' | 'wrong' = 'offline'
  const exec: Exec = async (_file, args) => {
    if (!args.includes('install')) return fail()
    if (install === 'offline') return fail('npm ERR! code ENOTFOUND')
    // The sandbox wrapper puts npm's own arguments after its profile; the app folder is the one after --prefix.
    const dir = args[args.indexOf('--prefix') + 1]!
    const pkg = join(dir, 'node_modules', '@actual-app', 'sync-server')
    mkdirSync(join(pkg, 'build'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: install === 'ok' ? ACTUAL_IMAGE.tag : '0.0.1' }))
    writeFileSync(join(pkg, 'build', 'app.js'), '// new')
    return ok()
  }
  const installer = new ActualInstaller({ db, secrets: new MemorySecrets(), dataDir, exec, fetch: fakeActual().fetch, home: join(root, 'home'), pathEnv: '', npmCli: '/fake/npm-cli.js', pollMs: 5, platform: 'darwin' })
  const app = join(dataDir, 'actual-server', 'app')
  const entry = join(app, 'node_modules', '@actual-app', 'sync-server', 'build', 'app.js')
  const put = (version: string) => {
    mkdirSync(join(entry, '..'), { recursive: true })
    writeFileSync(entry, `// ${version}`)
    writeFileSync(join(app, '.faro-installed'), version)
  }
  const download = () => (installer as any).downloadSandbox(new AbortController().signal) as Promise<boolean>
  const text = (f: string) => readFileSync(f, 'utf8')
  try {
    put('26.10.0')
    // Offline: the working one is still there, marked as it was, and nothing is left aside.
    assert.equal(await download(), false)
    assert.equal(text(entry), '// 26.10.0')
    assert.equal(text(join(app, '.faro-installed')), '26.10.0')
    assert.equal(existsSync(join(dataDir, 'actual-server', 'app.old')), false)
    // A download that is not the pinned version is refused the same way.
    install = 'wrong'
    assert.equal(await download(), false)
    assert.equal(text(entry), '// 26.10.0')
    // Quit in the middle: the working one was put aside and the new one is half there: it comes back.
    renameSync(app, join(dataDir, 'actual-server', 'app.old'))
    mkdirSync(app, { recursive: true })
    install = 'offline'
    assert.equal(await download(), false)
    assert.equal(text(entry), '// 26.10.0')
    // Online: the new one replaces it, and the earlier one is gone.
    install = 'ok'
    assert.equal(await download(), true)
    assert.equal(text(entry), '// new')
    assert.equal(text(join(app, '.faro-installed')), ACTUAL_IMAGE.tag)
    assert.equal(existsSync(join(dataDir, 'actual-server', 'app.old')), false)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the view signs in with a session of its own: never a URL with a token, never the system browser', async () => {
  const s = await readyInstaller()
  try {
    s.actual.preset('clave')
    await s.secrets.set('actual:local', 'clave')
    await s.installer.boot()
    const { origin, token } = await s.installer.viewSession()
    assert.match(origin, /^http:\/\/127\.0\.0\.1:5191$/)
    assert.ok(token && !origin.includes(token))
    assert.ok(!s.calls.some((c) => c[0] === '/usr/bin/open' || c.join(' ').includes('openid-cb')), 'nothing opened outside Faro')
    assert.equal((s.installer as any).open, undefined, 'the old «open in the browser» is gone')
    // Not running: no session for anybody.
    await s.installer.shutdown()
    ;(s.installer as any).live.phase = 'stopped'
    await assert.rejects(s.installer.viewSession(), /no está en marcha/)
  } finally {
    s.cleanup()
  }
})

test('A5: the «servidor anterior» is only one that really worked, and the bad one is forgotten once', async () => {
  const s = await readyInstaller()
  try {
    // What the pre-filled form left: localhost:5006, never a budget.
    s.db.setSetting('actual.previous', { serverURL: 'http://localhost:5006' })
    s.installer.migrate()
    assert.equal(s.db.setting('actual.previous', null), null)
    assert.deepEqual(s.db.setting('actual.migrated', {}), { previous: true })
    // Once: a later one is not touched by the migration again (only real ones are ever saved now).
    s.db.setSetting('actual.previous', { serverURL: 'https://actual.example.com', syncId: 'abc' })
    s.installer.migrate()
    assert.deepEqual(s.db.setting('actual.previous', null), { serverURL: 'https://actual.example.com', syncId: 'abc' })
  } finally {
    s.cleanup()
  }
})

test('A5: a fresh install does not remember a server without budget or password, nor itself written as localhost', async () => {
  const root = tmp('prev')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  mkdirSync(join(home, '.docker', 'bin'), { recursive: true })
  const bin = join(home, '.docker', 'bin', 'docker')
  writeFileSync(bin, '')
  const db = new Db(dataDir)
  const secrets = new MemorySecrets()
  let created = false
  const exec: Exec = async (file, args) => {
    if (file !== bin) return fail()
    if (args[0] === 'context') return ok(`unix://${home}/.docker/run/docker.sock`)
    if (args[0] === 'info') return ok('Docker Desktop|docker-desktop')
    if (args.slice(0, 2).join(' ') === 'container inspect') return created ? ok('running|actual') : fail('No such container')
    if (args.slice(0, 2).join(' ') === 'image inspect') return ok('sha256:x')
    if (args[0] === 'run') return (created = true), ok('c0ffee')
    return ok()
  }
  db.setSetting('finance.actual', { serverURL: 'http://localhost:5006' })
  freshRecord(db)
  const installer = new ActualInstaller({ db, secrets, dataDir, exec, fetch: fakeActual().fetch, home, pathEnv: '', uid: 501, gid: 20, pollMs: 5, platform: 'darwin' })
  try {
    installer.install()
    await installer.settled()
    assert.equal(installer.status().phase, 'ready', installer.status().error ?? '')
    assert.equal(db.setting('actual.previous', null), null, 'a server that never had a budget is not «the previous one»')
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a fresh install creates «Mi presupuesto»; asked from a conversation, that conversation hears it (no notice)', async () => {
  const root = tmp('fresh')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  mkdirSync(join(home, '.docker', 'bin'), { recursive: true })
  const bin = join(home, '.docker', 'bin', 'docker')
  writeFileSync(bin, '')
  const db = new Db(dataDir)
  let created = false
  const exec: Exec = async (file, args) => {
    if (file !== bin) return fail()
    if (args[0] === 'context') return ok(`unix://${home}/.docker/run/docker.sock`)
    if (args[0] === 'info') return ok('Docker Desktop|docker-desktop')
    if (args.slice(0, 2).join(' ') === 'container inspect') return created ? ok('running|actual') : fail('No such container')
    if (args.slice(0, 2).join(' ') === 'image inspect') return ok('sha256:x')
    if (args[0] === 'run') return (created = true), ok('c0ffee')
    return ok()
  }
  const notices: { title: string; data?: { section: string } }[] = []
  const resumed: { id: string; note: string }[] = []
  let budgets = 0
  const deps = { db, secrets: new MemorySecrets(), dataDir, exec, fetch: fakeActual().fetch, home, pathEnv: '', uid: 501, gid: 20, pollMs: 5, platform: 'darwin' as const }
  const installer = new ActualInstaller({
    ...deps,
    notify: (title, _body, data) => notices.push({ title, data }),
    resume: (id, note) => resumed.push({ id, note }),
    createBudget: async () => (budgets++, { name: 'Mi presupuesto' }),
  })
  try {
    freshRecord(db)
    installer.install({ conversationId: 'cnv_finanzas' })
    await installer.settled()
    assert.equal(installer.status().phase, 'ready', installer.status().error ?? '')
    assert.equal(budgets, 1)
    assert.deepEqual(notices, [], 'the conversation that asked hears it instead of a notice')
    assert.equal(resumed.length, 1)
    assert.equal(resumed[0]!.id, 'cnv_finanzas')
    assert.match(resumed[0]!.note, /Mi presupuesto/)
    // From Ajustes (no conversation): the same notice as before, leading to Finanzas (M6).
    await installer.uninstall({ deleteData: false })
    created = false
    freshRecord(db, 5193)
    installer.install()
    await installer.settled()
    assert.deepEqual(notices, [{ title: 'Actual está listo', data: { section: 'finanzas' } }])
    assert.equal(resumed.length, 1)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
