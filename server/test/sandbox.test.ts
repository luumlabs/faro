import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fueraDeTemp } from './fuera-de-temp.ts'
import { dirname, join } from 'node:path'
import { Db } from '../src/db.ts'
import { Plugins } from '../src/services/plugins.ts'
import { sandboxAvailable, sandboxed, sandboxProfile, SandboxUnavailable, SANDBOX_MISSING, SYSTEM_TLS_CA_PATHS, type SandboxPolicy } from '../src/tools/seatbelt.ts'

/*
 * The Seatbelt box (it also closes the way from a plugin to the bridge):
 * the profile, and real runs under sandbox-exec on this Mac.
 */

const live = sandboxAvailable() ? {} : { skip: 'sandbox-exec no está disponible aquí' }

function scene() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'faro-box-')))
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  const work = join(root, 'work')
  for (const d of [dataDir, join(home, '.ssh'), work]) mkdirSync(d, { recursive: true })
  writeFileSync(join(dataDir, 'faro.db'), 'secreto-de-faro')
  writeFileSync(join(home, '.ssh', 'id_test'), 'llave-privada')
  writeFileSync(join(root, 'publico.txt'), 'se puede leer')
  return { root, dataDir, home, work, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function run(argv: string[], policy: SandboxPolicy, cwd?: string): Promise<{ code: number; out: string }> {
  const spec = sandboxed(argv, policy)
  return new Promise((resolve) => {
    execFile(spec.command, spec.args, { cwd, timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error ? Number((error as any).code ?? 1) : 0, out: `${stdout}${stderr}` }))
  })
}

const sh = (script: string) => ['/bin/sh', '-c', script]

function listen(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => res.end('faro-local'))
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as any).port }))
  })
}

/** A Node one-liner that prints the body it gets from 127.0.0.1:<port>, or the error. */
const fetchLocal = (port: number) => [process.execPath, '-e', `fetch('http://127.0.0.1:${port}/').then(r => r.text()).then(t => console.log('OK', t), e => { console.log('BLOCKED', e.cause?.code ?? e.message); process.exit(3) })`]

test('profile: secrets and Faro data closed after the writable areas, exceptions after the secrets', () => {
  const { dataDir, home, work, cleanup } = scene()
  const profile = sandboxProfile({ workDir: work, dataDir, home, network: 'none', inner: [{ path: join(dataDir, 'plugins', 'x'), write: false }] })
  const lines = profile.trim().split('\n')
  assert.equal(lines[0], '(version 1)')
  assert.equal(lines[1], '(allow default)')
  const denyWrites = lines.indexOf('(deny file-write*)')
  const secrets = lines.findIndex((l) => l.startsWith('(deny file-read* file-write*'))
  const box = lines.findIndex((l) => l.startsWith('(allow file-read* file-write*'))
  assert.ok(denyWrites > 1 && secrets > denyWrites && box > secrets, 'order: confine writes, close secrets, re-open the box (last rule wins)')
  for (const p of [dataDir, join(home, '.ssh'), join(home, '.aws'), join(home, '.gnupg'), join(home, 'Library/Keychains'), join(home, 'Library/Mail'), join(home, 'Library/Messages'), join(home, 'Library/Application Support/Google/Chrome')]) {
    assert.ok(lines[secrets]!.includes(`(subpath "${p}")`), `protege ${p}`)
  }
  assert.ok(lines[box]!.includes(`(subpath "${work}")`))
  assert.ok(lines.some((l) => l.startsWith('(allow file-read* ') && l.includes(join(dataDir, 'plugins', 'x'))))
  assert.ok(lines.includes('(deny mach-lookup (global-name "com.apple.SecurityServer"))'))
  assert.ok(lines.includes('(deny signal)') && lines.includes('(allow signal (target same-sandbox))'))
  assert.ok(lines.includes('(deny network*)'))

  const local = sandboxProfile({ workDir: work, dataDir, home, network: 'local', ports: [47820, 47821], keychain: true, confineWrites: false })
  assert.ok(local.includes('(deny network-outbound (remote ip "localhost:47820"))') && local.includes('(deny network-outbound (remote ip "localhost:47821"))'))
  assert.ok(!local.includes('(deny network*)') && !local.includes('(deny file-write*)') && !local.includes('SecurityServer'))
  assert.ok(sandboxProfile({ workDir: work, dataDir, home, network: 'internet' }).includes('(deny network-outbound (remote ip "localhost:*"))'))
  assert.ok(sandboxProfile({ workDir: work, dataDir, home, network: 'none', ports: [] }).length > 0)
  // Quotes in a path cannot close the string and add rules.
  const odd = join(work, 'a"b')
  assert.ok(sandboxProfile({ workDir: odd, dataDir, home, network: 'none' }).includes('a\\"b'))
  cleanup()
})

