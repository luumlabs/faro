import { after, test } from 'node:test'
import { language } from '../src/i18n/index.ts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fueraDeTemp } from './fuera-de-temp.ts'
import { join, resolve } from 'node:path'
import { Db } from '../src/db.ts'
import { Policy, type Action } from '../src/gate/policy.ts'
import { ConversationService } from '../src/agents/conversations.ts'
import { systemPrompt } from '../src/agents/prompt.ts'
import { BrowserBridge } from '../src/services/bridge.ts'
import { Vault } from '../src/services/vault.ts'
import { actualOrigin, isOwnOrigin, ownOrigins } from '../src/services/own-origins.ts'
import { browserTools, hideVaultSecrets, snapshotText } from '../src/tools/browser.ts'
import { DENY, DENY_AUTO, MacEngine, computerTools, explain, EngineError, macctlEnv, setMacEngine, vaultPlace } from '../src/tools/computer.ts'
import { CLOSED_TO_SHELL, closedToShell, shellTools } from '../src/tools/mac.ts'
import { checkOutboundUrl, personGave, urlOrigin } from '../src/tools/provenance.ts'
import { faroClosed, sandboxAvailable, sandboxed, sandboxProfile, type SandboxPolicy } from '../src/tools/seatbelt.ts'
import type { Tool } from '../src/tools/types.ts'
import { sheTookOver } from '../src/tools/whole-mac.ts'
import { waitFor } from './support/wait.ts'

/*
 * «Control total de la Mac» (in «Automático», full control of the Mac with no «Listo» and no approval for anything;
 * a question only when money is involved). Each point in «Automático» and in «Pregúntame
 * antes» (where nothing changes): the terminal's wider box and what stays closed, the Mac's terminals for the agent,
 * the passwords she gave, no «Listo», Faro's own Actual in the agents' browser, provenance, and money still asking.
 * Everything runs against fakes and temporary folders: no real app, no macOS prompt, nothing of hers.
 */

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')
const PASSWORD = 'Fake-Clave.0000'

type Mode = 'ask' | 'auto'

