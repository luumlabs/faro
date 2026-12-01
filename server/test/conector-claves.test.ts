import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Db } from '../src/db.ts'
import { McpHub } from '../src/services/mcp.ts'
import { Runtimes, uvArchive } from '../src/services/runtimes.ts'
import { npxPackage, PRELOAD_DIR, splitEnvironment, STAYS_IN_ENVIRONMENT, uvxTool } from '../src/services/connector-keys.ts'
import researched from '../src/services/connectors.json' with { type: 'json' }
import { psShowsEnvironments, startedWith } from './support/ps.ts'

// Audit 2, A001: the keys she types for a gallery connector are not in the environment its process is started with
// (any process of the same user reads that with sysctl KERN_PROCARGS2), and the connector gets the same values.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const memorySecrets = () => {
  const m = new Map<string, string>()
  return { get: async (k: string) => m.get(k), set: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k), map: m }
}

/** Whether ps shows environments on this Mac (read the way any process of this user can, through KERN_PROCARGS2). */
const environmentsShown = () => psShowsEnvironments('CONTROL_MARKER', 'control_secret_marker')

/** A minimal MCP server over stdio whose one tool reports the variables it was given (JavaScript or Python source). */
const NODE_SERVER = `#!/usr/bin/env node
const keys = ['TRELLO_API_KEY', 'TRELLO_TOKEN', 'FARO_CONNECTOR_CONFIG']
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  for (let nl; (nl = buf.indexOf('\\n')) >= 0; ) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n')
    if (m.method === 'initialize') reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } })
    else if (m.method === 'tools/list') reply({ tools: [{ name: 'probe', inputSchema: { type: 'object' } }] })
    else if (m.method === 'tools/call') reply({ content: [{ type: 'text', text: JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))) }] })
  }
})
`

const PYTHON_SERVER = `#!/usr/bin/python3
import json, os, sys
keys = ['SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET', 'SPOTIFY_REDIRECT_URI', 'FARO_CONNECTOR_CONFIG']
for line in sys.stdin:
    m = json.loads(line)
    def reply(result):
        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': result}) + '\\n'); sys.stdout.flush()
    if m.get('method') == 'initialize':
        reply({'protocolVersion': m['params']['protocolVersion'], 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'fixture', 'version': '1'}})
    elif m.get('method') == 'tools/list':
        reply({'tools': [{'name': 'probe', 'inputSchema': {'type': 'object'}}]})
    elif m.get('method') == 'tools/call':
        reply({'content': [{'type': 'text', 'text': json.dumps({k: os.environ.get(k) for k in keys})}]})
`

function row(db: Db, secrets: ReturnType<typeof memorySecrets>, id: string, catalogId: string | null, command: string, args: string[], env: Record<string, string>) {
  db.insert('mcp_servers', { id, name: id, transport: 'stdio', command, args: JSON.stringify(args), env_keys: JSON.stringify(Object.keys(env)), url: null, enabled: 1, catalog_id: catalogId, created_at: new Date().toISOString() })
  secrets.map.set(`mcp:${id}`, JSON.stringify({ env, headers: {} }))
}

/** A registry of its own with the one package a gallery connector installs, so the install runs as it does with nothing to download. */
async function trelloRegistry(dir: string, bin: string | Buffer) {
  const pack = join(dir, 'pack', 'package')
  mkdirSync(join(pack, 'build'), { recursive: true })
  writeFileSync(join(pack, 'package.json'), JSON.stringify({ name: '@delorenj/mcp-server-trello', version: '1.8.1', bin: { 'mcp-server-trello': 'build/index.js' } }))
  writeFileSync(join(pack, 'build', 'index.js'), bin, { mode: 0o755 })
  execFileSync('/usr/bin/tar', ['-czf', join(dir, 'trello.tgz'), '-C', join(dir, 'pack'), 'package'])
  const tarball = readFileSync(join(dir, 'trello.tgz'))
  const installs: string[] = []
  const registry = createServer((req, res) => {
    installs.push(req.url ?? '')
    if (req.url?.endsWith('.tgz')) return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarball)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      name: '@delorenj/mcp-server-trello', 'dist-tags': { latest: '1.8.1' }, time: { '1.8.1': '2026-01-01T00:00:00.000Z' },
      versions: { '1.8.1': { name: '@delorenj/mcp-server-trello', version: '1.8.1', bin: { 'mcp-server-trello': 'build/index.js' }, dist: { tarball: `http://127.0.0.1:${(registry.address() as any).port}/trello-1.8.1.tgz` } } },
    }))
  })
  registry.listen(0, '127.0.0.1')
  await once(registry, 'listening')
  return { registry, installs }
}