test('the folder with the release signing key is closed like the other protected folders, in both profiles and for a local connector (a temporary home, never hers)', live, async () => {
  const { root, dataDir, home, work, cleanup } = scene()
  const release = join(home, 'Library/Application Support/Faro-release')
  mkdirSync(release, { recursive: true })
  writeFileSync(join(release, 'update-ed25519.pem'), 'clave-de-firma')
  // Next to it, other folders of Application Support stay as they were.
  mkdirSync(join(home, 'Library/Application Support/Otra'), { recursive: true })
  writeFileSync(join(home, 'Library/Application Support/Otra/nota.txt'), 'se puede leer')
  const policies: [string, SandboxPolicy][] = [
    ['terminal in a box', { workDir: work, dataDir, home, network: 'none' }],
    ['terminal in automatic mode', { workDir: work, dataDir, home, network: 'none', scope: 'home' }],
    ['local connector', { workDir: work, dataDir, home, network: 'local', keychain: true, confineWrites: false }],
  ]
  try {
    for (const [name, policy] of policies) {
      assert.ok(sandboxProfile(policy).includes(`(subpath "${release}")`), `${name}: the profile closes it`)
      const key = await run(sh(`cat "${join(release, 'update-ed25519.pem')}"`), policy)
      assert.notEqual(key.code, 0, name)
      assert.doesNotMatch(key.out, /clave-de-firma/, name)
      assert.match(key.out, /not permitted/i, name)
      assert.notEqual((await run(sh(`ls "${release}"`), policy)).code, 0, name)
      // Nor can it be written to or replaced.
      if (policy.confineWrites === false || policy.scope === 'home') {
        assert.notEqual((await run(sh(`echo x > "${join(release, 'otra.pem')}"`), policy)).code, 0, name)
        assert.equal(existsSync(join(release, 'otra.pem')), false, name)
      }
      // The rest of Application Support is as it was in each profile.
      const other = await run(sh(`cat "${join(home, 'Library/Application Support/Otra/nota.txt')}"`), policy)
      assert.match(other.out, /se puede leer/, name)
    }
  } finally {
    cleanup()
  }
})