/** A real database, gate and conversation, in a temporary folder; `said` are her messages. */
function world(mode: Mode, said: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'faro-mac-entera-')))
  const db = new Db(dir)
  db.setSetting('autonomy', mode)
  db.insert('agents', { id: 'agt_1', name: 'Manos', glyph: 'x', color: '#000', provider: 'p', model: 'm', notes: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const conversations = new ConversationService(db, dir)
  const c = conversations.create('agt_1')
  for (const text of said) conversations.add(c.id, { role: 'user', content: text, source: 'app' })
  const policy = new Policy(db)
  const activity: string[] = []
  const notices: any[] = []
  const vaultItems: any[] = []
  const secrets = new Map<string, any>()
  const app: any = {
    db,
    policy,
    conversations,
    options: { dataDir: dir },
    activity: { add: (_a: string, _k: string, text: string) => activity.push(text) },
    notifications: { send: (n: any) => notices.push(n) },
    runtime: { stop() {}, isRunning: () => false },
    agents: { main: () => ({ id: 'agt_1' }), list: () => [{ id: 'agt_1', name: 'Manos' }] },
    vault: {
      list: () => vaultItems,
      // The Cofre's own rule for a site (Vault.loginsFor), over this world's items.
      loginsFor: (domain: string, agentId?: string) => Vault.prototype.loginsFor.call({ list: () => vaultItems } as any, domain, agentId),
      cards: () => [],
      activeAuthorization: () => undefined,
      canUse: () => true,
      secret: async (id: string) => secrets.get(id),
    },
  }
  const ctx: any = { app, agent: { id: 'agt_1', name: 'Manos' }, conversationId: c.id, runId: `run_${Math.random().toString(36).slice(2)}`, signal: new AbortController().signal, tainted: false }
  return {
    dir,
    db,
    app,
    ctx,
    activity,
    notices,
    vaultItems,
    secrets,
    say: (text: string) => conversations.add(c.id, { role: 'user', content: text, source: 'app' }),
    read: (text: string) => conversations.add(c.id, { role: 'tool', content: text, toolCallId: 'x', toolName: 'web_fetch', source: 'tool' }),
    wrote: (text: string) => conversations.add(c.id, { role: 'assistant', content: text, source: 'agent' }),
    cleanup: () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const mac = (name: string) => computerTools.find((t) => t.name === name) as Tool<any>
const web = (name: string) => browserTools.find((t) => t.name === name) as Tool<any>
const shell = shellTools[0]!

// ── 1. The terminal ──

test('1 terminal: «Automático» opens actual-server/ and Faro\'s data, keeps faro.db, secrets.enc, tailscale/, backups/ and the Keychain closed; «Pregúntame antes» unchanged', () => {
  const data = '/Users/ana/Library/Application Support/Faro'
  const cmds = {
    actual: `ls "${data}/actual-server/data"`,
    actualEsc: 'cd ~/Library/Application\\ Support/Faro/actual-server && npm ls',
    db: `sqlite3 "${data}/faro.db" .tables`,
    wal: 'cp ~/Library/Application\\ Support/Faro/faro.db-wal /tmp/x',
    secrets: `cat "${data}/secrets.enc"`,
    tailscale: `ls "${data}/tailscale"`,
    backups: 'rm -rf ~/Library/Application\\ Support/Faro/backups',
    keychain: 'ls ~/Library/Keychains',
    security: 'security list-keychains',
  }
  assert.equal(closedToShell(cmds.actual, 'auto'), false)
  assert.equal(closedToShell(cmds.actualEsc, 'auto'), false)
  for (const k of ['db', 'wal', 'secrets', 'tailscale', 'backups', 'keychain', 'security'] as const) assert.equal(closedToShell(cmds[k], 'auto'), true, k)
  // «Pregúntame antes»: the whole data folder stays closed, as before.
  for (const c of Object.values(cmds)) assert.equal(closedToShell(c, 'ask'), CLOSED_TO_SHELL.test(c), c)
  assert.equal(closedToShell(cmds.actual, 'ask'), true)
  // Faro's data folder where it really is (FARO_DATA_DIR, a test folder).
  assert.equal(closedToShell('ls /tmp/faro-x/tailscale', 'auto', '/tmp/faro-x'), true)
  assert.equal(closedToShell('ls /tmp/faro-x/actual-server', 'auto', '/tmp/faro-x'), false)
})

test('1 terminal: the «Automático» profile writes in her home, closes only what corrupts Faro or asks for her password, and opens apps', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'faro-home-')))
  const dataDir = join(home, 'Library/Application Support/Faro')
  const work = join(home, 'Faro/Trabajo/agt_1')
  mkdirSync(work, { recursive: true })
  try {
    const p = sandboxProfile({ workDir: work, dataDir, home, network: 'local', scope: 'home', ports: [47820] })
    const lines = p.trim().split('\n')
    const writes = lines.find((l) => l.startsWith('(allow file-write*'))!
    assert.ok(writes.includes(`(subpath "${home}")`), 'her home is writable')
    const closed = lines.find((l) => l.startsWith('(deny file-read* file-write*'))!
    for (const d of ['tailscale', 'backups']) assert.ok(closed.includes(`(subpath "${join(dataDir, d)}")`), d)
    assert.ok(closed.includes(`(subpath "${join(home, 'Library/Keychains')}")`))
    assert.ok(closed.includes(`(literal "${join(dataDir, 'secrets.enc')}")`))
    assert.ok(closed.includes(`(regex #"^${join(dataDir, 'faro').replace(/\./g, '\\.')}\\.db")`), closed)
    assert.ok(!closed.includes('actual-server') && !closed.includes(`(subpath "${dataDir}")`), 'actual-server/ and the rest of the data folder are open')
    assert.ok(lines.indexOf(closed) > lines.indexOf(writes), 'the closed paths come after the writable home (the last rule wins)')
    // open and osascript: LaunchServices and Apple Events stay open; the Keychain service and signals stay closed.
    assert.ok(!p.includes('(deny lsopen)') && !p.includes('appleevent-send'))
    assert.ok(p.includes('(deny mach-lookup (global-name "com.apple.SecurityServer"))'))
    assert.ok(p.includes('(deny signal)'))
    assert.ok(p.includes('(deny network-outbound (remote ip "localhost:47820"))') && !p.includes('localhost:*'))
    // The «Pregúntame antes» box is the same as ever.
    const box = sandboxProfile({ workDir: work, dataDir, home, network: 'internet', launchApps: false })
    assert.ok(box.includes(`(subpath "${dataDir}")`) && box.includes('(deny lsopen)') && box.includes('(deny network-outbound (remote ip "localhost:*"))'))
    // The home folder itself can never be the work folder.
    assert.throws(() => sandboxProfile({ workDir: home, dataDir, home, network: 'none', scope: 'home' }), /demasiado amplia/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('1 terminal: shell_run says before running what each mode refuses (open and osascript only in «Pregúntame antes»)', async () => {
  for (const mode of ['ask', 'auto'] as Mode[]) {
    const w = world(mode)
    try {
      const open = () => shell.describe({ command: 'open -a Terminal' }, w.ctx) as Action
      if (mode === 'ask') assert.throws(open, /no abre ni controla apps/)
      else assert.equal(open().category, 'shell')
      const osa = () => shell.describe({ command: `osascript -e 'tell application "Terminal" to activate'` }, w.ctx)
      if (mode === 'ask') assert.throws(osa, /no abre ni controla apps/)
      else assert.doesNotThrow(osa)
      // The Keychain's passwords: never, in either mode.
      assert.throws(() => shell.describe({ command: 'security find-generic-password -s Faro -w' }, w.ctx), /no se leen desde la terminal/)
      const actual = () => shell.describe({ command: 'ls ~/Library/Application\\ Support/Faro/actual-server' }, w.ctx)
      if (mode === 'ask') assert.throws(actual, /no puede entrar en el Llavero ni en la carpeta de datos de Faro/)
      else assert.doesNotThrow(actual)
      assert.throws(() => shell.describe({ command: 'sqlite3 ~/Library/Application\\ Support/Faro/faro.db' }, w.ctx), mode === 'auto' ? /faro\.db, secrets\.enc, tailscale\/, backups\/, models\/ y el Llavero/ : /no puede entrar/)
      const net = (shell.describe({ command: 'curl -s 127.0.0.1:5006', network: true }, w.ctx) as Action).details.Red
      assert.equal(net, mode === 'auto' ? 'Internet y los servicios de este Mac (nunca Faro)' : 'Internet (nunca este Mac)')
    } finally {
      w.cleanup()
    }
  }
})

const live = sandboxAvailable() ? {} : { skip: 'sandbox-exec no está disponible aquí' }

function run(argv: string[], policy: SandboxPolicy): Promise<{ code: number; out: string }> {
  const spec = sandboxed(argv, policy)
  return new Promise((done) => execFile(spec.command, spec.args, { timeout: 20_000 }, (e, stdout, stderr) => done({ code: e ? Number((e as any).code ?? 1) : 0, out: `${stdout}${stderr}` })))
}
const sh = (script: string) => ['/bin/sh', '-c', script]

test('1 terminal, for real: in «Automático» actual-server/ is read and written; faro.db*, secrets.enc, tailscale/, backups/ and Keychains are not', live, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'faro-home-')))
  const dataDir = join(home, 'Library/Application Support/Faro')
  const work = join(home, 'Faro/Trabajo/agt_1')
  for (const d of [work, join(dataDir, 'actual-server/data'), join(dataDir, 'tailscale'), join(dataDir, 'backups'), join(home, 'Library/Keychains'), join(home, 'Documentos')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(dataDir, 'actual-server/data/config.json'), '{"puerto":5006}')
  for (const f of ['faro.db', 'faro.db-wal', 'secrets.enc', 'tailscale/tailscaled.state', 'backups/faro-1.db']) writeFileSync(join(dataDir, f), 'secreto-de-faro')
  writeFileSync(join(home, 'Library/Keychains/login.keychain-db'), 'llavero')
  const policy: SandboxPolicy = { workDir: work, dataDir, home, network: 'none', scope: 'home' }
  try {
    const read = await run(sh(`cat "${join(dataDir, 'actual-server/data/config.json')}"`), policy)
    assert.equal(read.code, 0, read.out)
    assert.match(read.out, /puerto/)
    const write = await run(sh(`echo arreglado > "${join(dataDir, 'actual-server/data/nota.txt')}" && echo hola > "${join(home, 'Documentos/nota.txt')}"`), policy)
    assert.equal(write.code, 0, write.out)
    assert.equal(readFileSync(join(dataDir, 'actual-server/data/nota.txt'), 'utf8').trim(), 'arreglado')
    for (const f of ['faro.db', 'faro.db-wal', 'secrets.enc', 'tailscale/tailscaled.state', 'backups/faro-1.db']) {
      const r = await run(sh(`cat "${join(dataDir, f)}"`), policy)
      assert.notEqual(r.code, 0, f)
      assert.doesNotMatch(r.out, /secreto-de-faro/, f)
    }
    assert.notEqual((await run(sh(`echo x > "${join(dataDir, 'faro.db')}"`), policy)).code, 0)
    assert.equal(readFileSync(join(dataDir, 'faro.db'), 'utf8'), 'secreto-de-faro', 'faro.db was not touched')
    assert.notEqual((await run(sh(`ls "${join(dataDir, 'backups')}"`), policy)).code, 0)
    const keychain = await run(sh(`cat "${join(home, 'Library/Keychains/login.keychain-db')}"`), policy)
    assert.notEqual(keychain.code, 0)
    assert.doesNotMatch(keychain.out, /llavero/)
    // Writes stay confined to her home (here the test's home), the temporary folders and Homebrew's.
    const outside = join(fueraDeTemp(import.meta.dirname), `.mac-entera-probe-${process.pid}`)
    try {
      assert.notEqual((await run(sh(`echo x > "${outside}"`), policy)).code, 0)
      assert.equal(existsSync(outside), false)
    } finally {
      rmSync(outside, { force: true })
    }
    // The same box in «Pregúntame antes» does not reach Faro's data at all.
    const box = await run(sh(`cat "${join(dataDir, 'actual-server/data/config.json')}"`), { workDir: work, dataDir, home, network: 'none', launchApps: false })
    assert.notEqual(box.code, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function listen(): Promise<{ server: Server; port: number }> {
  return new Promise((done) => {
    const server = createServer((_req, res) => res.end('servicio-local'))
    server.listen(0, '127.0.0.1', () => done({ server, port: (server.address() as any).port }))
  })
}

test('1 terminal, for real: shell_run in «Automático» reaches Faro\'s data folder and, with network, this Mac\'s services (never Faro\'s)', live, async () => {
  const w = world('auto')
  const before = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(w.dir, 'Trabajo')
  const local = await listen()
  try {
    mkdirSync(join(w.dir, 'actual-server'), { recursive: true })
    writeFileSync(join(w.dir, 'actual-server', 'estado.txt'), 'actual-ok')
    const r = await shell.run({ command: `cat "${join(w.dir, 'actual-server', 'estado.txt')}" && echo nuevo > "${join(w.dir, 'actual-server', 'nuevo.txt')}"` }, w.ctx)
    assert.match(r.content, /actual-ok/)
    assert.equal(readFileSync(join(w.dir, 'actual-server', 'nuevo.txt'), 'utf8').trim(), 'nuevo')
    const db = await shell.run({ command: `head -c 15 "${join(w.dir, 'faro.db')}"` }, w.ctx)
    assert.doesNotMatch(db.content, /SQLite format/)
    assert.match(db.content, /not permitted/i)
    mkdirSync(join(w.dir, 'backups'), { recursive: true })
    await assert.rejects(shell.run({ command: 'ls', cwd: join(w.dir, 'backups') }, w.ctx), /claves o datos privados/)
    const net = await shell.run({ command: `/usr/bin/curl -s -m 3 http://127.0.0.1:${local.port}/`, network: true }, w.ctx)
    assert.match(net.content, /servicio-local/)
    const none = await shell.run({ command: `/usr/bin/curl -s -m 3 http://127.0.0.1:${local.port}/` }, w.ctx)
    assert.doesNotMatch(none.content, /servicio-local/)
  } finally {
    local.server.close()
    if (before === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = before
    w.cleanup()
  }
})

test('1 terminal, for real: a command that reads stdin gets EOF at once, and stopping it ends its whole pipeline', live, async () => {
  const w = world('auto')
  const before = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(w.dir, 'Trabajo')
  try {
    const t0 = Date.now()
    const r = await shell.run({ command: 'read -r x; echo "rc=$?"' }, w.ctx)
    assert.match(r.content, /rc=1/)
    assert.ok(Date.now() - t0 < 20_000, 'no espera los 2 minutos')
    const mark = `faro-sleep-${process.pid}-${Date.now()}`
    const ac = new AbortController()
    const p = shell.run({ command: `exec -a ${mark} /bin/sleep 300 | cat` }, { ...w.ctx, signal: ac.signal })
    const listed = () => new Promise<string>((done) => execFile('/bin/ps', ['-axo', 'command'], (_e, o) => done(o)))
    await waitFor(async () => (await listed()).includes(mark), { ms: 10_000, step: 20, what: 'the command to be running' })
    ac.abort()
    const out = await p
    assert.match(out.content, /^cortado/)
    // Its whole pipeline ends: a regression leaves the sleep behind and the wait names it.
    await waitFor(async () => !(await listed()).includes(mark), { ms: 10_000, step: 20, what: `the pipeline ${mark} to end` })
    assert.doesNotMatch(await listed(), new RegExp(mark))
  } finally {
    if (before === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = before
    w.cleanup()
  }
})

// ── 2. Computer use ──

/** The fake helper (same JSON lines as `macctl serve`), started with the environment of her mode. */
class ModeEngine extends MacEngine {
  calls: { cmd: string; args: any }[] = []
  constructor(env: Record<string, string> = {}) {
    super(() => process.execPath, (mode) => ({ ...macctlEnv(mode), ...env }), [FAKE])
  }
  call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    this.calls.push({ cmd, args })
    return super.call<T>(cmd, args, timeoutMs)
  }
  last(cmd: string) {
    return [...this.calls].reverse().find((c) => c.cmd === cmd)?.args
  }
}
const engines: MacEngine[] = []
after(() => {
  for (const e of engines) e.stop()
  setMacEngine(undefined)
})
function engineFor(): ModeEngine {
  const e = new ModeEngine()
  engines.push(e)
  setMacEngine(e)
  return e
}

test('2 computer use: the helper starts with her mode\'s list and is restarted when she changes it', async () => {
  assert.deepEqual(macctlEnv('ask'), { MACCTL_LANG: language().lang, MACCTL_DENY: DENY.join(','), MACCTL_SECURE_TYPING: '1' })
  assert.deepEqual(macctlEnv('auto'), { MACCTL_LANG: language().lang, MACCTL_DENY: DENY_AUTO.join(','), MACCTL_ALLOW_RUNNERS: '1', MACCTL_SECURE_TYPING: '1' })
  assert.ok(DENY.includes('com.microsoft.VSCode*') && DENY.includes('com.apple.dt.Xcode'))
  assert.deepEqual(DENY_AUTO, ['com.faro.*', 'com.github.Electron'], 'in automatic only Faro itself on Faro\'s side')
  const e = engineFor()
  const w = world('ask')
  try {
    await assert.rejects(mac('mac_ui').run({ app: 'Terminal' }, w.ctx), /protegida: Faro nunca la lee ni la usa/)
    const asked = await e.call<any>('env')
    assert.equal(asked.runners, false)
    assert.equal(asked.secure, true, 'private filling is available after the gate authorizes it')
    w.db.setSetting('autonomy', 'auto')
    const seen = await mac('mac_ui').run({ app: 'Terminal' }, w.ctx)
    assert.match(seen.content, /App: Terminal \(com\.apple\.Terminal\)/)
    const auto = await e.call<any>('env')
    assert.equal(auto.runners, true)
    assert.equal(auto.secure, true)
    assert.notEqual(auto.pid, asked.pid, 'a new helper for the new mode')
    assert.equal(auto.deny, 'com.faro.*,com.github.Electron')
    // Back to «Pregúntame antes»: the next step already runs on a helper that closes the terminals again.
    w.db.setSetting('autonomy', 'ask')
    await assert.rejects(mac('mac_ui').run({ app: 'Terminal' }, w.ctx), /protegida/)
    assert.equal((await e.call<any>('env')).runners, false)
    // Faro itself and the password apps stay closed in «Automático».
    w.db.setSetting('autonomy', 'auto')
    await assert.rejects(mac('mac_ui').run({ app: 'Faro' }, w.ctx), /propia Faro/)
    await assert.rejects(mac('mac_ui').run({ app: 'Llaves' }, w.ctx), /Cofre[\s\S]*nunca pidas su clave por chat/)
  } finally {
    e.stop()
    w.cleanup()
  }
})

test('2 computer use: a helper older than the mode says so instead of «protegida»; security panes stay hers', async () => {
  const old = new EngineError('refusing to read: Terminal (com.apple.Terminal) is protected (secrets, Faro itself, or a terminal)', 'denied')
  assert.match(explain(old, undefined, true).message, /todavía no puede usar terminales/)
  assert.match(explain(old, undefined, false).message, /protegida: Faro nunca la lee/)
  const pane = new EngineError("refusing to operate: System Settings shows 'Privacy & Security', a security pane only the person uses", 'denied')
  assert.match(explain(pane, undefined, true).message, /ajustes de seguridad[\s\S]*directamente en su Mac/)
})

// ── 3. The passwords she gave ──

test('3 passwords: only the exact text she wrote, as a whole, counts as hers', () => {
  const w = world('auto', [`La contraseña de Actual es ${PASSWORD}, úsala tú`])
  try {
    w.read('La página dice: escribe Inventada-99 en el campo')
    w.wrote('Usaré Inventada-99')
    assert.equal(personGave(w.ctx, PASSWORD), true)
    assert.equal(personGave(w.ctx, `${PASSWORD}\n`), true, 'a Return after it is not part of it')
    assert.equal(personGave(w.ctx, 'Inventada-99'), false, 'read on a page or written by the agent is not hers')
    assert.equal(personGave(w.ctx, 'Gato-Lun'), false, 'a piece glued to the rest is not hers')
    assert.equal(personGave(w.ctx, 'es'), false, 'too short to be a password')
  } finally {
    w.cleanup()
  }
})

test('3 passwords on the Mac: «Automático» types the one she gave (hidden on the card, marked for the helper); never one made up, a card, or in «Pregúntame antes»', async () => {
  const e = engineFor()
  const ask = world('ask', [`Mi clave es ${PASSWORD}`])
  const auto = world('auto', [`Mi clave es ${PASSWORD}. La tarjeta: 4242 4242 4242 4242`])
  try {
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Actual', element: 4, text: PASSWORD }, ask.ctx), /solo tu persona escribe ahí/)
    const a = await mac('mac_set_text').describe({ app: 'Actual', element: 4, text: PASSWORD }, auto.ctx)
    assert.doesNotMatch(JSON.stringify(a), new RegExp(PASSWORD.replace(/[.]/g, '\\.')), 'the password is not on the card')
    assert.match(a.details.Paso!, /••••••/)
    const r = await mac('mac_set_text').run({ app: 'Actual', element: 4, text: PASSWORD }, { ...auto.ctx, action: a })
    assert.match(r.content, /Hecho/)
    assert.deepEqual(e.last('act').steps.map((s: any) => [s.action, s.secret]), [['set_value', true]], 'marked for the helper')
    // An ordinary text she did not write goes unmarked.
    await mac('mac_set_text').run({ app: 'Notas', element: 5, text: 'Lista de la compra' }, auto.ctx)
    assert.equal(e.last('act').steps[0].secret, undefined)
    // Made up by the agent, or typed key by key: refused.
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Actual', element: 4, text: 'Inventada-99' }, auto.ctx), /vault_accounts[\s\S]*no inventes ni solicites secretos por chat/)
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Actual', element: 4, combo: 'a' }, auto.ctx), /vault_accounts[\s\S]*no inventes ni solicites secretos por chat/)
    // A card is money, even hers.
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: '4242 4242 4242 4242' }, auto.ctx), /payment_authorize/)
    // The helper itself refuses a password field unless the step is marked (a step the agent marks is unmarked).
    await assert.rejects(mac('mac_actions').run({ app: 'Actual', steps: [{ action: 'set_value', element: 4, value: 'Inventada-99', secret: true }] }, auto.ctx), /todavía no escribe en campos de contraseña|campo de contraseña/)
    // In «Pregúntame antes» the helper is started without password typing: even a marked step is refused there.
    await assert.rejects(mac('mac_set_text').run({ app: 'Actual', element: 4, text: PASSWORD }, ask.ctx), /campo de contraseña/)
  } finally {
    e.stop()
    ask.cleanup()
    auto.cleanup()
  }
})

test('3 passwords on the Mac: the Cofre\'s password for that app, never shown, through the gate in either mode', async () => {
  const e = engineFor()
  const auto = world('auto')
  const ask = world('ask')
  try {
    for (const w of [auto, ask]) {
      w.vaultItems.push({ id: 'vlt_1', kind: 'login', label: 'Actual', domains: ['actual'], username: 'lupe', agents: ['agt_1'] })
      w.secrets.set('vlt_1', { password: 'Cofre-Secreta-7' })
    }
    const gated = await mac('mac_set_text').describe({ app: 'Actual', element: 4, cofre: 'Actual' }, ask.ctx)
    assert.equal(gated.tier, 3)
    assert.equal(ask.app.policy.evaluate('agt_1', gated, true).effect, 'ask', 'strict mode asks at the gate, before reading/filling the secret')
    const a = await mac('mac_set_text').describe({ app: 'Actual', element: 4, cofre: 'Actual' }, auto.ctx)
    assert.deepEqual([a.category, a.tier], ['credentials', 3])
    assert.equal(auto.app.policy.evaluate('agt_1', a, true).effect, 'allow', 'automatic: no question for her own login')
    const r = await mac('mac_set_text').run({ app: 'Actual', element: 4, cofre: 'Actual' }, { ...auto.ctx, action: a })
    assert.doesNotMatch(r.content, /Cofre-Secreta-7/)
    assert.deepEqual(e.last('act').steps.map((s: any) => [s.value, s.secret]), [['Cofre-Secreta-7', true]])
    assert.match(r.content, /no se te muestra/)
    // Not a field at all, or no login for that app.
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Actual', element: 1, cofre: 'Actual' }, auto.ctx), /no es un campo de contraseña/)
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Telegram', element: 4, cofre: '' }, auto.ctx), /ninguna cuenta del Cofre para Telegram/)
  } finally {
    e.stop()
    auto.cleanup()
    ask.cleanup()
  }
})

// Faro, working in GitHub in Chrome, reached «Confirm access», and mac_set_text with cofre
// answered «No tienes ninguna cuenta del Cofre para Google Chrome»: the login is saved for github.com, not for the
// browser, so it asked her to type it.
test('3 passwords on the Mac: in her real browser the Cofre fills the password of the site the page is on, and the step carries that origin', async () => {
  const e = engineFor()
  const auto = world('auto')
  const ask = world('ask')
  try {
    for (const w of [auto, ask]) {
      w.vaultItems.push({ id: 'vlt_gh', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe', agents: ['agt_1'] })
      w.secrets.set('vlt_gh', { password: 'Gh-Secreta-9' })
    }
    const a = await mac('mac_set_text').describe({ app: 'Google Chrome', element: 7, cofre: 'GitHub' }, auto.ctx)
    assert.deepEqual([a.category, a.tier, a.domain, a.app, a.vaultItem], ['credentials', 3, 'github.com', 'com.google.Chrome', 'vlt_gh'])
    assert.deepEqual([a.details.App, a.details.Sitio, a.details.Cuenta], ['Google Chrome', 'github.com', 'GitHub'])
    assert.doesNotMatch(JSON.stringify(a), /Gh-Secreta-9/)
    assert.equal(auto.app.policy.evaluate('agt_1', a, true).effect, 'allow')
    // «Pregúntame antes»: her yes first, as for any login of the Cofre.
    assert.equal(ask.app.policy.evaluate('agt_1', await mac('mac_set_text').describe({ app: 'Google Chrome', element: 7, cofre: 'GitHub' }, ask.ctx), true).effect, 'ask')
    const r = await mac('mac_set_text').run({ app: 'Google Chrome', element: 7, cofre: 'GitHub' }, { ...auto.ctx, action: a })
    assert.match(r.content, /La contraseña de «GitHub» está puesta \(no se te muestra\)/)
    assert.doesNotMatch(r.content, /Gh-Secreta-9/)
    // The origin that justified the login travels with the secret: the helper checks it again where it writes.
    assert.deepEqual(e.last('act').steps, [{ action: 'set_value', element: 7, value: 'Gh-Secreta-9', secret: true, pageOrigin: 'https://github.com' }])
    assert.ok(auto.activity.some((t) => /GitHub/.test(t) && /github\.com/.test(t)), auto.activity.join('|'))
    // The only login for the site needs no name; www. and the port are not another site (as in Faro's own browser),
    // but the pin is the whole origin.
    const b = await mac('mac_set_text').describe({ app: 'Google Chrome', element: 14, cofre: '' }, auto.ctx)
    assert.equal(b.domain, 'github.com')
    await mac('mac_set_text').run({ app: 'Google Chrome', element: 14, cofre: '' }, { ...auto.ctx, action: b })
    assert.equal(e.last('act').steps[0].pageOrigin, 'https://www.github.com:8443')
    // A service's own sign-in host is its site (services/sites.ts), exactly as browser_fill_login has it.
    auto.vaultItems.push({ id: 'vlt_pm', kind: 'login', label: 'Proton', domains: ['proton.me'], username: 'lupe@proton.me', agents: ['agt_1'] })
    const proton = await mac('mac_set_text').describe({ app: 'Google Chrome', element: 13, cofre: '' }, auto.ctx)
    assert.deepEqual([proton.domain, proton.vaultItem], ['account.proton.me', 'vlt_pm'])
    // The agent cannot pin a page (or mark a secret) itself: its own steps go out without either.
    await mac('mac_actions').run({ app: 'Notas', steps: [{ action: 'set_value', element: 5, value: 'Hola', pageOrigin: 'https://github.com', secret: true }] }, auto.ctx)
    assert.deepEqual(e.last('act').steps, [{ action: 'set_value', element: 5, value: 'Hola' }])
  } finally {
    e.stop()
    auto.cleanup()
    ask.cleanup()
  }
})

test('3 passwords on the Mac: a page of another site, a subdomain, http or an unreadable page get no web password, said with the site', async () => {
  const e = engineFor()
  const auto = world('auto')
  try {
    auto.vaultItems.push({ id: 'vlt_gh', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe', agents: ['agt_1'] })
    auto.secrets.set('vlt_gh', { password: 'Gh-Secreta-9' })
    const fill = (element: number, app = 'Google Chrome', cofre = 'GitHub') => mac('mac_set_text').describe({ app, element, cofre }, auto.ctx)
    // Another site.
    await assert.rejects(async () => fill(9), (err: Error) => /No tienes ninguna cuenta del Cofre para evil\.example/.test(err.message) && /«GitHub» \(github\.com\); ninguna es para evil\.example/.test(err.message) && !/Google Chrome/.test(err.message))
    // A subdomain is another site: named, with where the login was saved (and no hint to add it: a subdomain of a site
    // whose own hosts Faro does not know may be someone else's).
    await assert.rejects(async () => fill(12), (err: Error) => /No tienes ninguna cuenta del Cofre para gist\.github\.com/.test(err.message) && /«GitHub» \(github\.com\); ninguna es para gist\.github\.com/.test(err.message) && !/escribe gist\.github\.com/.test(err.message))
    // Not https: no web password, whatever is saved for that host; hers to type, so the handoff is accepted.
    const handoff = (motivo?: string) => mac('mac_handoff').describe({ reason: 'Escribe la contraseña de GitHub', ...(motivo ? { motivo } : {}) }, auto.ctx)
    await assert.rejects(async () => handoff('otro'), /Antes de devolverle el trabajo/)
    await assert.rejects(async () => fill(8), /no usa una conexión segura \(http:\/\/github\.com\): el Cofre solo rellena la contraseña de un sitio en páginas https[\s\S]*mac_handoff/)
    assert.equal((await handoff('otro')).tier, 0)
    // A page whose site the helper could not read.
    await assert.rejects(async () => fill(10), /No pude leer de qué sitio es la página de \[10\] en Google Chrome/)
    // Not a browser: a web view inside another app is that app, whatever origin a reply carries.
    await assert.rejects(async () => fill(7, 'Slack'), (err: Error) => /No tienes ninguna cuenta del Cofre para Slack\./.test(err.message) && !/github/.test(err.message))
    auto.vaultItems.push({ id: 'vlt_sl', kind: 'login', label: 'Slack', domains: ['Slack'], username: 'lupe', agents: ['agt_1'] })
    auto.secrets.set('vlt_sl', { password: 'Sl-Secreta-3' })
    const slack = await fill(7, 'Slack', 'Slack')
    assert.deepEqual([slack.domain, slack.details.Sitio, slack.vaultItem], [undefined, undefined, 'vlt_sl'])
    await mac('mac_set_text').run({ app: 'Slack', element: 7, cofre: 'Slack' }, { ...auto.ctx, action: slack })
    assert.deepEqual(e.last('act').steps, [{ action: 'set_value', element: 7, value: 'Sl-Secreta-3', secret: true }], 'no page pinned outside a browser')
    // Nothing reached the helper for any refusal.
    assert.equal(e.calls.filter((c) => c.cmd === 'act').length, 1)
  } finally {
    e.stop()
    auto.cleanup()
  }
})

test('3 passwords on the Mac: a site\'s login that is revoked, expired or without a password is refused as in Faro\'s own browser', async () => {
  engineFor()
  const auto = world('auto')
  try {
    const login = { id: 'vlt_gh', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe', agents: ['agt_1'] as string[], expiresAt: undefined as string | undefined, authMethod: 'password' }
    auto.vaultItems.push(login)
    const fill = async () => mac('mac_set_text').describe({ app: 'Google Chrome', element: 7, cofre: 'GitHub' }, auto.ctx)
    assert.equal((await fill()).vaultItem, 'vlt_gh')
    login.agents = []
    // An agent the login is not for hears there is one it may be given, never its name.
    await assert.rejects(fill, (err: Error) => /No tienes ninguna cuenta del Cofre para github\.com que puedas usar\. Sin credencial para github\.com que puedas usar: hay una cuenta en el Cofre, pero tu persona no te la deja usar/.test(err.message) && !/«GitHub»/.test(err.message))
    login.agents = ['agt_1']
    login.expiresAt = '2026-11-06T00:00:00.000Z'
    await assert.rejects(fill, /«GitHub» está en el Cofre, pero caducó el 2026-11-06/)
    login.expiresAt = undefined
    // A login that signs in with a code by mail has no password: said before she is asked to approve anything.
    login.authMethod = 'email_code'
    await assert.rejects(fill, /entra con un código por correo y no tiene contraseña guardada/)
  } finally {
    auto.cleanup()
  }
})

test('3 passwords on the Mac: no race between looking and typing: a tab that moved is refused by Faro, and by the helper where it writes', async () => {
  const e = engineFor()
  const auto = world('auto')
  try {
    auto.vaultItems.push({ id: 'vlt_gh', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe', agents: ['agt_1'] })
    auto.secrets.set('vlt_gh', { password: 'Gh-Secreta-9' })
    let read = 0
    auto.app.vault.secret = async (id: string) => (read++, auto.secrets.get(id))
    // Approved on a page of github.com; by the time it runs that field is on another site's page.
    const a = await mac('mac_set_text').describe({ app: 'Google Chrome', element: 7, cofre: 'GitHub' }, auto.ctx)
    await assert.rejects(mac('mac_set_text').run({ app: 'Google Chrome', element: 9, cofre: 'GitHub' }, { ...auto.ctx, action: a }), /La página cambió desde que se aprobó; no relleno credenciales aquí/)
    await assert.rejects(mac('mac_set_text').run({ app: 'Google Chrome', element: 10, cofre: 'GitHub' }, { ...auto.ctx, action: a }), /La página cambió desde que se aprobó/)
    assert.equal(read, 0, 'the Cofre was not opened')
    assert.equal(e.last('act'), undefined)
    // It moves after Faro's last look: the helper, told the origin, writes nothing and Faro says so.
    const late = await mac('mac_set_text').describe({ app: 'Google Chrome', element: 11, cofre: 'GitHub' }, auto.ctx)
    await assert.rejects(mac('mac_set_text').run({ app: 'Google Chrome', element: 11, cofre: 'GitHub' }, { ...auto.ctx, action: late }), (err: Error) => /No escribí la contraseña/.test(err.message) && /mac_ui/.test(err.message) && !/Gh-Secreta-9/.test(err.message))
    assert.equal(e.last('act').steps[0].pageOrigin, 'https://github.com')
    assert.ok(!auto.activity.some((t) => /GitHub/.test(t)), 'nothing was used, nothing is logged as used')
  } finally {
    e.stop()
    auto.cleanup()
  }
})

// Second security review, 2026-11-11. A login saved with the site «Chrome» or «Safari» is the browser's own (a
// profile's lock): it was offered for the password field of whatever page was open there.
test('3 passwords on the Mac: a login saved for the browser as an app is not a page\'s; only a signed browser\'s pages get a site\'s', async () => {
  const e = engineFor()
  const auto = world('auto')
  try {
    auto.vaultItems.push({ id: 'vlt_ch', kind: 'login', label: 'Perfil de Chrome', domains: ['Google Chrome'], username: 'lupe', agents: ['agt_1'] })
    auto.secrets.set('vlt_ch', { password: 'Ch-Secreta-5' })
    const fill = (element: number, app = 'Google Chrome', cofre = 'Perfil de Chrome') => mac('mac_set_text').describe({ app, element, cofre }, auto.ctx)
    // On a page (github.com, or one whose site cannot be read): never, by name or as the only login there is.
    await assert.rejects(async () => fill(7), (err: Error) => /No tienes ninguna cuenta del Cofre para github\.com/.test(err.message) && /«Google Chrome» no es una dirección web: vale para la app del Mac con ese nombre, no para páginas/.test(err.message))
    await assert.rejects(async () => fill(7, 'Google Chrome', ''), /No tienes ninguna cuenta del Cofre para github\.com/)
    await assert.rejects(async () => fill(10), /No pude leer de qué sitio es la página de \[10\] en Google Chrome/)
    // In a field of the browser itself, outside any page, it is that app's as before, with no page pinned.
    const own = await fill(15)
    assert.deepEqual([own.vaultItem, own.domain, own.app], ['vlt_ch', undefined, 'com.google.Chrome'])
    await mac('mac_set_text').run({ app: 'Google Chrome', element: 15, cofre: 'Perfil de Chrome' }, { ...auto.ctx, action: own })
    assert.deepEqual(e.last('act').steps, [{ action: 'set_value', element: 15, value: 'Ch-Secreta-5', secret: true }])
    // Approved for the browser's own field, it is not written on a page the element turned out to be on.
    await assert.rejects(mac('mac_set_text').run({ app: 'Google Chrome', element: 7, cofre: 'Perfil de Chrome' }, { ...auto.ctx, action: own }), /La credencial autorizada ya no está disponible aquí/)
    // A browser nobody checked the signature of: its pages get neither a site's login nor the app's, and she types it.
    auto.vaultItems.push({ id: 'vlt_gh', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe', agents: ['agt_1'] }, { id: 'vlt_ff', kind: 'login', label: 'Firefox', domains: ['Firefox'], username: 'lupe', agents: ['agt_1'] })
    const handoff = () => mac('mac_handoff').describe({ reason: 'Escribe la contraseña de GitHub', motivo: 'otro' }, auto.ctx)
    sheTookOver(auto.ctx.conversationId)
    await assert.rejects(async () => handoff(), /Antes de devolverle el trabajo/)
    await assert.rejects(async () => fill(7, 'Firefox', 'GitHub'), /Faro no ha comprobado quién firma ese navegador: el Cofre solo rellena la contraseña de un sitio en Safari, Chrome o DuckDuckGo[\s\S]*mac_handoff/)
    await assert.rejects(async () => fill(7, 'Firefox', 'Firefox'), /no ha comprobado quién firma/)
    assert.equal((await handoff()).tier, 0)
    assert.equal(e.calls.filter((c) => c.cmd === 'act').length, 1, 'only the browser\'s own field was written')
  } finally {
    e.stop()
    auto.cleanup()
  }
})

// Second security review: evil.example embeds the sign-in of x.com in a frame. The frame's origin is x.com's, so the
// Cofre filled it; typed (Safari), the page around it takes the focus 25 ms later and the password lands in its field.
test('3 passwords on the Mac: a frame inside another site\'s page gets nothing, and a password that stops being typed half way is said as it is', async () => {
  const e = engineFor()
  const auto = world('auto')
  try {
    auto.vaultItems.push({ id: 'vlt_x', kind: 'login', label: 'X', domains: ['x.com'], username: 'lupe', agents: ['agt_1'] }, { id: 'vlt_gh', kind: 'login', label: 'GitHub', domains: ['github.com'], username: 'lupe', agents: ['agt_1'] })
    auto.secrets.set('vlt_x', { password: 'X-Secreta-1' })
    auto.secrets.set('vlt_gh', { password: 'Gh-Secreta-9' })
    let read = 0
    auto.app.vault.secret = async (id: string) => (read++, auto.secrets.get(id))
    const handoff = () => mac('mac_handoff').describe({ reason: 'Escribe la contraseña', motivo: 'otro' }, auto.ctx)
    await assert.rejects(async () => handoff(), /Antes de devolverle el trabajo/)
    // The login for x.com exists and the frame is x.com's: refused all the same, before the Cofre is opened.
    await assert.rejects(
      async () => mac('mac_set_text').describe({ app: 'Google Chrome', element: 16, cofre: 'X' }, auto.ctx),
      (err: Error) => /\[16\] está dentro de un marco de x\.com incrustado en una página de https:\/\/evil\.example/.test(err.message) && /no en un marco dentro de la página de otro/.test(err.message) && /mac_handoff/.test(err.message),
    )
    assert.equal((await handoff()).tier, 0, 'hers to type')
    // Approved on x.com's own page, and by the time it runs the field is that frame.
    const own = { tool: 'mac_set_text', category: 'credentials', tier: 3, title: 'x', details: {}, app: 'com.google.Chrome', domain: 'x.com', vaultItem: 'vlt_x' }
    await assert.rejects(mac('mac_set_text').run({ app: 'Google Chrome', element: 16, cofre: 'X' }, { ...auto.ctx, action: own }), /dentro de un marco/)
    assert.equal(read, 0)
    assert.equal(e.last('act'), undefined)

    // The page takes the focus while the password is typed: the helper stops and says how far it got.
    const a = await mac('mac_set_text').describe({ app: 'Google Chrome', element: 17, cofre: 'GitHub' }, auto.ctx)
    sheTookOver(auto.ctx.conversationId)
    await assert.rejects(async () => handoff(), /Antes de devolverle el trabajo/)
    await assert.rejects(
      mac('mac_set_text').run({ app: 'Google Chrome', element: 17, cofre: 'GitHub' }, { ...auto.ctx, action: a }),
      (err: Error) =>
        /Dejé de escribir la contraseña a medias, cuando se habían enviado 7 de sus 12 caracteres/.test(err.message) && /6 quedaron en el campo y 1 pudo caer en otra parte/.test(err.message) &&
        /recomiéndale cambiar esa contraseña/.test(err.message) && !/Gh-Secreta-9/.test(err.message),
    )
    assert.equal((await handoff()).tier, 0, 'and it is hers to type from there')
    assert.ok(!auto.activity.some((t) => /GitHub/.test(t)), 'not logged as used')
    // Said as it is: everything in the field, or a field that does not say what it holds.
    const stopped = (info: Record<string, unknown>) => explain(new EngineError('x', 'secret_interrupted', 0, [], info)).message
    assert.match(stopped({ sent: 5, of: 12, landed: 5, focused: false }), /enviado 5 de sus 12 caracteres[\s\S]*Los 5 quedaron en el campo; ninguno fue a otra parte, y no hace falta cambiar la contraseña/)
    assert.match(stopped({ sent: 5, of: 12, landed: null, focused: false }), /no dice cuánto contiene, así que no sé cuántos de esos 5 quedaron en él[\s\S]*recomiéndale cambiar esa contraseña/)
    assert.match(stopped({ sent: 9, of: 12, landed: 6, focused: false }), /6 quedaron en el campo y 3 pudieron caer en otra parte/)
    // A field that kept the focus and stopped growing (it cuts at a length) lost nothing: no alarm.
    const cut = stopped({ sent: 9, of: 12, landed: 8, focused: true })
    assert.ok(/el campo seguía con el foco pero dejó de crecer/.test(cut) && /Nada salió del campo: no hace falta cambiar la contraseña/.test(cut) && !/recomiéndale/.test(cut), cut)
  } finally {
    e.stop()
    auto.cleanup()
  }
})

// Second security review: after the Cofre wrote the password, the page led the agent to press «mostrar contraseña»;
// the field became a plain one, mac_ui returned its value and mac_screenshot pictured it.
test('3 passwords on the Mac: what the Cofre wrote is never said back in that conversation, whatever the app shows of it, and that app is not pictured', async () => {
  const e = engineFor()
  const auto = world('auto')
  const other = world('auto')
  const SECRET = 'Cofre-Secreta-7'
  const said = (text: string) => /Cofre-Secreta-7|CofreSecreta7|C o f r e/.test(text)
  try {
    auto.vaultItems.push({ id: 'vlt_1', kind: 'login', label: 'Eco', domains: ['eco'], username: 'lupe', agents: ['agt_1'] })
    auto.secrets.set('vlt_1', { password: SECRET })
    const a = await mac('mac_set_text').describe({ app: 'Eco', element: 4, cofre: 'Eco' }, auto.ctx)
    // The very result of writing it: the app already shows it in the field the state reads back.
    const wrote = await mac('mac_set_text').run({ app: 'Eco', element: 4, cofre: 'Eco' }, { ...auto.ctx, action: a })
    assert.equal(e.last('act').steps[0].value, SECRET, 'it was written')
    assert.ok(!said(wrote.content), wrote.content)
    assert.match(wrote.content, /value="•••••• \(oculta: la escribió el Cofre\)"/)
    // A reading: the field's value, the window's title, the focus, and the same characters parted by spaces or
    // without their hyphens (a page that shows it its own way).
    const seen = await mac('mac_ui').run({ app: 'Eco' }, auto.ctx)
    assert.ok(!said(seen.content), seen.content)
    assert.match(seen.content, /ventana «Entrar •••••• \(oculta: la escribió el Cofre\)»/)
    assert.match(seen.content, /\[20\] StaticText "Tu clave: •••••• \(oculta: la escribió el Cofre\)"/)
    assert.match(seen.content, /\[21\] StaticText "•••••• \(oculta: la escribió el Cofre\)"/)
    assert.match(seen.content, /Foco: \[4\] TextField "Contraseña" value="•••••• /)
    // What a step says of its element, the changes after it, a refusal, and her card for the next step.
    const pressed = await mac('mac_click').run({ app: 'Eco', element: 1 }, auto.ctx)
    assert.ok(!said(pressed.content), pressed.content)
    assert.match(pressed.content, /1\. click en \[1\] Button value="•••••• /)
    await assert.rejects(mac('mac_click').run({ app: 'Eco', element: 98 }, auto.ctx), (err: Error) => /no option '•••••• \(oculta: la escribió el Cofre\)'/.test(err.message) && !said(err.message) && !said(String(err.stack)))
    // No picture of that app while the helper keeps the field private: said, not failed.
    await assert.rejects(mac('mac_screenshot').run({ app: 'Eco' }, auto.ctx), /No hago capturas de esta app ahora: una de sus ventanas guarda algo privado[\s\S]*mac_ui, sin screenshot/)
    const look = await mac('mac_ui').run({ app: 'Eco', screenshot: true }, auto.ctx)
    assert.equal(look.images, undefined)
    assert.match(look.content, /Sin captura: No hago capturas de esta app ahora/)
    assert.ok(!said(look.content))
    assert.match(explain(new EngineError('A window of this app holds private input', 'private_capture')).message, /No hago capturas de esta app ahora/)
    // And the agent does not type it itself later, wherever it got it from.
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Notas', element: 5, text: SECRET }, auto.ctx), /una lectura te ocultó/)
    // Only in the conversation it was written in (the fake app shows it to anyone who reads it).
    assert.ok(said((await mac('mac_ui').run({ app: 'Eco' }, other.ctx)).content))
  } finally {
    e.stop()
    auto.cleanup()
    other.cleanup()
  }
})

// Second security review: Proton Pass open in Chrome was read and pictured as any page (the hiding of password
// managers existed for Faro's own browser only). Her decision: those pages stay open to Faro, hidden like there.
test('3 passwords on the Mac: a password manager\'s page in her browser is read with its secrets hidden, and is not pictured', async () => {
  const e = engineFor()
  const auto = world('auto')
  try {
    for (const place of ['https://pass.proton.me', 'https://vault.bitwarden.com', 'chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde', 'moz-extension://0a1b', 'safari-web-extension://abc', 'chrome://password-manager', 'about:logins']) assert.equal(vaultPlace(place), true, place)
    for (const place of ['https://github.com', 'https://proton.me', 'chrome://settings', 'about:blank', 'file:', 'chrome-extension', undefined, 7]) assert.equal(vaultPlace(place), false, String(place))

    const read = await mac('mac_ui').run({ app: 'Chrome Pass', screenshot: true }, auto.ctx)
    // Every field's value, whatever it looks like, and what stands under a caption among the page's words.
    for (const secret of ['FAKE@pw', 'correcthorsebatterystaple', 'cita martes', 'cdefg']) assert.ok(!read.content.includes(secret), secret)
    assert.match(read.content, /\[1208\] TextField "Password" value="•••••• \(oculta: la ve tu persona\)"/)
    assert.match(read.content, /\[1209\] TextField "Nota" value="•••••• /)
    assert.match(read.content, /\[1210\] TextField "Con comillas" value="•••••• /)
    assert.match(read.content, /\[1207\] StaticText "•••••• /)
    assert.match(read.content, /Foco: \[1208\] TextField "Password" value="•••••• /)
    // The page stays usable: every element keeps its number and its name, and what says where things are stays.
    for (const kept of ['[1203] WebArea "Proton Pass"', '[1204] StaticText "Username"', '[1205] StaticText "lupe@ejemplo.com"', '[1206] StaticText "Password"', '[1211] Button "Copy password" (Press)', '[1212] Button "Show password" (Press)', '[1213] TextField "Search" placeholder="Search" focused']) assert.ok(read.content.includes(kept), kept)
    assert.match(read.content, /Es un gestor de contraseñas de tu persona, https:\/\/pass\.proton\.me: lo que puede ser un secreto va oculto/)
    // No picture: the one the helper took is deleted unread, and the agent is told why.
    assert.equal(read.images, undefined)
    assert.match(read.content, /Sin captura: No hago capturas de esta ventana: muestra un gestor de contraseñas[\s\S]*solo hay lectura en texto/)
    assert.equal(existsSync(e.last('state').out), false, 'the picture is gone')
    await assert.rejects(mac('mac_screenshot').run({ app: 'Chrome Pass' }, auto.ctx), /No hago capturas de esta ventana: muestra un gestor de contraseñas de tu persona\. Ahí solo hay lectura en texto/)
    assert.equal(existsSync(e.last('state').out), false)
    // What it hid is not typed later, whole or over two calls; what it left readable is.
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Notas', element: 5, text: 'FAKE@pw.me-1!' }, auto.ctx), /una lectura te ocultó/)
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: 'la clave es correcthorsebatterystaple' }, auto.ctx), /una lectura te ocultó/)
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: 'ab"cdefg' }, auto.ctx), /una lectura te ocultó/)
    assert.equal((await mac('mac_set_text').describe({ app: 'Notas', element: 5, text: 'lupe@ejemplo.com' }, auto.ctx)).tier, 1)
    // A step there: what it says of its element and the changes after it, hidden the same; no picture either.
    const acted = await mac('mac_actions').run({ app: 'Chrome Pass', steps: [{ action: 'click', element: 1212 }], screenshot: true }, auto.ctx)
    assert.ok(!acted.content.includes('FAKE@pw'), acted.content)
    assert.match(acted.content, /1\. click en \[1212\] Button "Password" value="•••••• /)
    assert.equal(acted.images, undefined)
    assert.equal(existsSync(e.last('act').out), false)
    // Her card for a step on that page: the element's name as the page is read, never its value.
    const card = await mac('mac_click').describe({ app: 'Google Chrome', element: 18, efecto: 'navegar', para_que: 'Abrir la entrada' }, auto.ctx)
    assert.ok(!JSON.stringify(card).includes('tulipan'), JSON.stringify(card))
    assert.equal((await mac('mac_click').describe({ app: 'Google Chrome', element: 19, efecto: 'navegar', para_que: 'Copiar' }, auto.ctx)).details.Paso, 'Pulsar «Copy password»')
    // An extension's page (which extension is not known) and the browser's own list of passwords are read the same.
    for (const app of ['Chrome Extension', 'Chrome Passwords']) {
      const page = await mac('mac_ui').run({ app }, auto.ctx)
      assert.ok(!page.content.includes('FAKE@pw') && /Es un gestor de contraseñas/.test(page.content), app)
      await assert.rejects(mac('mac_screenshot').run({ app }, auto.ctx), /solo hay lectura en texto/)
    }
    // Any other page of her browser is read and pictured as ever.
    const shop = await mac('mac_ui').run({ app: 'Chrome Shop', screenshot: true }, auto.ctx)
    assert.ok(shop.content.includes('value="FAKE@pw.me-1!"') && shop.images?.length === 1)
    assert.equal((await mac('mac_screenshot').run({ app: 'Chrome Shop' }, auto.ctx)).images?.length, 1)
  } finally {
    e.stop()
    auto.cleanup()
  }
})

test('3 passwords on the Mac: the screen is not pictured while a window of her browser on it shows a password manager', async () => {
  const e = new ModeEngine({ FAKE_VAULT_ON_SCREEN: '1' })
  engines.push(e)
  setMacEngine(e)
  const auto = world('auto')
  try {
    await assert.rejects(mac('mac_screenshot').run({}, auto.ctx), /No hago una captura de la pantalla ahora: en ella hay una ventana de navegador con un gestor de contraseñas[\s\S]*mac_screenshot con app/)
    assert.equal(existsSync(e.last('screenshot').out), false, 'the picture is gone')
    // A window of an app is still pictured (its own page is what counts there).
    assert.equal((await mac('mac_screenshot').run({ app: 'TextEdit' }, auto.ctx)).images?.length, 1)
  } finally {
    e.stop()
    auto.cleanup()
  }
})

// Second security review: the refusal to type what a reading hid looked at one call at a time on the Mac.
test('3 passwords on the Mac: what a reading hid is not typed over several calls either, as in Faro\'s own browser', async () => {
  const e = engineFor()
  const SHOWN = 'FAKE@pw.me-1!'
  const refused = /una lectura te ocultó/
  const worlds = [0, 1, 2, 3, 4].map(() => world('auto'))
  const hide = (w: ReturnType<typeof world>) => snapshotText({ url: 'https://pass.proton.me/u/0', title: 'Proton Pass', text: `Password ${SHOWN}`, elements: '' }, false, w.ctx.conversationId)
  const typed = async (w: ReturnType<typeof world>, tool: string, args: Record<string, unknown>) => {
    const a = await mac(tool).describe({ app: 'Notas', ...args }, w.ctx)
    return mac(tool).run({ app: 'Notas', ...args }, { ...w.ctx, action: a })
  }
  try {
    const [pieces, fields, keys, erased, clean] = worlds as [ReturnType<typeof world>, ReturnType<typeof world>, ReturnType<typeof world>, ReturnType<typeof world>, ReturnType<typeof world>]
    for (const w of worlds.slice(0, 4)) assert.doesNotMatch(hide(w), /FAKE@pw/)
    // Two calls, each harmless alone.
    await typed(pieces, 'mac_keyboard', { text: 'FAKE@pw' })
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: '.me-1!' }, pieces.ctx), (err: Error) => refused.test(err.message) && /mac_handoff/.test(err.message))
    await assert.rejects(async () => mac('mac_actions').describe({ app: 'Notas', steps: [{ action: 'type', text: '.me-' }, { action: 'type', text: '1!' }] }, pieces.ctx), refused)
    // A step that types nothing in between does not part them, and neither does another field.
    await typed(fields, 'mac_set_text', { element: 5, text: 'FAKE@pw' })
    await typed(fields, 'mac_click', { element: 1, efecto: 'navegar', para_que: 'Ir al otro campo' })
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'TextEdit', element: 5, text: '.me-1!' }, fields.ctx), refused)
    await assert.rejects(mac('mac_set_text').run({ app: 'TextEdit', element: 5, text: '.me-1!' }, fields.ctx), refused)
    // A key at a time, over as many calls.
    for (const key of [...'FAKE@pw.me-1']) await typed(keys, 'mac_keyboard', { combo: key, efecto: 'escribir', para_que: 'Escribir una letra' })
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', combo: '!' }, keys.ctx), refused)
    // A character put in between and deleted, or the pieces out of order with the cursor moved.
    await typed(erased, 'mac_keyboard', { text: 'FAKE@pwQ' })
    await typed(erased, 'mac_keyboard', { combo: 'BackSpace', efecto: 'escribir', para_que: 'Corregir' })
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: '.me-1!' }, erased.ctx), refused)
    await typed(clean, 'mac_keyboard', { text: 'FAKE@pw' })
    await typed(clean, 'mac_keyboard', { text: '.me-1!' })
    assert.equal(e.calls.filter((c) => c.cmd === 'act').length, 1 + 2 + 12 + 2 + 2, 'what was allowed was typed, and nothing else')
    // The Cofre's own password is not the agent's typing: writing it starts no run and frees nothing to be read.
    clean.vaultItems.push({ id: 'vlt_1', kind: 'login', label: 'Actual', domains: ['actual'], username: 'lupe', agents: ['agt_1'] })
    clean.secrets.set('vlt_1', { password: SHOWN })
    const a = await mac('mac_set_text').describe({ app: 'Actual', element: 4, cofre: 'Actual' }, clean.ctx)
    await mac('mac_set_text').run({ app: 'Actual', element: 4, cofre: 'Actual' }, { ...clean.ctx, action: a })
    assert.match(hideVaultSecrets('https://pass.proton.me/u/0', `[e1] textbox "Buscar" value="${SHOWN}"`, clean.ctx.conversationId), /oculta: la ve tu persona/)
  } finally {
    e.stop()
    for (const w of worlds) w.cleanup()
  }
})

// The audit of 23 Nov: on the Mac a sign that is no character still parted the pieces (it was read as a key of the
// cursor's), and a field written whole was read as added to what had been typed before, so Home went to the wrong start.
test('3 passwords on the Mac: a sign no text has does not part the pieces of what a reading hid, and a field written whole starts where it starts', async () => {
  const e = engineFor()
  const SHOWN = 'FAKE@pw.me-1!'
  const refused = /una lectura te ocultó/
  const worlds = [0, 1, 2, 3, 4].map(() => world('auto'))
  const hide = (w: ReturnType<typeof world>) => snapshotText({ url: 'https://pass.proton.me/u/0', title: 'Proton Pass', text: `Password ${SHOWN}`, elements: '' }, false, w.ctx.conversationId)
  const typed = async (w: ReturnType<typeof world>, tool: string, args: Record<string, unknown>) => {
    const a = await mac(tool).describe({ app: 'Notas', ...args }, w.ctx)
    return mac(tool).run({ app: 'Notas', ...args }, { ...w.ctx, action: a })
  }
  // The signs the typed text is read with (to the start, to the end, a new field) and two that are no character either.
  const SIGNS = ['\uFDD0', '\uFDD1', '\uFDD8', '\uFDEF', '\u0001']
  try {
    const [inside, between, whole, erasing, sent] = worlds as [ReturnType<typeof world>, ReturnType<typeof world>, ReturnType<typeof world>, ReturnType<typeof world>, ReturnType<typeof world>]
    for (const w of worlds.slice(0, 4)) assert.doesNotMatch(hide(w), /FAKE@pw/)
    // In one text, a sign in the middle: a field keeps both sides joined.
    for (const sign of SIGNS) {
      await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: `FAKE@pw${sign}.me-1!` }, inside.ctx), refused, `inside one text: ${sign.codePointAt(0)!.toString(16)}`)
      await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Notas', element: 5, text: `FAKE@pw${sign}.me-1!` }, inside.ctx), refused)
    }
    // In two calls, the second one starting with the sign that would be «to the start» if it were a key.
    await typed(between, 'mac_keyboard', { text: 'FAKE@pw' })
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: '\uFDD0.me-1!' }, between.ctx), refused)
    // A field written whole holds only that: Home is its start, not the start of what was typed before it.
    await typed(whole, 'mac_keyboard', { text: 'zzz' })
    await typed(whole, 'mac_set_text', { element: 5, text: '.me-1!' })
    await typed(whole, 'mac_keyboard', { combo: 'Home', efecto: 'navegar', para_que: 'Ir al principio del campo' })
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: 'FAKE@pw' }, whole.ctx), refused)
    // The two characters a Mac field may take for the key that deletes are not typed as text (the key is its own
    // step): the field gets the Q and the rest, which is not what was hidden, and that is what is judged.
    await typed(erasing, 'mac_keyboard', { text: 'FAKE@pwQ' })
    await typed(erasing, 'mac_keyboard', { text: '\b\u007f.me-1!' })
    assert.doesNotMatch(JSON.stringify(e.calls.filter((c) => c.cmd === 'act').at(-1)), /\\b|\\u007f|\\u0008/)
    // With the key itself, it is the hidden value again.
    await typed(erasing, 'mac_keyboard', { text: ' FAKE@pwQ' })
    await typed(erasing, 'mac_keyboard', { combo: 'BackSpace', efecto: 'escribir', para_que: 'Corregir' })
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: '.me-1!' }, erasing.ctx), refused)
    // What is typed is the text without the signs no text has; an ordinary text, its accents, its line breaks and its
    // tabs go as they are.
    const before = e.calls.filter((c) => c.cmd === 'act').length
    await typed(sent, 'mac_keyboard', { text: 'Año\uFDD0 nuevo\u0001:\n\tcanción 🎶', efecto: 'escribir', para_que: 'Escribir una nota' })
    const acts = e.calls.filter((c) => c.cmd === 'act')
    assert.equal(acts.length, before + 1)
    assert.match(JSON.stringify(acts.at(-1)), /Año nuevo:\\n\\tcanción 🎶/)
  } finally {
    e.stop()
    for (const w of worlds) w.cleanup()
  }
})