test('every gallery connector that starts a program and gets keys either gets them off its environment or is listed with why not', () => {
  const stdio = (researched as any[]).filter((e) => e.transport === 'stdio' && Object.keys(e.env ?? {}).length > 0)
  assert.ok(stdio.length >= 10)
  for (const e of stdio) {
    const moved = e.command === 'npx' ? npxPackage(e.args) : e.command === 'uvx' ? uvxTool(e.args) : null
    if (!STAYS_IN_ENVIRONMENT[e.id]) assert.ok(moved, `${e.id}: its arguments are not ones Faro can start without the keys in the environment, and it is not in STAYS_IN_ENVIRONMENT`)
  }
  for (const id of Object.keys(STAYS_IN_ENVIRONMENT)) assert.ok(stdio.some((e) => e.id === id), `${id} is listed but is not a gallery connector with keys`)
})

test('npx and uvx arguments are unwrapped as those programs read them, and anything else is left alone', () => {
  assert.deepEqual(npxPackage(['-y', '@delorenj/mcp-server-trello@1.8.1']), { spec: '@delorenj/mcp-server-trello@1.8.1', rest: [] })
  assert.deepEqual(npxPackage(['--yes', '-y', 'x@1.0.0', '--preset', 'mail']), { spec: 'x@1.0.0', rest: ['--preset', 'mail'] })
  assert.equal(npxPackage(['-p', 'x', 'y']), null)
  assert.equal(npxPackage(['-y']), null)
  assert.deepEqual(uvxTool(['workspace-mcp@2.2.1', '--tools', 'tasks']), { install: 'workspace-mcp==2.2.1', python: undefined, exe: 'workspace-mcp', rest: ['--tools', 'tasks'] })
  assert.deepEqual(uvxTool(['--python', '3.12', '--from', 'git+https://example.test/r@abc1234', 'spotify-mcp']), { install: 'git+https://example.test/r@abc1234', python: '3.12', exe: 'spotify-mcp', rest: [] })
  assert.equal(uvxTool(['--with', 'x', 'y']), null)
  assert.equal(uvxTool(['--python']), null)
  // What the runtime reads before any preload runs stays where it was read from; every other value travels.
  assert.deepEqual(splitEnvironment({ NODE_EXTRA_CA_CERTS: '/c.pem', TZ: 'UTC', API_KEY: 'k', GOOGLE_OAUTH_CLIENT_SECRET: 's' }), { early: { NODE_EXTRA_CA_CERTS: '/c.pem', TZ: 'UTC' }, late: { API_KEY: 'k', GOOGLE_OAUTH_CLIENT_SECRET: 's' } })
})