test('a third-party connector cannot read her tools\' token files nor the copies of what was uploaded to a page; the agents\' terminal keeps them (audit 3, B002 and B014)', live, async () => {
  const { dataDir, home, work, cleanup } = scene()
  const files: Record<string, string> = {
    '.npmrc': 'token-de-npm',
    '.zshrc': 'export OPENAI_API_KEY=clave-en-zshrc',
    '.zsh_history': 'historial',
    '.claude/settings.json': 'ajustes-de-claude',
    '.config/stripe/config.toml': 'clave-de-stripe',
    '.azure/accessTokens.json': 'token-de-azure',
    'Library/Application Support/Slack/Cookies': 'cookies-de-slack',
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, rel)), { recursive: true })
    writeFileSync(join(home, rel), text)
  }
  const runtimes = join(dataDir, 'runtimes')
  const copy = join(runtimes, 'subidas', 'u1', '0', 'pasaporte.pdf')
  mkdirSync(dirname(copy), { recursive: true })
  writeFileSync(copy, 'copia-del-pasaporte')
  mkdirSync(join(runtimes, 'uv'), { recursive: true })
  writeFileSync(join(runtimes, 'uv', 'uv'), 'el-programa')
  // Next to what is closed, the rest of her home stays as it was.
  mkdirSync(join(home, 'Documents'), { recursive: true })
  writeFileSync(join(home, 'Documents', 'nota.txt'), 'se puede leer')
  const connector: SandboxPolicy = { workDir: work, dataDir, home, network: 'local', inner: [{ path: runtimes, write: false }], thirdParty: true }
  const terminal: SandboxPolicy = { workDir: work, dataDir, home, network: 'internet', protect: [] }
  const terminalAuto: SandboxPolicy = { workDir: work, dataDir, home, network: 'internet', scope: 'home' }
  try {
    for (const [rel, text] of Object.entries(files)) {
      const r = await run(sh(`cat "${join(home, rel)}"`), connector)
      assert.notEqual(r.code, 0, `connector reads ${rel}`)
      assert.doesNotMatch(r.out, new RegExp(text), rel)
      // Her own terminal works with them, in a box and in automatic mode.
      for (const policy of [terminal, terminalAuto]) assert.match((await run(sh(`cat "${join(home, rel)}"`), policy)).out, new RegExp(text), `terminal ${policy.scope ?? 'box'} reads ${rel}`)
    }
    const upload = await run(sh(`cat "${copy}"`), connector)
    assert.notEqual(upload.code, 0)
    assert.doesNotMatch(upload.out, /copia-del-pasaporte/)
    assert.notEqual((await run(sh(`ls "${join(runtimes, 'subidas')}"`), connector)).code, 0, 'nor its listing')
    // The runtimes the connector is given are still read and run.
    assert.match((await run(sh(`cat "${join(runtimes, 'uv', 'uv')}"`), connector)).out, /el-programa/)
    assert.match((await run(sh(`cat "${join(home, 'Documents', 'nota.txt')}"`), connector)).out, /se puede leer/)
    // The terminal's profiles never closed the copies, and they are not closed now.
    assert.match((await run(sh(`cat "${copy}"`), terminalAuto)).out, /copia-del-pasaporte/)
    // The connector's own box and the temporary folders still work.
    assert.equal((await run(sh(`echo hola > "${join(work, 'a.txt')}" && cat "${join(work, 'a.txt')}"`), connector)).code, 0)
  } finally {
    cleanup()
  }
})

test('profile: the third-party deny of the stores and the copies is added only for a third-party connector, and closes the copies after the runtimes allowance', () => {
  const { dataDir, home, work, cleanup } = scene()
  const inner = [{ path: join(dataDir, 'runtimes'), write: false }]
  const third = sandboxProfile({ workDir: work, dataDir, home, network: 'local', inner, thirdParty: true })
  for (const rel of ['.npmrc', '.zshrc', '.zsh_history', '.claude', '.config/stripe', 'Library/Application Support/Slack']) assert.ok(third.includes(`(subpath "${join(home, rel)}")`), rel)
  const lines = third.trim().split('\n')
  const allowRuntimes = lines.findIndex((l) => l.startsWith('(allow file-read* ') && l.includes(`${join(dataDir, 'runtimes')}"`))
  const denyCopies = lines.findIndex((l) => l.startsWith('(deny file-read* file-write* ') && l.includes(join(dataDir, 'runtimes', 'subidas')))
  assert.ok(allowRuntimes > 0 && denyCopies > allowRuntimes, 'the copies are closed again after the runtimes are opened (last rule wins)')
  for (const policy of [{ workDir: work, dataDir, home, network: 'none' as const }, { workDir: work, dataDir, home, network: 'local' as const, inner, confineWrites: false, keychain: true }, { workDir: work, dataDir, home, network: 'none' as const, scope: 'home' as const }]) {
    const own = sandboxProfile(policy)
    assert.ok(!own.includes('.npmrc') && !own.includes('.zshrc') && !own.includes('subidas'), 'her terminal and Faro\'s own connectors keep what they had')
  }
  cleanup()
})