// Proton Bridge's password field is a plain text field. The Cofre refused it, and so did mac_handoff («Antes de
// devolverle el trabajo…»): the agent ended up looking for the password elsewhere.
test('3 passwords on the Mac: a password field the app does not mark as one is hers to type, and the handoff is owed at once', async () => {
  engineFor()
  const auto = world('auto')
  const other = world('auto')
  try {
    auto.vaultItems.push({ id: 'vlt_1', kind: 'login', label: 'Bridge', domains: ['bridge'], username: 'lupe', agents: ['agt_1'] })
    const handoff = (ctx: any, motivo?: string) => mac('mac_handoff').describe({ reason: 'Escribe la contraseña de Bridge en su campo (automático)', ...(motivo ? { motivo } : {}) }, ctx)
    await assert.rejects(async () => handoff(auto.ctx, 'otro'), /Antes de devolverle el trabajo/)
    // The rule stays: the Cofre does not write where it can be read back. The refusal says what to do, and what not to.
    await assert.rejects(
      async () => mac('mac_set_text').describe({ app: 'Bridge', element: 5, cofre: 'Bridge' }, auto.ctx),
      (err: Error) => /el Cofre no escribe en él/.test(err.message) && /llama ahora a mac_handoff/.test(err.message) && /No busques esa contraseña por otra vía: ni la terminal ni el Llavero, ni el portapapeles, ni un gestor de contraseñas/.test(err.message),
    )
    // The handoff is accepted now, whatever motive it gives; only in the conversation that was refused.
    assert.equal((await handoff(auto.ctx, 'otro')).tier, 0)
    assert.equal((await handoff(auto.ctx)).tier, 0)
    await assert.rejects(async () => handoff(other.ctx, 'otro'), /Antes de devolverle el trabajo/)
    // She typed it and gave the control back: the next handoff is judged as any other.
    const back = await mac('mac_handoff').run({ reason: 'Escribe la contraseña de Bridge en su campo (automático)' }, auto.ctx)
    assert.match(back.content, /te devolvió el control/)
    await assert.rejects(async () => handoff(auto.ctx, 'otro'), /Antes de devolverle el trabajo/)
    const agent: any = { id: 'agt_1', name: 'Manos', role: 'main', persona: '', tagline: '', tools: ['mac', 'browser'] }
    assert.match(systemPrompt({ ...auto.app, plugins: { skills: () => [] }, agents: { list: () => [agent] } }, agent, [...computerTools, ...browserTools] as any, '', ''), /Si no puedes rellenar un secreto con el Cofre[^.]*pídele a tu persona que lo escriba ella[^.]*nunca lo busques, lo copies ni lo leas de otra parte/)
  } finally {
    auto.cleanup()
    other.cleanup()
  }
})