test('the Node preload sets the first stdin line in process.env and leaves the rest of stdin untouched', async () => {
  const run = async (marked: boolean, input: string) => {
    const child = spawn(process.execPath, ['--require', join(PRELOAD_DIR, 'keys.cjs'), '-e', 'let r = ""; process.stdin.on("data", (d) => r += d).on("end", () => console.log(JSON.stringify({ k: process.env.SECRET_A, m: process.env.FARO_CONNECTOR_CONFIG ?? null, rest: r })))'], { env: { PATH: '/usr/bin:/bin', ...(marked ? { FARO_CONNECTOR_CONFIG: '1' } : {}) }, stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    // Written in pieces, as a pipe may deliver it.
    for (const piece of input.match(/[\s\S]{1,9}/g) ?? []) {
      child.stdin.write(piece)
      await sleep(5)
    }
    child.stdin.end()
    await once(child, 'close')
    return JSON.parse(out)
  }
  const line = `${JSON.stringify({ jsonrpc: '2.0', method: 'faro/configure', params: { SECRET_A: 'a-value', 'bad name': 'x', N: 3 } })}\n`
  const init = '{"jsonrpc":"2.0","id":0,"method":"initialize"}\n'
  assert.deepEqual(await run(true, line + init), { k: 'a-value', m: null, rest: init })
  // Not started by Faro (no mark): nothing is read and nothing waits.
  assert.deepEqual(await run(false, init), { m: null, rest: init })
})

test('the Python preload does the same', { skip: !existsSync('/usr/bin/python3') || spawnSync('/usr/bin/python3', ['-c', '1']).status !== 0 }, async () => {
  const child = spawn('/usr/bin/python3', ['-c', 'import os, sys; print(os.environ.get("SECRET_A"), os.environ.get("FARO_CONNECTOR_CONFIG"), repr(sys.stdin.read()))'], { env: { PATH: '/usr/bin:/bin', PYTHONPATH: PRELOAD_DIR, FARO_CONNECTOR_CONFIG: '1' }, stdio: ['pipe', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'faro/configure', params: { SECRET_A: 'py-value' } })}\n{"id":1}\n`)
  child.stdin.end()
  await once(child, 'close')
  assert.equal(out.trim(), `py-value None '{"id":1}\\n'`)
})

test('an npx connector of the gallery is run with Node from its installed package, and the keys it gets are not in its environment', { skip: process.platform !== 'darwin' }, async (t) => {
  if (!(await environmentsShown())) return t.skip('ps does not show environments on this Mac')
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-'))
  const { registry, installs } = await trelloRegistry(dir, NODE_SERVER)
  const data = join(dir, 'data')
  mkdirSync(data)
  const db = new Db(data)
  const secrets = memorySecrets()
  const runtimes = new Runtimes(data)
  const hub = new McpHub(db, secrets as any, runtimes)
  const env = { TRELLO_API_KEY: 'trello-key-secret-marker', TRELLO_TOKEN: 'trello-token-secret-marker' }
  row(db, secrets, 'mcp_trello_t', 'trello', 'npx', ['-y', '@delorenj/mcp-server-trello@1.8.1'], env)
  mkdirSync(join(data, 'sandbox', 'mcp', 'mcp_trello_t'), { recursive: true })
  writeFileSync(join(data, 'sandbox', 'mcp', 'mcp_trello_t', '.npmrc'), `registry=http://127.0.0.1:${(registry.address() as any).port}/\n`)
  try {
    await hub.connect('mcp_trello_t')
    const status = hub.servers()[0]!
    assert.equal(status.connected, true, status.error ?? '')
    assert.ok(installs.some((u) => u.endsWith('.tgz')), 'the package came from the registry')
    // The connector sees the very values she typed…
    const seen = JSON.parse((await hub.call('mcp__mcp_trello_t__probe', {})).text)
    assert.deepEqual(seen, { TRELLO_API_KEY: env.TRELLO_API_KEY, TRELLO_TOKEN: env.TRELLO_TOKEN, FARO_CONNECTOR_CONFIG: null })
    // …and the process it runs in was started without them: Node itself, on the installed package's bin.
    const pid = ((hub as any).connections.get('mcp_trello_t').client.transport as { pid: number | null }).pid!
    const started = startedWith(pid)
    assert.ok(started.includes('faro-node/node_modules/@delorenj/mcp-server-trello/build/index.js') && started.includes('keys.cjs'), `the connector process was read: ${started.slice(0, 300)}`)
    for (const secret of ['trello-key-secret-marker', 'trello-token-secret-marker', 'TRELLO_']) assert.ok(!started.includes(secret), `${secret} is in its environment`)
    // Nothing in between held them either: no process of the tree (npx, npm, a shim) was started with them.
    const tree = spawnSync('/bin/ps', ['-E', '-ww', '-A', '-o', 'command='], { encoding: 'utf8' }).stdout
    assert.ok(!tree.includes('trello-key-secret-marker') && !tree.includes('trello-token-secret-marker'))
    // Started again, the installed package is reused: nothing is downloaded a second time.
    installs.length = 0
    await hub.connect('mcp_trello_t')
    assert.equal(hub.servers()[0]!.connected, true)
    assert.deepEqual(installs, [])
  } finally {
    await hub.closeAll()
    db.close()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('X4 · an npx connector added by hand (no gallery entry) gets its keys the same way: off its environment', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-hand-'))
  const { registry, installs } = await trelloRegistry(dir, NODE_SERVER)
  const data = join(dir, 'data')
  mkdirSync(data)
  const db = new Db(data)
  const secrets = memorySecrets()
  const hub = new McpHub(db, secrets as any, new Runtimes(data))
  const env = { TRELLO_API_KEY: 'hand-key-secret-marker', TRELLO_TOKEN: 'hand-token-secret-marker' }
  row(db, secrets, 'mcp_hand_t', null, 'npx', ['-y', '@delorenj/mcp-server-trello@1.8.1'], env)
  mkdirSync(join(data, 'sandbox', 'mcp', 'mcp_hand_t'), { recursive: true })
  writeFileSync(join(data, 'sandbox', 'mcp', 'mcp_hand_t', '.npmrc'), `registry=http://127.0.0.1:${(registry.address() as any).port}/\n`)
  try {
    await hub.connect('mcp_hand_t')
    assert.equal(hub.servers()[0]!.connected, true, hub.servers()[0]!.error ?? '')
    assert.ok(installs.some((u) => u.endsWith('.tgz')), 'the package came from the registry')
    // The connector still sees the values she typed…
    assert.deepEqual(JSON.parse((await hub.call('mcp__mcp_hand_t__probe', {})).text), { TRELLO_API_KEY: env.TRELLO_API_KEY, TRELLO_TOKEN: env.TRELLO_TOKEN, FARO_CONNECTOR_CONFIG: null })
    // …and it was started as Node on the installed package with the preload, whose environment holds none of them.
    const pid = ((hub as any).connections.get('mcp_hand_t').client.transport as { pid: number | null }).pid!
    const started = startedWith(pid)
    assert.ok(started.includes('faro-node/node_modules/@delorenj/mcp-server-trello/build/index.js') && started.includes('keys.cjs'), `the connector process was read: ${started.slice(0, 300)}`)
    if (await environmentsShown()) for (const secret of ['hand-key-secret-marker', 'hand-token-secret-marker', 'TRELLO_']) assert.ok(!started.includes(secret), `${secret} is in its environment`)
    else t.diagnostic('ps does not show environments on this Mac: what it was started with was not read')
  } finally {
    await hub.closeAll()
    db.close()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('X4 · a connector added by hand that is not an npx or uvx package keeps its keys in its environment, as it always did', { skip: process.platform !== 'darwin' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-hand-node-'))
  const data = join(dir, 'data')
  mkdirSync(data)
  const server = join(dir, 'server.mjs')
  writeFileSync(server, NODE_SERVER)
  const db = new Db(data)
  const secrets = memorySecrets()
  const hub = new McpHub(db, secrets as any, new Runtimes(data))
  const env = { TRELLO_API_KEY: 'own-key', TRELLO_TOKEN: 'own-token' }
  row(db, secrets, 'mcp_own_t', null, 'node', [server], env)
  try {
    await hub.connect('mcp_own_t')
    assert.equal(hub.servers()[0]!.connected, true, hub.servers()[0]!.error ?? '')
    assert.deepEqual(JSON.parse((await hub.call('mcp__mcp_own_t__probe', {})).text), { ...env, FARO_CONNECTOR_CONFIG: null })
    assert.ok(!existsSync(join(data, 'sandbox', 'mcp', 'mcp_own_t', 'faro-node')), 'nothing was installed for it')
  } finally {
    await hub.closeAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a uvx connector of the gallery starts with the uv Faro installed and runs from its installed tool, with Python setting its keys inside the process', { skip: process.platform !== 'darwin' || !existsSync('/usr/bin/python3') || spawnSync('/usr/bin/python3', ['-c', '1']).status !== 0 }, async (t) => {
  const shown = await environmentsShown()
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-uv-'))
  const data = join(dir, 'data')
  // A stand-in for uv where Faro installs it, recorded as the release this build installs (so nothing is downloaded and
  // the real Runtimes hands it out): `tool install` puts the program where UV_TOOL_BIN_DIR says, and writes down what
  // it was started with.
  const uvDir = join(data, 'runtimes', 'uv')
  mkdirSync(uvDir, { recursive: true })
  const UV = `#!/bin/sh\nenv > "${join(dir, 'uv-env.txt')}"\necho "$@" > "${join(dir, 'uv-args.txt')}"\ncat > "$UV_TOOL_BIN_DIR/spotify-mcp" <<'PY'\n${PYTHON_SERVER}PY\nchmod 755 "$UV_TOOL_BIN_DIR/spotify-mcp"\n`
  const UVX = '#!/bin/sh\nexit 1\n'
  writeFileSync(join(uvDir, 'uv'), UV, { mode: 0o755 })
  writeFileSync(join(uvDir, 'uvx'), UVX, { mode: 0o755 })
  const db = new Db(data)
  db.setSetting('runtimes.uv', { uv: sha(UV), uvx: sha(UVX), release: uvArchive(process.arch).sha256 })
  const runtimes = new Runtimes(data, { db })
  const secrets = memorySecrets()
  const hub = new McpHub(db, secrets as any, runtimes)
  const env = { SPOTIFY_CLIENT_ID: 'spotify-id', SPOTIFY_CLIENT_SECRET: 'spotify-secret-marker', SPOTIFY_REDIRECT_URI: 'http://127.0.0.1:8080/callback' }
  const args = ['--python', '3.12', '--from', 'git+https://github.com/varunneal/spotify-mcp@a854b00b5cd917cb155ee1fa68c77d9cab360998', 'spotify-mcp']
  row(db, secrets, 'mcp_spotify_t', 'spotify', 'uvx', args, env)
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error('nothing is downloaded in this test')
  }) as typeof fetch
  try {
    await hub.connect('mcp_spotify_t')
    assert.equal(hub.servers()[0]!.connected, true, hub.servers()[0]!.error ?? '')
    assert.match(readFileSync(join(dir, 'uv-args.txt'), 'utf8'), /^tool install --python 3\.12 --from git\+https:\/\/github\.com\/varunneal\/spotify-mcp@a854b00b5cd917cb155ee1fa68c77d9cab360998 spotify-mcp/)
    const seen = JSON.parse((await hub.call('mcp__mcp_spotify_t__probe', {})).text)
    assert.deepEqual(seen, { ...env, FARO_CONNECTOR_CONFIG: null })
    // The install ran without them.
    assert.ok(!/SPOTIFY_|spotify-secret-marker/.test(readFileSync(join(dir, 'uv-env.txt'), 'utf8')))
    if (!shown) return t.skip('ps does not show environments on this Mac: the connector started, what it was started with was not read')
    const pid = ((hub as any).connections.get('mcp_spotify_t').client.transport as { pid: number | null }).pid!
    const started = startedWith(pid)
    assert.ok(started.includes('spotify-mcp'), `the connector process was read: ${started.slice(0, 300)}`)
    for (const secret of ['spotify-secret-marker', 'SPOTIFY_']) assert.ok(!started.includes(secret), `${secret} is in its environment`)
  } finally {
    globalThis.fetch = realFetch
    await hub.closeAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a gallery connector that cannot start without the environment (Telegram) still gets its keys there', { skip: process.platform !== 'darwin' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-env-'))
  const db = new Db(dir)
  const secrets = memorySecrets()
  const seen: { command: string; args: string[] }[] = []
  const runtimes: any = { dataDir: dir, runtimesDir: join(dir, 'runtimes'), path: () => '/usr/bin:/bin', command: async (c: string, a: string[]) => (seen.push({ command: c, args: a }), { command: '/bin/echo', args: a }), resolve: async () => { throw new Error('nothing is installed for it') } }
  const hub = new McpHub(db, secrets as any, runtimes)
  row(db, secrets, 'mcp_tg_t', 'telegram', 'npx', ['-y', '@chaindead/telegram-mcp@0.2.0'], { TG_APP_ID: '1', TG_API_HASH: 'h' })
  try {
    await hub.connect('mcp_tg_t')
    assert.deepEqual(seen, [{ command: 'npx', args: ['-y', '@chaindead/telegram-mcp@0.2.0'] }])
    assert.ok(!existsSync(join(dir, 'sandbox', 'mcp', 'mcp_tg_t', 'faro-node')))
  } finally {
    await hub.closeAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the build ships the preloads next to the server and the app copies them', () => {
  const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8')
  assert.match(read('package.json'), /&& cp -R src\/services\/connector-preload dist\/ &&/)
  assert.match(read('../desktop/scripts/assemble-mac.sh'), /cp -R "\$ROOT\/server\/dist\/connector-preload" "\$RES\/server\/dist\/connector-preload"/)
  for (const f of ['keys.cjs', 'sitecustomize.py']) assert.ok(existsSync(join(PRELOAD_DIR, f)), f)
})

test('a gallery package that is not Node code is installed once and then runs as it always did, keys in its environment', { skip: process.platform !== 'darwin' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-bin-'))
  const { registry, installs } = await trelloRegistry(dir, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]))
  const data = join(dir, 'data')
  mkdirSync(data)
  const db = new Db(data)
  const secrets = memorySecrets()
  const real = new Runtimes(data)
  const started: { command: string; args: string[] }[] = []
  const runtimes: any = { dataDir: data, runtimesDir: real.runtimesDir, path: () => real.path(), resolve: (c: string) => real.resolve(c), command: async (c: string, a: string[]) => (started.push({ command: c, args: a }), { command: '/bin/echo', args: a }) }
  const hub = new McpHub(db, secrets as any, runtimes)
  row(db, secrets, 'mcp_trello_b', 'trello', 'npx', ['-y', '@delorenj/mcp-server-trello@1.8.1'], { TRELLO_API_KEY: 'k', TRELLO_TOKEN: 't' })
  mkdirSync(join(data, 'sandbox', 'mcp', 'mcp_trello_b'), { recursive: true })
  writeFileSync(join(data, 'sandbox', 'mcp', 'mcp_trello_b', '.npmrc'), `registry=http://127.0.0.1:${(registry.address() as any).port}/\n`)
  try {
    await hub.connect('mcp_trello_b')
    await hub.connect('mcp_trello_b')
    assert.equal(installs.filter((u) => u.endsWith('.tgz')).length, 1, 'installed once, not at each start')
    assert.equal(started.length, 2)
  } finally {
    await hub.closeAll()
    db.close()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a program name that is not a plain name is not taken as the installed tool\'s', () => {
  assert.equal(uvxTool(['--from', 'pkg', '../evil']), null)
  assert.equal(uvxTool(['--from', 'pkg', 'a/b']), null)
  assert.equal(uvxTool(['--from', 'pkg', 'prog@1']), null)
  assert.equal(uvxTool(['../evil']), null)
})

test('what a connector leaves in its own box cannot hold the server or take its writes out of the box', { skip: process.platform !== 'darwin' }, () => {
  // Each start runs in a process of its own: a FIFO that held Faro's thread would hold the test's too, and a timer
  // could not end it.
  const keys = new URL('../src/services/connector-keys.ts', import.meta.url).href
  const start = (box: string, cfg: object, duringInstall = '') => {
    const script = `import { keylessLaunch } from ${JSON.stringify(keys)}
import { execFileSync } from 'node:child_process'
const box = ${JSON.stringify(box)}
const r = await keylessLaunch(${JSON.stringify(cfg)}, { box, node: process.execPath, npm: async () => 'npm', uv: async () => 'uv', run: async () => { ${duringInstall} } })
console.log(JSON.stringify(r))`
    const ran = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(ran.signal, null, `the start did not end by itself (${ran.signal}): ${ran.stderr.slice(-300)}`)
    assert.equal(ran.status, 0, ran.stderr.slice(-600))
    return JSON.parse(ran.stdout.trim().split('\n').at(-1)!)
  }
  const fifo = (file: string) => execFileSync('/usr/bin/mkfifo', [file])
  const npx = { catalogId: 'trello', command: 'npx', args: ['-y', 'pkg@1.0.0'] }
  const uvx = { catalogId: 'spotify', command: 'uvx', args: ['--from', 'git+https://example.test/r@abc', 'tool-mcp'] }
  /** A box with the package installed as Faro leaves it: its manifest, the mark of what was installed, the package's bin. */
  const installed = (box: string) => {
    const dir = join(box, 'faro-node')
    mkdirSync(join(dir, 'node_modules', 'pkg', 'build'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, dependencies: { pkg: '1.0.0' } }))
    writeFileSync(join(dir, '.faro-installed'), JSON.stringify({ spec: 'pkg@1.0.0' }))
    writeFileSync(join(dir, 'node_modules', 'pkg', 'package.json'), JSON.stringify({ name: 'pkg', bin: 'build/index.js' }))
    writeFileSync(join(dir, 'node_modules', 'pkg', 'build', 'index.js'), '#!/usr/bin/env node\n')
    return dir
  }
  const dir = mkdtempSync(join(tmpdir(), 'faro-keys-box-'))
  try {
    // As installed, it starts from its bin with Node.
    let box = join(dir, 'ok')
    let pkg = installed(box)
    assert.equal(start(box, npx).args[2], realpathSync(join(pkg, 'node_modules', 'pkg', 'build', 'index.js')))
    // A FIFO in place of each file Faro reads: the start ends, without the bin it could not read (the keys then stay
    // in the environment, as for any package that is not Node code).
    for (const file of ['node_modules/pkg/build/index.js', 'node_modules/pkg/package.json', 'package.json']) {
      box = join(dir, `fifo-${file.replaceAll('/', '-')}`)
      pkg = installed(box)
      rmSync(join(pkg, file))
      fifo(join(pkg, file))
      assert.equal(start(box, npx), null, file)
    }
    // A FIFO as the mark of what was installed: installed again, and the mark is a file once more.
    box = join(dir, 'fifo-mark')
    pkg = installed(box)
    rmSync(join(pkg, '.faro-installed'))
    fifo(join(pkg, '.faro-installed'))
    start(box, npx)
    assert.ok(lstatSync(join(pkg, '.faro-installed')).isFile())
    // A FIFO put where Faro writes while the install runs (the package's own install script can).
    box = join(dir, 'fifo-written')
    start(box, npx, `execFileSync('/usr/bin/mkfifo', [box + '/faro-node/.faro-installed'])`)
    assert.ok(lstatSync(join(box, 'faro-node', '.faro-installed')).isFile())
    // A uvx program that is a FIFO.
    box = join(dir, 'fifo-uv')
    mkdirSync(join(box, 'faro-uv', 'bin'), { recursive: true })
    writeFileSync(join(box, 'faro-uv', '.faro-installed'), JSON.stringify({ spec: JSON.stringify(['git+https://example.test/r@abc', null, 'tool-mcp']) }))
    fifo(join(box, 'faro-uv', 'bin', 'tool-mcp'))
    assert.equal(start(box, uvx), null)
    // The folder Faro installs into, made a link to a folder out of the box: nothing is written there.
    const outside = join(dir, 'her-project')
    mkdirSync(outside)
    writeFileSync(join(outside, 'package.json'), '{"name":"her-project"}')
    for (const name of ['faro-node', 'faro-uv']) {
      box = join(dir, `link-${name}`)
      mkdirSync(box)
      symlinkSync(outside, join(box, name))
      start(box, name === 'faro-node' ? npx : uvx)
      assert.ok(lstatSync(join(box, name)).isDirectory(), `${name} is a folder of the box again`)
    }
    assert.deepEqual(readdirSync(outside), ['package.json'])
    assert.equal(readFileSync(join(outside, 'package.json'), 'utf8'), '{"name":"her-project"}')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