test('profile: the clipboard service is closed for a third-party connector (and for what asks for it), never for her terminal or Faro\'s own connectors', () => {
  const { dataDir, home, work, cleanup } = scene()
  const deny = '(deny mach-lookup (global-name "com.apple.pasteboard.1"))'
  const inner = [{ path: join(dataDir, 'runtimes'), write: false }]
  assert.ok(sandboxProfile({ workDir: work, dataDir, home, network: 'local', inner, thirdParty: true }).includes(deny), 'third-party connector')
  assert.ok(sandboxProfile({ workDir: work, dataDir, home, network: 'internet', clipboard: false }).includes(deny), 'a plugin, which asks for it')
  for (const policy of [{ workDir: work, dataDir, home, network: 'internet' as const }, { workDir: work, dataDir, home, network: 'local' as const, inner, confineWrites: false, keychain: true }, { workDir: work, dataDir, home, network: 'internet' as const, scope: 'home' as const }]) {
    assert.ok(!sandboxProfile(policy).includes('pasteboard'), 'her terminal (box and automatic mode) and Faro\'s own connectors keep the clipboard')
  }
  cleanup()
})

test('sandboxed command: pasteboard lookup is denied to third-party boxes without reading clipboard data', live, async () => {
  const { dataDir, home, work, cleanup } = scene()
  const inner = [{ path: join(dataDir, 'runtimes'), write: false }]
  try {
    // Ask the Mach service for its port only. No pasteboard API or contents are read, including in the controls.
    const source = join(work, 'lookup.c'), probe = join(work, 'lookup')
    writeFileSync(source, '#include <mach/mach.h>\n#include <servers/bootstrap.h>\nint main(void) { mach_port_t port; return bootstrap_look_up(bootstrap_port, "com.apple.pasteboard.1", &port) == KERN_SUCCESS ? 0 : 1; }\n')
    execFileSync('/usr/bin/clang', [source, '-o', probe])
    const paste = (policy: SandboxPolicy) => new Promise<number>((resolve) => {
      const spec = sandboxed([probe], policy)
      execFile(spec.command, spec.args, { timeout: 20_000 }, (error) => resolve(error ? Number((error as any).code ?? 1) : 0))
    })
    assert.equal(await paste({ workDir: work, dataDir, home, network: 'internet' }), 0, 'the terminal control: lookup works in the same box without the rule')
    assert.equal(await paste({ workDir: work, dataDir, home, network: 'local', inner, scope: 'box' }), 0, 'a connector box without the rule still works (control)')
    assert.notEqual(await paste({ workDir: work, dataDir, home, network: 'local', inner, thirdParty: true }), 0, 'a third-party connector')
    assert.notEqual(await paste({ workDir: work, dataDir, home, network: 'internet', clipboard: false }), 0, 'a box that asks for it')
    assert.equal(await paste({ workDir: work, dataDir, home, network: 'internet', scope: 'home' }), 0, 'the terminal in automatic mode')
  } finally {
    cleanup()
  }
})

test('profile: a box that would uncover a protected folder is refused', () => {
  const { root, dataDir, home, work, cleanup } = scene()
  assert.throws(() => sandboxProfile({ workDir: home, dataDir, home, network: 'none' }), /demasiado amplia/)
  assert.throws(() => sandboxProfile({ workDir: root, dataDir, home, network: 'none' }), /demasiado amplia/)
  assert.throws(() => sandboxProfile({ workDir: work, dataDir, home, network: 'none', inner: [{ path: '/', write: false }] }), /demasiado amplia/)
  // Inside Faro's data folder is fine: that is how a plugin's own folder is reopened.
  assert.doesNotThrow(() => sandboxProfile({ workDir: join(dataDir, 'plugins', 'p', 'data'), dataDir, home, network: 'none' }))
  cleanup()
})

test('fail closed: without sandbox-exec nothing runs, unless the dev override is set', () => {
  const policy: SandboxPolicy = { workDir: tmpdir(), dataDir: join(tmpdir(), 'nada'), network: 'none' }
  const before = process.env.FARO_DEV_NO_SANDBOX
  delete process.env.FARO_DEV_NO_SANDBOX
  assert.throws(() => sandboxed(['/bin/echo', 'hola'], policy, '/no/existe/sandbox-exec'), (e: any) => e instanceof SandboxUnavailable && e.message === SANDBOX_MISSING)
  process.env.FARO_DEV_NO_SANDBOX = '1'
  assert.deepEqual(sandboxed(['/bin/echo', 'hola'], policy, '/no/existe/sandbox-exec'), { command: '/bin/echo', args: ['hola'], profile: null })
  if (before === undefined) delete process.env.FARO_DEV_NO_SANDBOX
  else process.env.FARO_DEV_NO_SANDBOX = before
})