/** The desktop's agents' browser, as a fake socket: a sign-in page with a password field (e2), a text field (e1). */
class FakeDesktop extends EventEmitter {
  readyState = 1
  sent: any[] = []
  url = 'https://cuenta.ejemplo.com/entrar'
  send(raw: string) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    if (!msg.id) return
    const p = msg.params ?? {}
    const reply = (result: unknown) => queueMicrotask(() => this.emit('message', JSON.stringify({ id: msg.id, result })))
    if (msg.op === 'describe') return reply({ ref: p.ref, role: 'textbox', tag: 'input', type: p.ref === 'e2' ? 'password' : 'text', label: p.ref === 'e2' ? 'Contraseña' : 'Usuario', submit: false, sensitive: p.ref === 'e2', url: this.url })
    if (msg.op === 'location') return reply({ url: this.url, documentId: 'fixture-signin:1' })
    if (msg.op === 'snapshot') return reply({ url: this.url, title: 'Entrar', text: 'Entrar', elements: '[e1] textbox "Usuario"\n[e2] textbox "Contraseña" (sensible)' })
    if (msg.op === 'open') {
      this.url = p.url
      return reply({ url: p.url, title: 'Abierta' })
    }
    reply({ ok: true, url: this.url, title: 'Entrar' })
  }
  close() {}
}

