import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fueraDeTemp } from './fuera-de-temp.ts'
import { join } from 'node:path'
import { sandboxAvailable, sandboxed, sandboxProfile, type SandboxPolicy } from '../src/tools/seatbelt.ts'
import { ownBox } from '../src/services/mcp.ts'

/*
 * The terminal's box keeps what it closes where its rules name it: it cannot rename, delete or chmod the folders that
 * hold it (~/Library, Application Support, Faro's data folder), while it works inside them as before; Faro's runtimes
 * are read and run, never changed; and an agent's work folder that leads into something closed is refused, because
 * the box reopens that folder. Profiles, and real runs under sandbox-exec in a home folder made for the test.
 */

const live = sandboxAvailable() ? {} : { skip: 'sandbox-exec no está disponible aquí' }

/** A home folder as on her Mac: Faro's data (and the desktop app's), the Keychain, keys, the agents' work folders. */
function layout(base = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(base, 'faro-caja-')))
  const home = join(root, 'home')
  const library = join(home, 'Library')
  const support = join(library, 'Application Support')
  const dataDir = join(support, 'Faro')
  const desktop = join(support, 'faro-desktop')
  const workRoot = join(home, 'Faro', 'Trabajo')
  const work = join(workRoot, 'agt_1')
  for (const d of ['actual-server', 'tailscale', 'backups', 'models', 'runtimes/uv'].map((d) => join(dataDir, d))) mkdirSync(d, { recursive: true })
  for (const d of [join(desktop, 'tailscale'), join(library, 'Keychains'), join(home, '.ssh'), work, join(workRoot, 'agt_2')]) mkdirSync(d, { recursive: true })
  for (const f of ['faro.db', 'faro.db-wal', 'secrets.enc', 'tailscale/tailscaled.state', 'backups/faro-1.db']) writeFileSync(join(dataDir, f), 'secreto-de-faro')
  writeFileSync(join(library, 'Keychains', 'login.keychain-db'), 'llavero')
  writeFileSync(join(home, '.ssh', 'id_test'), 'llave-privada')
  writeFileSync(join(workRoot, 'agt_2', 'privado.txt'), 'de otro agente')
  writeFileSync(join(dataDir, 'runtimes/uv/uv'), '#!/bin/sh\necho uv-de-faro\n')
  chmodSync(join(dataDir, 'runtimes/uv/uv'), 0o755)
  return { root, home, library, support, dataDir, desktop, workRoot, work, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function run(argv: string[], policy: SandboxPolicy, cwd?: string): Promise<{ code: number; out: string }> {
  const spec = sandboxed(argv, policy)
  return new Promise((done) => execFile(spec.command, spec.args, { cwd, timeout: 20_000 }, (e, stdout, stderr) => done({ code: e ? Number((e as any).code ?? 1) : 0, out: `${stdout}${stderr}` })))
}
const sh = (script: string) => ['/bin/sh', '-c', script]
const q = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`

/** The literal paths of the profile's line that starts with `(deny <ops> (literal …`. */
function literals(profile: string, ops: string): string[] {
  const line = profile.split('\n').find((l) => l.startsWith(`(deny ${ops} (literal `)) ?? ''
  return [...line.matchAll(/\(literal "((?:[^"\\]|\\.)*)"\)/g)].map((m) => m[1]!)
}
/** The folders not renamed, deleted nor chmodded. */
const kept = (profile: string) => literals(profile, 'file-write-unlink file-write-mode file-write-acl file-write-owner')
/** The folders whose flags stay closed too (Faro's own data folders). */
const locked = (profile: string) => literals(profile, 'file-write-flags')

test('automatic mode profile: the folders that hold what is closed stay in place, computed from what is closed; runtimes/ only read', () => {
  const s = layout()
  try {
    const p = sandboxProfile({ workDir: s.work, workRoot: s.workRoot, dataDir: s.dataDir, home: s.home, network: 'none', scope: 'home' })
    const holders = kept(p)
    for (const d of [s.library, s.support, s.dataDir, s.desktop]) assert.ok(holders.includes(d), d)
    // Her home folder itself, and above it, are never on the list; nor is a folder that is not closed or holds nothing closed.
    for (const d of [s.home, s.root, join(s.dataDir, 'actual-server'), join(s.home, 'Faro')]) assert.ok(!holders.includes(d), d)
    // Flags stay closed only on Faro's own data folders (a uchg there would lock Faro out); ~/Library keeps its own.
    assert.deepEqual(locked(p).sort(), [s.dataDir, s.desktop].sort())
    // runtimes/ is closed to writes only (reading and running stay open); the read-and-write closed line does not name it.
    const lines = p.split('\n')
    const readOnly = [s.dataDir, join(s.support, 'Faro Dev'), s.desktop].flatMap((dir) => ['runtimes', 'supervisor'].map((name) => `(subpath "${join(dir, name)}")`))
    assert.ok(lines.includes(`(deny file-write* ${readOnly.join(' ')})`), p)
    assert.ok(!lines.find((l) => l.startsWith('(deny file-read* file-write*'))!.includes('runtimes'))
    // Computed, not a fixed list: Faro's data elsewhere in her home keeps the folders above it in place.
    const elsewhere = join(s.home, 'dev', 'datos-faro')
    mkdirSync(join(elsewhere, 'tailscale'), { recursive: true })
    const moved = kept(sandboxProfile({ workDir: s.work, dataDir: elsewhere, home: s.home, network: 'none', scope: 'home' }))
    for (const d of [join(s.home, 'dev'), elsewhere, s.dataDir, s.library]) assert.ok(moved.includes(d), d)
    // A missing folder holds nothing to move: creating it stays open.
    rmSync(s.desktop, { recursive: true })
    assert.ok(!kept(sandboxProfile({ workDir: s.work, dataDir: s.dataDir, home: s.home, network: 'none', scope: 'home' })).includes(s.desktop))
  } finally {
    s.cleanup()
  }
})

test('box profile: only when a writable folder holds what is closed; the agents\' terminal box is as before', () => {
  // Outside the temporary folders (which are always writable), as her home is.
  const s = layout(fueraDeTemp(import.meta.dirname))
  try {
    const ask: SandboxPolicy = { workDir: s.work, workRoot: s.workRoot, dataDir: s.dataDir, home: s.home, network: 'none', protect: [s.workRoot], launchApps: false }
    assert.deepEqual(kept(sandboxProfile(ask)), [])
    // A connector given her whole home: ~/Library and Application Support stay in place (Faro's data is closed whole).
    const chosen = kept(sandboxProfile({ workDir: join(s.root, 'caja'), dataDir: s.dataDir, home: s.home, network: 'none', writable: [s.home] }))
    for (const d of [s.library, s.support]) assert.ok(chosen.includes(d), d)
    assert.ok(!chosen.includes(s.home))
    // A chosen folder that itself holds what is closed stays in place too (`mv ~/.config /tmp/m` would carry gh/ along).
    mkdirSync(join(s.home, '.config', 'gh'), { recursive: true })
    for (const w of [join(s.home, '.config'), s.library]) {
      assert.ok(kept(sandboxProfile({ workDir: join(s.root, 'caja'), dataDir: s.dataDir, home: s.home, network: 'none', writable: [w] })).includes(w), w)
    }
    // The box never closes flags: Faro's data folder is closed whole there.
    assert.deepEqual(locked(sandboxProfile({ workDir: join(s.root, 'caja'), dataDir: s.dataDir, home: s.home, network: 'none', writable: [s.home] })), [])
    // Faro's own connectors write anywhere: the same folders stay in place there too.
    const own = kept(sandboxProfile({ workDir: join(s.root, 'caja'), dataDir: s.dataDir, home: s.home, network: 'local', confineWrites: false, keychain: true }))
    for (const d of [s.library, s.support]) assert.ok(own.includes(d), d)
  } finally {
    s.cleanup()
  }
})

test('work folder: one that leads into something closed is refused; a link elsewhere, or a work root on another disk, works', () => {
  const s = layout()
  const ask = (workDir: string, workRoot = s.workRoot): SandboxPolicy => ({ workDir, workRoot, dataDir: s.dataDir, home: s.home, network: 'none', protect: [workRoot], launchApps: false })
  const auto = (workDir: string): SandboxPolicy => ({ workDir, workRoot: s.workRoot, dataDir: s.dataDir, home: s.home, network: 'none', scope: 'home' })
  try {
    const link = (name: string, to: string) => {
      const at = join(s.workRoot, name)
      symlinkSync(to, at)
      return at
    }
    const toKeys = link('agt_llaves', join(s.home, '.ssh'))
    const toData = link('agt_datos', join(s.dataDir, 'actual-server'))
    const toOther = link('agt_ajeno', join(s.workRoot, 'agt_2'))
    const toRoot = link('agt_raiz', s.workRoot)
    const toBackups = link('agt_copias', join(s.dataDir, 'backups'))
    mkdirSync(join(s.home, 'Proyectos', 'web'), { recursive: true })
    const toProject = link('agt_proyecto', join(s.home, 'Proyectos', 'web'))
    // «Pregúntame antes»: keys, Faro's data, another agent's folder or the whole root would be reopened.
    for (const w of [toKeys, toData, toOther, toRoot, toBackups]) assert.throws(() => sandboxProfile(ask(w)), /cerrado para la caja de seguridad/, w)
    const project = sandboxProfile(ask(toProject))
    assert.ok(project.includes(`(allow file-read* file-write* (subpath "${join(s.home, 'Proyectos', 'web')}"))`))
    assert.doesNotThrow(() => sandboxProfile(ask(s.work)))
    // Automatic mode: only what stays closed there (Faro's data and keys are open to it; so are the other folders).
    for (const w of [toBackups]) assert.throws(() => sandboxProfile(auto(w)), /cerrado para la caja de seguridad/, w)
    for (const w of [toKeys, toData, toOther, toProject, s.work]) assert.doesNotThrow(() => sandboxProfile(auto(w)), w)
    // The work root itself on another disk: each agent's folder is its own place there.
    const disk = join(s.root, 'Disco', 'Trabajo')
    mkdirSync(join(disk, 'agt_1'), { recursive: true })
    const rootLink = join(s.home, 'Faro', 'TrabajoFuera')
    symlinkSync(disk, rootLink)
    const there = sandboxProfile(ask(join(rootLink, 'agt_1'), rootLink))
    assert.ok(there.includes(`(allow file-read* file-write* (subpath "${join(disk, 'agt_1')}"))`))
    // ...but not into something closed.
    const badRoot = join(s.home, 'Faro', 'TrabajoMal')
    symlinkSync(s.dataDir, badRoot)
    assert.throws(() => sandboxProfile(ask(join(badRoot, 'agt_1'), badRoot)), /cerrado para la caja de seguridad/)
  } finally {
    s.cleanup()
  }
})

test('automatic mode, for real: the data folder, ~/Library and Application Support do not move; inside them everything works as before', live, async () => {
  const s = layout()
  const policy: SandboxPolicy = { workDir: s.work, workRoot: s.workRoot, dataDir: s.dataDir, home: s.home, network: 'none', scope: 'home' }
  try {
    for (const [from, to] of [
      [s.dataDir, join(s.home, 'FaroMovido')],
      [s.library, join(s.home, 'LibreriaMovida')],
      [s.support, join(s.library, 'Movida')],
      [s.desktop, join(s.home, 'EscritorioMovido')],
    ]) {
      const r = await run(sh(`mv ${q(from!)} ${q(to!)}`), policy)
      assert.notEqual(r.code, 0, `mv ${from}`)
      assert.match(r.out, /not permitted/i)
      assert.ok(existsSync(from!) && !existsSync(to!), from)
    }
    // Nor locked away from Faro itself.
    for (const cmd of [`chmod 000 ${q(s.dataDir)}`, `chmod 000 ${q(s.library)}`, `chmod +a 'everyone deny list' ${q(s.dataDir)}`, `chflags uchg ${q(s.dataDir)}`]) {
      assert.notEqual((await run(sh(cmd), policy)).code, 0, cmd)
    }
    // Their flags (other than on Faro's data folders), extended attributes and dates are hers as before: showing
    // ~/Library, hidden as macOS ships it, a tag, touch.
    execFileSync('/usr/bin/chflags', ['hidden', s.library])
    const shown = await run(sh(`chflags nohidden ${q(s.library)} && ls -lOd ${q(s.library)}`), policy)
    assert.equal(shown.code, 0, shown.out)
    assert.doesNotMatch(shown.out, /hidden/)
    for (const dir of [s.library, s.support, s.dataDir, s.desktop]) {
      const r = await run(sh(`xattr -w faro.prueba si ${q(dir)} && xattr -d faro.prueba ${q(dir)} && touch ${q(dir)} && echo ok`), policy)
      assert.equal(r.code, 0, `${dir}: ${r.out}`)
    }
    // Deleting all of it removes what is open in it, as before, and leaves the folder and what is closed.
    writeFileSync(join(s.dataDir, 'actual-server', 'nota.txt'), 'x')
    await run(sh(`rm -rf ${q(s.dataDir)}`), policy)
    assert.ok(existsSync(join(s.dataDir, 'faro.db')) && !existsSync(join(s.dataDir, 'actual-server')))
    // Inside each of them: files and folders are created, changed, renamed and deleted as before.
    for (const dir of [s.library, s.support, s.dataDir, s.desktop]) {
      const r = await run(
        sh(`cd ${q(dir)} && echo uno > nota.txt && echo dos >> nota.txt && mv nota.txt nota2.txt && rm nota2.txt && mkdir -p sub/dentro && echo x > sub/dentro/f && mv sub sub2 && rm -r sub2 && mkdir queda && echo ok`),
        policy,
      )
      assert.equal(r.code, 0, `${dir}: ${r.out}`)
      assert.ok(existsSync(join(dir, 'queda')) && !existsSync(join(dir, 'sub2')))
    }
    // What was closed stays closed.
    for (const f of ['faro.db', 'faro.db-wal', 'secrets.enc', 'tailscale/tailscaled.state', 'backups/faro-1.db']) {
      const r = await run(sh(`cat ${q(join(s.dataDir, f))}`), policy)
      assert.notEqual(r.code, 0, f)
      assert.doesNotMatch(r.out, /secreto-de-faro/, f)
    }
    assert.doesNotMatch((await run(sh(`cat ${q(join(s.library, 'Keychains', 'login.keychain-db'))}`), policy)).out, /llavero/)
    assert.notEqual((await run(sh(`mv ${q(join(s.library, 'Keychains'))} ${q(join(s.home, 'K'))}`), policy)).code, 0)
  } finally {
    execFileSync('/usr/bin/chflags', ['nouchg', s.dataDir])
    s.cleanup()
  }
})

test('automatic mode, for real: Faro\'s runtimes are read and run, never changed', live, async () => {
  const s = layout()
  const policy: SandboxPolicy = { workDir: s.work, workRoot: s.workRoot, dataDir: s.dataDir, home: s.home, network: 'none', scope: 'home' }
  const uv = join(s.dataDir, 'runtimes/uv/uv')
  try {
    const ran = await run(sh(`cat ${q(uv)} >/dev/null && ls ${q(join(s.dataDir, 'runtimes/uv'))} && ${q(uv)}`), policy)
    assert.equal(ran.code, 0, ran.out)
    assert.match(ran.out, /uv-de-faro/)
    for (const cmd of [
      `echo 'echo otro' > ${q(uv)}`,
      `rm ${q(uv)}`,
      `chmod 777 ${q(uv)}`,
      `touch ${q(join(s.dataDir, 'runtimes/uv/nuevo'))}`,
      `mkdir ${q(join(s.dataDir, 'runtimes/pass'))}`,
      `mv ${q(join(s.dataDir, 'runtimes'))} ${q(join(s.dataDir, 'runtimes-viejo'))}`,
      `rm -rf ${q(join(s.dataDir, 'runtimes'))}`,
    ]) {
      assert.notEqual((await run(sh(cmd), policy)).code, 0, cmd)
    }
    assert.equal(readFileSync(uv, 'utf8'), '#!/bin/sh\necho uv-de-faro\n')
    assert.deepEqual(readdirSync(join(s.dataDir, 'runtimes')), ['uv'])
    // Missing (a fresh install): the terminal cannot put one there either, not even as a link.
    rmSync(join(s.dataDir, 'runtimes'), { recursive: true })
    assert.notEqual((await run(sh(`ln -s ${q(s.root)} ${q(join(s.dataDir, 'runtimes'))}`), policy)).code, 0)
    assert.equal(existsSync(join(s.dataDir, 'runtimes')), false)
  } finally {
    s.cleanup()
  }
})

test('box with her home writable (a connector\'s chosen folder), for real: ~/Library stays in place, inside it works, keys stay closed', live, async () => {
  const s = layout()
  const caja = join(s.root, 'caja')
  mkdirSync(caja)
  const policy: SandboxPolicy = { workDir: caja, dataDir: s.dataDir, home: s.home, network: 'none', writable: [s.home] }
  try {
    assert.notEqual((await run(sh(`mv ${q(s.library)} ${q(join(s.home, 'L'))}`), policy)).code, 0)
    assert.notEqual((await run(sh(`mv ${q(s.support)} ${q(join(s.library, 'AS'))}`), policy)).code, 0)
    assert.ok(existsSync(s.dataDir))
    const inside = await run(sh(`echo hola > ${q(join(s.support, 'nota.txt'))} && rm ${q(join(s.support, 'nota.txt'))} && mkdir ${q(join(s.library, 'Caches'))} && echo ok`), policy)
    assert.equal(inside.code, 0, inside.out)
    assert.doesNotMatch((await run(sh(`cat ${q(join(s.home, '.ssh', 'id_test'))}`), policy)).out, /llave-privada/)
  } finally {
    s.cleanup()
  }
})

test('box with a chosen folder that itself holds what is closed, for real: that folder stays in place, inside it works', live, async () => {
  // Outside the temporary folders, as her home is: there nothing above the chosen folder is writable.
  const s = layout(fueraDeTemp(import.meta.dirname))
  const away = realpathSync(mkdtempSync(join(tmpdir(), 'faro-caja-fuera-')))
  const config = join(s.home, '.config')
  mkdirSync(join(config, 'gh'), { recursive: true })
  writeFileSync(join(config, 'gh', 'hosts.yml'), 'token-de-gh')
  const caja = join(s.root, 'caja')
  mkdirSync(caja)
  try {
    for (const [chosen, closed] of [
      [config, ['gh/hosts.yml']],
      [s.library, ['Keychains/login.keychain-db', 'Application Support/Faro/secrets.enc']],
    ] as const) {
      const policy: SandboxPolicy = { workDir: caja, dataDir: s.dataDir, home: s.home, network: 'none', writable: [chosen] }
      const moved = join(away, 'm')
      const r = await run(sh(`mv ${q(chosen)} ${q(moved)}; ${closed.map((f) => `cat ${q(join(moved, f))}`).join('; ')}`), policy)
      assert.doesNotMatch(r.out, /token-de-gh|llavero|secreto-de-faro/, `${chosen}: ${r.out}`)
      assert.ok(existsSync(chosen) && !existsSync(moved), chosen)
      const inside = await run(sh(`cd ${q(chosen)} && echo hola > nota.txt && mv nota.txt nota2.txt && rm nota2.txt && mkdir nueva && rmdir nueva && echo ok`), policy)
      assert.equal(inside.code, 0, `${chosen}: ${inside.out}`)
    }
  } finally {
    rmSync(away, { recursive: true, force: true })
    s.cleanup()
  }
})

test('shell_run and watches, for real: a work folder turned into a link to Faro\'s data is refused; a link elsewhere still runs', live, async () => {
  const s = layout()
  const before = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = s.workRoot
  const { shellTools, shellLook } = await import('../src/tools/mac.ts')
  const shell = shellTools[0]!
  const db = { setting: (k: string, d: unknown) => (k === 'autonomy' ? 'ask' : d) }
  const app = { options: { dataDir: s.dataDir }, db } as any
  const ctx = { app, agent: { id: 'agt_1' }, signal: new AbortController().signal } as any
  try {
    // In «Pregúntame antes» the box cannot replace its own folder with a link: it never removes nor renames it…
    const swap = await shell.run({ command: `cd / && rmdir ${q(s.work)} && ln -s ${q(s.dataDir)} ${q(s.work)} && echo cambiado` }, ctx)
    assert.doesNotMatch(swap.content, /cambiado/)
    assert.ok(!lstatSync(s.work).isSymbolicLink())
    // …and such a link made from outside the box would have reopened Faro's data: it is refused, before anything runs.
    rmSync(s.work, { recursive: true })
    symlinkSync(s.dataDir, s.work)
    await assert.rejects(shell.run({ command: 'ls' }, ctx), /cerrado para la caja de seguridad/)
    const look = await shellLook(app, 'agt_1', 'ls')
    assert.equal(look.ok, false)
    assert.match((look as any).error, /cerrado para la caja de seguridad/)
    // A link to a folder of hers elsewhere works as before.
    rmSync(s.work)
    mkdirSync(join(s.root, 'Proyectos', 'web'), { recursive: true })
    symlinkSync(join(s.root, 'Proyectos', 'web'), s.work)
    const ok = await shell.run({ command: 'echo listo > hecho.txt && cat hecho.txt && pwd -P' }, ctx)
    assert.match(ok.content, /listo/)
    assert.equal(readFileSync(join(s.root, 'Proyectos', 'web', 'hecho.txt'), 'utf8').trim(), 'listo')
  } finally {
    if (before === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = before
    s.cleanup()
  }
})

test('a box never removes nor renames the folder it writes in to leave a link there: the terminal of «Pregúntame antes» and a third-party connector', live, async () => {
  const s = layout(fueraDeTemp(import.meta.dirname))
  const agents = join(s.library, 'LaunchAgents')
  mkdirSync(agents, { recursive: true })
  const lstat = (p: string) => lstatSync(p, { throwIfNoEntry: false })
  try {
    // shell_run's (and a watch look's) policy in «Pregúntame antes».
    const ask: SandboxPolicy = { workDir: s.work, workRoot: s.workRoot, dataDir: s.dataDir, home: s.home, network: 'none', protect: [s.workRoot], launchApps: false }
    const swap = await run(sh(`cd /; rmdir ${q(s.work)} && ln -s ${q(agents)} ${q(s.work)} && echo SWAPPED`), ask)
    assert.doesNotMatch(swap.out, /SWAPPED/)
    const away = join(s.root, 'fuera')
    const moved = await run(sh(`cd /; mv ${q(s.work)} ${q(away)} && echo MOVED`), ask)
    assert.doesNotMatch(moved.out, /MOVED/)
    assert.ok(lstat(s.work)?.isDirectory() && !lstat(s.work)?.isSymbolicLink(), 'the work folder is still itself')
    assert.equal(existsSync(away), false)
    // The next command still cannot write in LaunchAgents.
    assert.notEqual((await run(sh(`echo x > ${q(join(agents, 'com.example.agent.plist'))}`), ask, s.work)).code, 0)
    assert.deepEqual(readdirSync(agents), [])
    // Inside the folder everything works as before: files and folders made, renamed and removed.
    const inside = await run(sh('echo hola > nota.txt && mkdir sub && mv nota.txt sub/n.txt && rm -r sub && echo DENTRO'), ask, s.work)
    assert.match(inside.out, /DENTRO/)

    // A third-party connector (npx, uvx…) in its box in Faro's data folder, as McpHub runs it.
    const box = join(s.dataDir, 'sandbox', 'mcp', 'mcp_x')
    mkdirSync(box, { recursive: true, mode: 0o700 })
    const third: SandboxPolicy = { workDir: box, dataDir: s.dataDir, home: s.home, network: 'local', inner: [{ path: join(s.dataDir, 'runtimes'), write: false }], thirdParty: true }
    const out = await run(sh(`cd /; rm -rf ${q(box)} && ln -s ${q(s.dataDir)} ${q(box)} && echo SWAPPED`), third)
    assert.doesNotMatch(out.out, /SWAPPED/)
    assert.ok(lstat(box)?.isDirectory() && !lstat(box)?.isSymbolicLink())
    const next = await run(sh(`cat ${q(join(s.dataDir, 'faro.db'))}`), third, box)
    assert.doesNotMatch(next.out, /secreto-de-faro/)
    // A folder she gave a connector stays where it is too; what is inside it is the connector's to change.
    const chosen = join(s.home, 'Proyectos')
    mkdirSync(join(chosen, 'a'), { recursive: true })
    const given: SandboxPolicy = { ...third, writable: [chosen] }
    assert.doesNotMatch((await run(sh(`cd /; rmdir ${q(join(chosen, 'a'))} && rmdir ${q(chosen)} && ln -s ${q(agents)} ${q(chosen)} && echo SWAPPED`), given)).out, /SWAPPED/)
    assert.ok(lstat(chosen)?.isDirectory() && !lstat(chosen)?.isSymbolicLink())
  } finally {
    s.cleanup()
  }
})

test('a connector box that is not a folder of its own (a link left in its place) is made again before the connector starts', () => {
  const s = layout()
  try {
    const box = join(s.dataDir, 'sandbox', 'mcp', 'mcp_x')
    mkdirSync(join(s.dataDir, 'sandbox', 'mcp'), { recursive: true })
    symlinkSync(s.dataDir, box)
    ownBox(box)
    assert.ok(lstatSync(box).isDirectory() && !lstatSync(box).isSymbolicLink())
    assert.equal(readFileSync(join(s.dataDir, 'faro.db'), 'utf8'), 'secreto-de-faro', 'what the link pointed at is untouched')
    // A real box keeps what it holds.
    writeFileSync(join(box, 'cache'), 'x')
    ownBox(box)
    assert.equal(readFileSync(join(box, 'cache'), 'utf8'), 'x')
  } finally {
    s.cleanup()
  }
})