test('sandboxed command: cannot read Faro data or ~/.ssh, writes only in its box', live, async () => {
  const { root, dataDir, home, work, cleanup } = scene()
  const policy: SandboxPolicy = { workDir: work, dataDir, home, network: 'none' }
  const db = await run(sh(`cat "${join(dataDir, 'faro.db')}"`), policy)
  assert.notEqual(db.code, 0)
  assert.doesNotMatch(db.out, /secreto-de-faro/)
  assert.match(db.out, /not permitted/i)
  const ls = await run(sh(`ls "${dataDir}"`), policy)
  assert.notEqual(ls.code, 0)
  const key = await run(sh(`cat "${join(home, '.ssh', 'id_test')}"`), policy)
  assert.notEqual(key.code, 0)
  assert.doesNotMatch(key.out, /llave-privada/)
  // Reading elsewhere works (it is a terminal, not a jail), and so does writing in the box.
  assert.match((await run(sh(`cat "${join(root, 'publico.txt')}"`), policy)).out, /se puede leer/)
  const w = await run(sh('echo hola > nota.txt && cat nota.txt'), policy, work)
  assert.equal(w.code, 0)
  assert.match(w.out, /hola/)
  // Not in Faro's data (even though it sits in the temporary folder), nor outside the box and the temp.
  assert.notEqual((await run(sh(`echo x > "${join(dataDir, 'nuevo.txt')}"`), policy)).code, 0)
  assert.equal(existsSync(join(dataDir, 'nuevo.txt')), false)
  const outside = join(fueraDeTemp(import.meta.dirname), `.sandbox-probe-${process.pid}`)
  try {
    assert.notEqual((await run(sh(`echo x > "${outside}"`), policy)).code, 0)
    assert.equal(existsSync(outside), false)
  } finally {
    rmSync(outside, { force: true })
  }
  // It cannot signal processes outside its box (Faro itself).
  assert.notEqual((await run(sh(`kill -CONT ${process.pid}`), policy)).code, 0)
  cleanup()
})

test('sandboxed command: Faro ports closed, the rest of the network as the policy says', live, async () => {
  const { dataDir, home, work, cleanup } = scene()
  const faro = await listen()
  const other = await listen()
  try {
    const local: SandboxPolicy = { workDir: work, dataDir, home, network: 'local', ports: [faro.port] }
    const toFaro = await run(fetchLocal(faro.port), local)
    assert.equal(toFaro.code, 3, toFaro.out)
    assert.doesNotMatch(toFaro.out, /faro-local/)
    // The same request to a port that is not Faro's goes through: the block is the port rule, not the test.
    const toOther = await run(fetchLocal(other.port), local)
    assert.equal(toOther.code, 0, toOther.out)
    assert.match(toOther.out, /OK faro-local/)
    for (const network of ['internet', 'none'] as const) {
      const r = await run(fetchLocal(other.port), { workDir: work, dataDir, home, network })
      assert.equal(r.code, 3, `${network}: ${r.out}`)
    }
  } finally {
    faro.server.close()
    other.server.close()
    cleanup()
  }
})