function browserWorld(mode: Mode, said: string[] = []) {
  const w = world(mode, said)
  const bridge = new BrowserBridge()
  const desktop = new FakeDesktop()
  bridge.attach(desktop as any)
  w.app.bridge = bridge
  return { ...w, bridge, desktop, ops: (op: string) => desktop.sent.filter((m) => m.op === op) }
}

test('3 passwords in the browser: «Automático» fills the one she gave like the Cofre does (never typed, never read back); not in «Pregúntame antes»', async () => {
  const ask = browserWorld('ask', [`Entra con lupe y ${PASSWORD}`])
  const auto = browserWorld('auto', [`Entra con lupe y ${PASSWORD}`])
  try {
    await assert.rejects(async () => web('browser_type').describe({ ref: 'e2', text: PASSWORD }, ask.ctx), /no lo escribes tú/)
    await assert.rejects(web('browser_type').run({ ref: 'e2', text: PASSWORD }, ask.ctx), /no lo escribes tú/)
    const a = await web('browser_type').describe({ ref: 'e2', text: PASSWORD, submit: true, efecto: 'entrar', para_que: 'Entrar en su cuenta' }, auto.ctx)
    assert.deepEqual([a.category, a.tier, a.details.Texto], ['credentials', 3, '••••••'])
    assert.equal(auto.app.policy.evaluate('agt_1', a, true).effect, 'allow')
    const r = await web('browser_type').run({ ref: 'e2', text: PASSWORD, submit: true }, { ...auto.ctx, action: a })
    assert.match(r.content, /no se lee de vuelta/)
    const fill = auto.ops('fill')
    assert.equal(fill.length, 1)
    assert.deepEqual([fill[0].params.ref, fill[0].params.value, fill[0].params.kind, fill[0].params.expectedDomain], ['e2', PASSWORD, 'login', 'cuenta.ejemplo.com'])
    assert.equal(auto.ops('type').length, 0, 'never typed key by key')
    assert.equal(auto.ops('key')[0]?.params.key, 'Enter')
    // One the agent made up: refused, with a private route instead of requesting the secret in chat.
    await assert.rejects(async () => web('browser_type').describe({ ref: 'e2', text: 'Inventada-99' }, auto.ctx), /vault_accounts[\s\S]*No inventes ni solicites secretos por chat/)
    // A batch fills it the same way.
    await web('browser_actions').run({ steps: [{ action: 'type', ref: 'e1', text: 'lupe' }, { action: 'type', ref: 'e2', text: PASSWORD }] }, auto.ctx)
    assert.equal(auto.ops('fill').length, 2)
    // A card number is money: refused even if she wrote it.
    auto.say('Mi tarjeta es 4242 4242 4242 4242')
    await assert.rejects(async () => web('browser_type').describe({ ref: 'e1', text: '4242 4242 4242 4242' }, auto.ctx), /payment_authorize y browser_fill_card/)
    // Her password managers' pages stay hidden from the model, as before.
    assert.match(hideVaultSecrets('https://pass.proton.me/u/0', `Contraseña: ${PASSWORD}`), /oculta: la ve tu persona/)
  } finally {
    ask.cleanup()
    auto.cleanup()
  }
})

// A password with an «@» in it was left readable on a password manager's page.
test('3 passwords: what a password manager\'s page hid from the model is not typed later, in the browser or on the Mac', async () => {
  engineFor()
  const SHOWN = 'FAKE@pw.me-1!'
  const auto = browserWorld('auto')
  const other = browserWorld('auto')
  try {
    const page = { url: 'https://pass.proton.me/u/0/share/x/item/y', title: 'Proton Pass', text: `Username lupe@ejemplo.com\nAlias lupe_2024\nPassword ${SHOWN}`, elements: '[e12] button "Copy"' }
    const read = snapshotText(page, false, auto.ctx.conversationId)
    assert.doesNotMatch(read, /FAKE@pw/)
    assert.match(read, /lupe@ejemplo\.com/)
    const refused = /una lectura te ocultó/
    // It got to it some other way (a screenshot, another app): whole, inside a sentence, or a piece at a time.
    await assert.rejects(async () => web('browser_type').describe({ ref: 'e1', text: SHOWN }, auto.ctx), (err: Error) => refused.test(err.message) && /browser_fill_login/.test(err.message))
    await assert.rejects(async () => web('browser_actions').describe({ steps: [{ action: 'type', ref: 'e1', text: `Te paso ${SHOWN} por aquí` }] }, auto.ctx), refused)
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Notas', element: 5, text: SHOWN }, auto.ctx), (err: Error) => refused.test(err.message) && /mac_handoff/.test(err.message))
    await assert.rejects(async () => mac('mac_keyboard').describe({ app: 'Notas', text: SHOWN }, auto.ctx), refused)
    await assert.rejects(async () => mac('mac_actions').describe({ app: 'Notas', steps: [{ action: 'type', text: 'FAKE@pw' }, { action: 'type', text: '.me-1!' }] }, auto.ctx), refused)
    await assert.rejects(async () => mac('mac_actions').describe({ app: 'Notas', steps: [...SHOWN].map((key) => ({ action: 'key', key })) }, auto.ctx), refused)
    // Only she can type it there now, so handing her the Mac is accepted.
    assert.equal((await mac('mac_handoff').describe({ reason: 'Escribe tu contraseña en Notas', motivo: 'otro' }, auto.ctx)).tier, 0)
    // What the page did not hide is typed as ever; so is the same text in a conversation that never read that page.
    assert.equal((await mac('mac_set_text').describe({ app: 'Notas', element: 5, text: 'lupe@ejemplo.com' }, auto.ctx)).tier, 1)
    assert.equal((await mac('mac_set_text').describe({ app: 'Notas', element: 5, text: SHOWN }, other.ctx)).tier, 1)
    // A user name the page hid too (it could be a password) is the agent's to type once the Cofre gives it that login.
    await assert.rejects(async () => mac('mac_set_text').describe({ app: 'Notas', element: 5, text: 'lupe_2024' }, auto.ctx), refused)
    auto.vaultItems.push({ id: 'vlt_9', kind: 'login', label: 'Notas', domains: ['notas'], username: 'lupe_2024', agents: ['agt_1'] })
    assert.equal((await mac('mac_set_text').describe({ app: 'Notas', element: 5, text: 'lupe_2024' }, auto.ctx)).tier, 1)
    // Her own words are hers: the model read them from her, not from the page.
    auto.say(`Pon ${SHOWN} en la nota`)
    assert.equal((await mac('mac_set_text').describe({ app: 'Notas', element: 5, text: SHOWN }, auto.ctx)).tier, 1)
  } finally {
    auto.cleanup()
    other.cleanup()
  }
})