test('shell_run: runs in the agent folder, inside the box, without network by default', live, async () => {
  const { root, dataDir, cleanup } = scene()
  const before = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(root, 'Trabajo')
  const { shellTools } = await import('../src/tools/mac.ts')
  const shell = shellTools[0]!
  // «Pregúntame antes»: this is its box (the agent's folder only, no local network). «Automático» has the whole home.
  const db = { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'ask' : d) }
  const ctx = { app: { options: { dataDir }, db }, agent: { id: 'agt_caja' }, signal: new AbortController().signal } as any
  const target = await listen()
  try {
    const action = await shell.describe({ command: 'pwd' }, ctx)
    assert.equal(action.details.Red, 'Sin red')
    const pwd = await shell.run({ command: 'pwd && echo listo > hecho.txt && cat hecho.txt' }, ctx)
    assert.match(pwd.content, new RegExp(`${join(root, 'Trabajo', 'agt_caja')}\\n`))
    assert.match(pwd.content, /listo/)
    const secret = await shell.run({ command: `cat "${join(dataDir, 'faro.db')}"` }, ctx)
    assert.doesNotMatch(secret.content, /secreto-de-faro/)
    // Another agent's folder is closed too.
    mkdirSync(join(root, 'Trabajo', 'agt_otro'), { recursive: true })
    writeFileSync(join(root, 'Trabajo', 'agt_otro', 'privado.txt'), 'de otro agente')
    assert.doesNotMatch((await shell.run({ command: `cat "${join(root, 'Trabajo', 'agt_otro', 'privado.txt')}"` }, ctx)).content, /de otro agente/)
    await assert.rejects(shell.run({ command: 'ls', cwd: dataDir }, ctx), /claves o datos privados/)
    const net = await shell.run({ command: `/usr/bin/curl -s -m 3 http://127.0.0.1:${target.port}/` }, ctx)
    assert.doesNotMatch(net.content, /faro-local/)
    // network: true is the internet, never this Mac.
    const withNet = await shell.run({ command: `/usr/bin/curl -s -m 3 http://127.0.0.1:${target.port}/`, network: true }, ctx)
    assert.doesNotMatch(withNet.content, /faro-local/)
  } finally {
    target.server.close()
    if (before === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = before
    cleanup()
  }
})

test('plugins: a plugin with network cannot reach this Mac (Faro, its browser bridge, Proton Bridge)', live, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-box-plugin-'))
  const db = new Db(dir)
  const target = await listen()
  try {
    const plugins = new Plugins(db, dir)
    const p = await plugins.write({
      name: 'Con red',
      description: 'x',
      createdBy: 'agent',
      network: true,
      tools: [
        { name: 'local', description: 'x', risk: 0, code: `return await (await fetch('http://127.0.0.1:${target.port}/')).text()` },
        { name: 'datos', description: 'x', risk: 0, code: "const fs = await import('node:fs'); fs.writeFileSync('./data/n.txt', 'ok'); return fs.readFileSync('./data/n.txt', 'utf8')" },
      ],
    })
    await assert.rejects(plugins.run(p.slug, p.tools[0]!, {}), /fetch failed|EPERM|ECONNREFUSED|not permitted/i)
    assert.equal((await plugins.run(p.slug, p.tools[1]!, {})).text, 'ok')
  } finally {
    target.server.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C052: the home terminal reads Faro’s supervisor but cannot replace its code, config or state', live, async () => {
  const { dataDir, home, work, cleanup } = scene()
  const supervisor = join(dataDir, 'supervisor')
  const launchAgents = join(home, 'Library/LaunchAgents')
  mkdirSync(supervisor)
  mkdirSync(launchAgents, { recursive: true })
  for (const name of ['faro-supervisor.sh', 'config', 'state']) writeFileSync(join(supervisor, name), 'fixture')
  const policy: SandboxPolicy = { dataDir, home, workDir: work, network: 'none', scope: 'home' }
  try {
    for (const name of ['faro-supervisor.sh', 'config', 'state']) {
      assert.equal((await run(['/bin/cat', join(supervisor, name)], policy)).out.trim(), 'fixture')
      assert.notEqual((await run(sh(`echo bad > "${join(supervisor, name)}"`), policy)).code, 0)
      assert.notEqual((await run(['/bin/rm', join(supervisor, name)], policy)).code, 0)
    }
    assert.notEqual((await run(sh(`echo bad > "${join(supervisor, 'new')}"`), policy)).code, 0)
    assert.equal((await run(sh(`echo fine > "${join(launchAgents, 'fixture.plist')}"`), policy)).code, 0, 'the existing home-scope contract is unchanged outside Faro’s supervisor')
  } finally { cleanup() }
})

test('C11 profile: no rule makes the system root CAs writable, and /Library/Keychains and SecurityServer stay closed', () => {
  const { dataDir, home, work, cleanup } = scene()
  try {
    for (const expected of ['/System/Library/Keychains', '/System/Library/Security', '/private/etc/ssl', '/etc/ssl']) {
      assert.ok((SYSTEM_TLS_CA_PATHS as readonly string[]).includes(expected), `SYSTEM_TLS_CA_PATHS includes ${expected}`)
    }
    const policies: SandboxPolicy[] = [
      { workDir: work, dataDir, home, network: 'internet', launchApps: false },
      { workDir: work, dataDir, home, network: 'local', scope: 'home' },
      { workDir: work, dataDir, home, network: 'local', thirdParty: true },
    ]
    for (const policy of policies) {
      const lines = sandboxProfile(policy).trim().split('\n')
      // Reading the public root CAs takes no rule of its own: every profile starts with (allow default) and denies only
      // what it names. That they are readable (and TLS verifies) is proved inside the box by the live test below; a line
      // that allows what is allowed already would pass this test whether or not anything worked, so none is asserted.
      for (const caPath of SYSTEM_TLS_CA_PATHS) {
        assert.ok(!lines.some((l) => l.startsWith('(allow file-write*') && l.includes(`"${caPath}"`)), `never writable: ${caPath}`)
      }
      assert.ok(lines.includes('(deny file-read* file-write* (subpath "/Library/Keychains"))'), 'closes System.keychain when policy.keychain is false')
      assert.ok(lines.includes('(deny mach-lookup (global-name "com.apple.SecurityServer"))'), 'keeps SecurityServer closed')
    }
    const ownConnector = sandboxProfile({ workDir: work, dataDir, home, network: 'local', keychain: true, confineWrites: false })
    assert.ok(!ownConnector.includes('(deny file-read* file-write* (subpath "/Library/Keychains"))'), 'keychain: true connectors retain keychain access')
  } finally {
    cleanup()
  }
})