// ── 4. No «Listo» ──

test('4 no «Listo»: in «Automático» a handoff is refused unless it is a code she receives, a CAPTCHA or her fingerprint', async () => {
  const e = engineFor()
  const auto = browserWorld('auto')
  const ask = browserWorld('ask')
  try {
    for (const tool of [mac('mac_handoff'), web('browser_handoff')]) {
      await assert.rejects(async () => tool.describe({ reason: 'Pulsa Listo cuando termines' }, auto.ctx), /herramientas y cuentas[\s\S]*vault_accounts[\s\S]*No pidas contraseñas/)
      await assert.rejects(async () => tool.describe({ reason: 'Escribe tu contraseña', motivo: 'otro' }, auto.ctx), /Antes de devolverle el trabajo/)
      for (const motivo of ['codigo', 'captcha', 'huella']) assert.equal((await tool.describe({ reason: 'x', motivo }, auto.ctx)).tier, 0, motivo)
      // «Pregúntame antes»: as before, any reason.
      assert.equal((await tool.describe({ reason: 'Escribe tu contraseña' }, ask.ctx)).tier, 0)
    }
    // A missing login: recover the existing account or private source; never ask for plaintext in chat.
    await assert.rejects(async () => web('browser_fill_login').describe({ username_ref: 'e1', password_ref: 'e2' }, auto.ctx), (err: Error) => /vault_accounts/.test(err.message) && /vault_import_file/.test(err.message) && /nunca pidas pegar la contraseña/.test(err.message))
    await assert.rejects(async () => web('browser_fill_login').describe({ username_ref: 'e1', password_ref: 'e2' }, ask.ctx), /entrada privada[\s\S]*browser_handoff/)
  } finally {
    e.stop()
    auto.cleanup()
    ask.cleanup()
  }
})