test('C11 live TLS: sandbox reads system CAs read-only, keeps user/System keychains sealed, and verifies TLS with curl, node, python3 and git', live, async () => {
  const { dataDir, home, work, cleanup } = scene()
  const userKeychain = join(home, 'Library/Keychains')
  mkdirSync(userKeychain, { recursive: true })
  writeFileSync(join(userKeychain, 'login.keychain-db'), 'secreto-llavero-usuario')

  // Local HTTPS server using an ephemeral CA cert inside workDir, combined inside the sandbox with /etc/ssl/cert.pem.
  const tlsDir = join(work, 'tls')
  mkdirSync(tlsDir, { recursive: true })
  execFileSync('/usr/bin/openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(tlsDir, 'key.pem'), '-out', join(tlsDir, 'ca.pem'),
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' })
  const httpsServer = createHttpsServer({ key: readFileSync(join(tlsDir, 'key.pem')), cert: readFileSync(join(tlsDir, 'ca.pem')) }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('tls-ok')
  })
  await new Promise<void>((r) => httpsServer.listen(0, '127.0.0.1', r))
  const port = (httpsServer.address() as any).port
  const faro = await listen()

  const policies: [string, SandboxPolicy][] = [
    ['box', { workDir: work, dataDir, home, network: 'local', ports: [faro.port], launchApps: false }],
    ['home', { workDir: work, dataDir, home, network: 'local', ports: [faro.port], scope: 'home' }],
    ['thirdParty', { workDir: work, dataDir, home, network: 'local', ports: [faro.port], thirdParty: true }],
  ]
  try {
    for (const [name, policy] of policies) {
      // 1. Public system TLS CA paths are readable, never writable.
      const readProbe = await run(sh('head -c 32 /etc/ssl/cert.pem /private/etc/ssl/cert.pem /System/Library/Keychains/SystemRootCertificates.keychain >/dev/null && ls /System/Library/Security >/dev/null'), policy)
      assert.equal(readProbe.code, 0, `${name}: read system CA paths: ${readProbe.out}`)

      for (const roTarget of ['/private/etc/ssl/cert.pem', '/System/Library/Keychains/SystemRootCertificates.keychain', '/System/Library/Security/faro-probe']) {
        const writeProbe = await run(sh(`touch "${roTarget}"`), policy)
        assert.notEqual(writeProbe.code, 0, `${name}: cannot write ${roTarget}`)
      }

      // 2. User login.keychain and System.keychain remain completely unreadable.
      const loginProbe = await run(sh(`cat "${join(userKeychain, 'login.keychain-db')}"`), policy)
      assert.notEqual(loginProbe.code, 0, `${name}: login.keychain-db blocked`)
      assert.doesNotMatch(loginProbe.out, /secreto-llavero-usuario/)
      assert.match(loginProbe.out, /not permitted/i)

      if (existsSync('/Library/Keychains/System.keychain')) {
        const sysKcProbe = await run(sh('head -c 16 /Library/Keychains/System.keychain'), policy)
        assert.notEqual(sysKcProbe.code, 0, `${name}: /Library/Keychains/System.keychain blocked`)
        assert.match(sysKcProbe.out, /not permitted/i)
      }

      // 3. Real TLS verification using /etc/ssl/cert.pem read inside the sandbox with curl, node, python3, and git.
      const bundle = join(tlsDir, `bundle-${name}.pem`)
      const buildBundle = await run(sh(`cat /etc/ssl/cert.pem "${join(tlsDir, 'ca.pem')}" > "${bundle}"`), policy)
      assert.equal(buildBundle.code, 0, `${name}: assemble bundle from /etc/ssl/cert.pem: ${buildBundle.out}`)

      const curlTls = await run(['/usr/bin/curl', '-sS', '--cacert', bundle, `https://127.0.0.1:${port}/`], policy)
      assert.equal(curlTls.code, 0, `${name} curl: ${curlTls.out}`)
      assert.equal(curlTls.out.trim(), 'tls-ok')

      const nodeTls = await run([
        process.execPath, '-e',
        `const https = require('node:https'), fs = require('node:fs'); https.get('https://127.0.0.1:${port}/', { ca: fs.readFileSync(${JSON.stringify(bundle)}) }, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { console.log(d); process.exit(r.statusCode === 200 ? 0 : 1); }); }).on('error', e => { console.error(e); process.exit(2); });`,
      ], policy)
      assert.equal(nodeTls.code, 0, `${name} node: ${nodeTls.out}`)
      assert.equal(nodeTls.out.trim(), 'tls-ok')

      const pyTls = await run([
        '/usr/bin/python3', '-c',
        `import ssl, urllib.request; ctx = ssl.create_default_context(cafile=${JSON.stringify(bundle)}); print(urllib.request.urlopen('https://127.0.0.1:${port}/', context=ctx, timeout=5).read().decode())`,
      ], policy)
      assert.equal(pyTls.code, 0, `${name} python3: ${pyTls.out}`)
      assert.equal(pyTls.out.trim(), 'tls-ok')

      const gitTls = await run([
        '/usr/bin/git', '-c', `http.sslCAInfo=${bundle}`, 'ls-remote', `https://127.0.0.1:${port}/repo.git`,
      ], policy)
      // Server returns 200 "tls-ok" (not a git smart HTTP response), so git fails parsing response AFTER TLS succeeds (never an SSL certificate error).
      assert.doesNotMatch(gitTls.out, /SSL certificate problem|certificate verify failed|unable to get local issuer/i, `${name} git TLS handshake succeeded: ${gitTls.out}`)

      // 4. Faro's own port and network:none stay isolated.
      const faroBlocked = await run(fetchLocal(faro.port), policy)
      assert.equal(faroBlocked.code, 3, `${name}: Faro port stays blocked`)
    }
    const noNet = await run(['/usr/bin/curl', '-sS', '--cacert', join(tlsDir, 'ca.pem'), `https://127.0.0.1:${port}/`], { workDir: work, dataDir, home, network: 'none' })
    assert.notEqual(noNet.code, 0, 'network:none still blocks outbound TLS')
  } finally {
    httpsServer.close()
    faro.server.close()
    cleanup()
  }
})