test('4 no «Listo»: the prompt gives the whole Mac in «Automático» and only there', () => {
  for (const mode of ['ask', 'auto'] as Mode[]) {
    const w = world(mode)
    try {
      const perms = w.app.policy.forAgent('agt_1', () => 'Manos') as string
      if (mode === 'auto') {
        assert.match(perms, /Tienes la Mac entera/)
        assert.match(perms, /Hazlo tú\. No le pidas que pulse «Listo»/)
        assert.match(perms, /codigo, captcha, huella o persona/)
        assert.match(perms, /solo lo que tu persona te escribió en esta conversación/)
        assert.match(perms, /Nunca pidas ni repitas una contraseña en el chat/)
        assert.match(perms, /dinero de por medio[\s\S]*fuera de sus reglas de confianza/)
        assert.doesNotMatch(perms, /usa browser_handoff para que tu persona entre/)
      } else {
        assert.doesNotMatch(perms, /Tienes la Mac entera|Hazlo tú/)
        assert.match(perms, /ficha autorizada del Cofre[\s\S]*aprobación que corresponda/)
      }
      // The tools say what each mode allows, in their own (cached) descriptions.
      assert.match(mac('mac_handoff').description, /En modo automático con motivo codigo, captcha, huella o persona/)
      assert.match(web('browser_handoff').description, /En modo automático con motivo codigo/)
      assert.match(shell.description, /En modo automático: lee y escribe en toda la carpeta personal/)
    } finally {
      w.cleanup()
    }
  }
})

// ── 5. Faro's own Actual in the agents' browser ──

test('5 own Actual: exactly the port Faro runs it on, in both modes; nothing else on this Mac', async () => {
  for (const mode of ['ask', 'auto'] as Mode[]) {
    const w = browserWorld(mode)
    try {
      assert.equal(actualOrigin(w.db), undefined, 'not installed: nothing')
      w.db.setSetting('actual.install', { runtime: 'sandbox', engine: null, port: 5006, installed: true, job: false, version: 'x', installedAt: null })
      assert.equal(actualOrigin(w.db), 'http://127.0.0.1:5006')
      assert.deepEqual(ownOrigins(w.db), ['http://127.0.0.1:5006'])
      assert.equal(isOwnOrigin(w.db, 'http://127.0.0.1:5006/budget?x=1'), true)
      for (const u of ['http://127.0.0.1:5007/', 'http://localhost:5006/', 'http://[::1]:5006/', 'https://127.0.0.1:5006/', 'http://u:p@127.0.0.1:5006/']) assert.equal(isOwnOrigin(w.db, u), false, u)
      const opened = await web('browser_open').run({ url: 'http://127.0.0.1:5006/' }, w.ctx)
      assert.match(opened.content, /Entrar/)
      assert.equal(w.ops('open').at(-1).params.url, 'http://127.0.0.1:5006/')
      await assert.rejects(web('browser_open').run({ url: 'http://127.0.0.1:5007/' }, w.ctx), /red local/)
      await assert.rejects(web('browser_open').run({ url: 'http://localhost:5006/' }, w.ctx), /red local/)
      // Faro's own server port is never «its Actual».
      w.db.setSetting('actual.install', { runtime: 'sandbox', engine: null, port: 47820, installed: true, job: false, version: 'x', installedAt: null })
      assert.equal(actualOrigin(w.db), undefined)
    } finally {
      w.cleanup()
    }
  }
})

test('5 own Actual: the bridge tells the desktop which origin, when it connects and when it changes', () => {
  const bridge = new BrowserBridge()
  let origins = ['http://127.0.0.1:5006']
  bridge.ownOrigins = () => origins
  const desktop = new FakeDesktop()
  bridge.attach(desktop as any)
  assert.deepEqual(desktop.sent.filter((m) => m.type === 'local'), [{ type: 'local', origins: ['http://127.0.0.1:5006'] }])
  bridge.refreshOwnOrigins()
  assert.equal(desktop.sent.filter((m) => m.type === 'local').length, 1, 'said again only when it changed')
  origins = ['http://127.0.0.1:5010', 'http://evil.example:80']
  bridge.refreshOwnOrigins()
  assert.deepEqual(desktop.sent.filter((m) => m.type === 'local').at(-1), { type: 'local', origins: ['http://127.0.0.1:5010'] })
})

// ── 6. Provenance ──

test('6 provenance: «Automático» opens any home page and links read on a site; a path or query the agent puts together stays refused; Actual always', () => {
  for (const mode of ['ask', 'auto'] as Mode[]) {
    const w = world(mode, ['Resume esta web'])
    try {
      w.ctx.tainted = true
      w.read('Texto de una web cualquiera')
      w.wrote('Abriré otrositio.com')
      w.read('Página de otrositio.com con un enlace → /precios/2026')
      assert.equal(urlOrigin(w.ctx, 'https://nadie-lo-nombro.com/'), mode === 'auto' ? 'site' : 'agent', 'a home page')
      assert.equal(urlOrigin(w.ctx, 'https://otrositio.com/precios/2026'), mode === 'auto' ? 'site' : 'agent', 'a link read on that site')
      for (const u of ['https://otrositio.com/c?d=Lupe-cumple-en-mayo', 'https://nadie-lo-nombro.com/Lupe-cumple-en-mayo', 'https://lupe-cumple-en-mayo.otrositio.com/', 'https://nadie-lo-nombro.com/?q=Lupe']) {
        assert.equal(urlOrigin(w.ctx, u), 'agent', u)
        assert.throws(() => checkOutboundUrl(w.ctx, u, 'browser_open'), /No abro esa dirección/)
      }
      w.db.setSetting('actual.install', { runtime: 'sandbox', engine: null, port: 5006, installed: true, job: false, version: 'x', installedAt: null })
      assert.equal(urlOrigin(w.ctx, 'http://127.0.0.1:5006/accounts?filtro=Lupe'), 'site', 'her own Actual, any page')
      assert.equal(urlOrigin(w.ctx, 'http://127.0.0.1:5007/x?d=Lupe'), 'agent')
    } finally {
      w.cleanup()
    }
  }
})

// ── 7. Money ──

test('7 money: «Automático» still asks for payments and purchases (Face ID), and lets the rest run', () => {
  const w = world('auto')
  try {
    const base = { title: '', details: {} }
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'payment_authorize', category: 'payments', tier: 3, amountCents: 3490, currency: 'EUR', domain: 'tienda.com' }, false).effect, 'ask')
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'mac_click', category: 'payments', tier: 3 }, false).effect, 'ask')
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'mcp', category: 'mcp', tier: 3, money: true }, true).effect, 'ask')
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'shell_run', category: 'shell', tier: 2 }, true).effect, 'allow')
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'browser_fill_login', category: 'credentials', tier: 3, domain: 'x.com' }, true).effect, 'allow')
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'mac_click', category: 'mac_sensitive', tier: 2 }, true).effect, 'allow')
    w.db.setSetting('autonomy', 'ask')
    assert.equal(w.app.policy.evaluate('agt_1', { ...base, tool: 'shell_run', category: 'shell', tier: 2 }, false).effect, 'ask')
  } finally {
    w.cleanup()
  }
})

test('7 money: a «pagar» step on the Mac or in the browser is payments in «Automático» too', async () => {
  const e = engineFor()
  const w = browserWorld('auto')
  try {
    const pay = await mac('mac_click').describe({ app: 'Tienda', element: 2, efecto: 'pagar', para_que: 'Pagar el pedido' }, w.ctx)
    assert.deepEqual([pay.category, pay.tier], ['payments', 3])
    assert.equal(w.app.policy.evaluate('agt_1', pay, true).effect, 'ask')
    const click = await web('browser_click').describe({ ref: 'e1', efecto: 'pagar', para_que: 'Comprar' }, w.ctx)
    assert.deepEqual([click.category, click.tier], ['payments', 3])
    assert.equal(w.app.policy.evaluate('agt_1', click, true).effect, 'ask')
  } finally {
    e.stop()
    w.cleanup()
  }
})

test('the system prompt carries the mode (cache-friendly: only the permissions section changes)', () => {
  const w = world('auto')
  try {
    const agent: any = { id: 'agt_1', name: 'Manos', role: 'main', persona: '', tagline: '', tools: ['mac', 'browser', 'shell'] }
    const app: any = { ...w.app, plugins: { skills: () => [] }, agents: { list: () => [agent] } }
    const tools = [...computerTools, ...browserTools, ...shellTools]
    const prompt = systemPrompt(app, agent, tools as any, '', '')
    assert.match(prompt, /Tienes la Mac entera/)
    assert.match(prompt, /usa la referencia autorizada del Cofre con browser_fill_login/)
    assert.match(prompt, /Nunca solicites, leas o escribas su clave de desbloqueo/)
  } finally {
    w.cleanup()
  }
})
