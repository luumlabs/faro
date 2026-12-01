import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { installHelperScript, recoveryHelperScript, recoverableApp, siblings, type Run } from '../src/update-core.ts'
import { Db } from '../../server/src/db.ts'
import { DatabaseSync } from 'node:sqlite'

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "faro recovery 'fixture'-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = join(root, 'Faro.app'), side = siblings(target)
  for (const dir of [target, side.failed]) mkdirSync(join(dir, 'Contents', 'MacOS'), { recursive: true })
  return { root, target, ...side }
}
const current = (app: string) => ({ app, bundleId: 'com.faro.desktop', version: '0.1.0', build: 1 })
function verification(target: string, options: { team?: string; identifier?: string; adhoc?: boolean; broken?: boolean; version?: string; runtime?: boolean } = {}) {
  const calls: string[][] = []
  const exec: Run = async (command, args) => {
    calls.push([command, ...args])
    const candidate = args.at(-1) !== target
    if (command === '/usr/bin/plutil') return { stdout: JSON.stringify({ CFBundleIdentifier: options.identifier ?? 'com.faro.desktop', CFBundleShortVersionString: options.version ?? '0.2.0', CFBundleVersion: 2 }), stderr: '' }
    assert.equal(command, '/usr/bin/codesign')
    if (args.includes('--verify') && candidate && options.broken) throw new Error('broken signature')
    if (args.includes('-dv')) return { stdout: '', stderr: `Identifier=${candidate ? options.identifier ?? 'com.faro.desktop' : 'com.faro.desktop'}\nTeamIdentifier=${candidate ? options.team ?? 'TEAMID1234' : 'TEAMID1234'}\nSignature=${candidate && options.adhoc ? 'adhoc' : 'valid'}\nCodeDirectory v=20500 flags=${candidate && options.runtime === false ? '0x0' : '0x10000'}\n` }
    if (args.includes('-r-')) return { stdout: '', stderr: 'designated => identifier "com.faro.desktop" and anchor apple generic' }
    return { stdout: '', stderr: '' }
  }
  return { exec, calls }
}

test('C016: preserved app must be newer, signed by the same team for this bundle, intact and hardened as before', async t => {
  const p = fixture(t), good = verification(p.target)
  assert.deepEqual(await recoverableApp(current(p.target), good.exec), { app: p.failed, version: '0.2.0', build: 2 })
  assert.ok(good.calls.some(args => args.includes('--verify') && args.some(a => a.includes('certificate leaf[subject.OU] = "TEAMID1234"'))))
  for (const options of [{ team: 'OTHERTEAM1' }, { identifier: 'com.other.app' }, { adhoc: true }, { broken: true }, { version: '0.0.9' }, { runtime: false }]) {
    await assert.rejects(recoverableApp(current(p.target), verification(p.target, options).exec), JSON.stringify(options))
  }
  rmSync(p.failed, { recursive: true, force: true })
  symlinkSync(p.target, p.failed)
  assert.equal(await recoverableApp(current(p.target), good.exec), null)
})

function shell(script: string): Promise<{ code: number; text: string }> {
  return new Promise(resolve => execFile('/bin/sh', ['-c', script], { timeout: 15000 }, (error, stdout, stderr) => resolve({ code: Number(error?.code ?? 0), text: stdout + stderr })))
}

test('C016: real helper rollback after a migration preserves the compatible app and a recovery reopens it with post-update data', async t => {
  const p = fixture(t)
  rmSync(p.failed, { recursive: true, force: true })
  const staged = join(p.stageDir, 'Faro.app')
  mkdirSync(join(staged, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(p.target, 'which'), 'old'); writeFileSync(join(staged, 'which'), 'new')
  const dataDir = join(p.root, 'fake-data'), db = new Db(dataDir)
  const originalVersion = Number(db.get('SELECT version FROM schema_version')?.version)
  db.setSetting('before', 'keep-before'); db.close()
  const driver = join(p.root, 'launch.mjs'), launch = join(p.root, 'launch')
  writeFileSync(driver, `import { readFileSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { DatabaseSync } from 'node:sqlite'; import { Db, NewerDatabase } from ${JSON.stringify(new URL('../../server/src/db.ts', import.meta.url).href)};
const data = ${JSON.stringify(dataDir)}, root = ${JSON.stringify(p.root)};
if (readFileSync(join(process.argv[2], 'which'),'utf8') === 'new') { const db = new DatabaseSync(join(data,'faro.db')); const version = db.prepare('SELECT version FROM schema_version').get().version; if(version === ${originalVersion}) { db.prepare('UPDATE schema_version SET version=?').run(${originalVersion+1}); db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('after',JSON.stringify('keep-after-migration')); } else writeFileSync(join(root,'reopened'),JSON.stringify(db.prepare('SELECT key,value FROM settings ORDER BY key').all())); db.close(); } else { try { new Db(data); process.exitCode=3; } catch(e) { if(!(e instanceof NewerDatabase))throw e; writeFileSync(join(root,'newer-data'),String(e.found)); } }`)
  // The worker already has the hermetic runner environment; its Node executable is portable to other machines.
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  writeFileSync(launch, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(driver)} "$@"\n`, { mode: 0o700 })
  assert.ok(readFileSync(launch, 'utf8').startsWith(`#!/bin/sh\nexec ${quote(process.execPath)} `), 'the launcher must not depend on a developer-specific wrapper')
  const old = spawn('/bin/sleep', ['0.1'])
  t.after(() => { if (old.exitCode === null) old.kill() })
  const rolled = await shell(installHelperScript({ target: p.target, staged, stageDir: p.stageDir, backup: p.backup, failedApp: p.failed, marker: join(p.root, 'started'), failedFile: join(p.root, 'failure.json'), version: '0.2.0', build: 2, pid: old.pid!, executable: 'Faro', launcher: launch, ticks: { quit: 10, settle: 1, start: 6, gone: 1, firstLook: 0, stop: 1 } }))
  assert.equal(rolled.code, 0, rolled.text)
  assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'old')
  assert.equal(readFileSync(join(p.failed, 'which'), 'utf8'), 'new')
  assert.equal(readFileSync(join(p.root, 'newer-data'), 'utf8'), String(originalVersion + 1))
  const verified = await recoverableApp(current(p.target), verification(p.target).exec)
  assert.ok(verified)
  const owner = spawn('/bin/sleep', ['0.1'])
  t.after(() => { if (owner.exitCode === null) owner.kill() })
  const recovered = await shell(recoveryHelperScript({ target: p.target, candidate: verified.app, backup: p.backup, pid: owner.pid!, executable: 'Faro', launcher: launch, ticks: { quit: 10, settle: 1 } }))
  assert.equal(recovered.code, 0, recovered.text)
  assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'new')
  assert.equal(readFileSync(join(p.backup, 'which'), 'utf8'), 'old')
  const rows = JSON.parse(readFileSync(join(p.root, 'reopened'), 'utf8')) as { key: string; value: string }[]
  assert.equal(JSON.parse(rows.find(r => r.key === 'before')!.value), 'keep-before')
  assert.equal(JSON.parse(rows.find(r => r.key === 'after')!.value), 'keep-after-migration')
  const restored = new DatabaseSync(join(dataDir, 'faro.db'), { readOnly: true })
  try { assert.equal(restored.prepare('SELECT version FROM schema_version').get()!.version, originalVersion + 1) } finally { restored.close() }
})

test('C016: NewerDatabase startup dialog reaches verified recovery before the regular updater or server can start', async () => {
  const text = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  const start = text.indexOf('async function startupFailed('), end = text.indexOf('\n/**', start)
  const calls: string[] = []
  const context: any = { join, paths: { data: () => '/fake-data' }, tx: (key: string) => key,
    failedUpdateOffer: async () => { calls.push('verify'); return { version: '0.2.0', build: 2 } },
    recoverFailedUpdate: async (release: { build: number }) => { calls.push('recover'); assert.equal(release.build, 2); return true },
    rollbackOffer: () => { throw new Error('older rollback is inappropriate for newer data') }, rollBack: () => { throw new Error('unexpected rollback') },
    startupChoice: (response: number) => response === 0 ? 'back' : 'quit',
    dialog: { showMessageBox: async (o: { buttons: string[]; detail: string }) => { calls.push('dialog'); assert.equal(o.buttons[0], 'main.recuperarVersionCompatible'); assert.equal(o.detail, 'main.datosDeVersionPosterior'); return { response: 0 } } },
    app: { exit: (code: number) => { calls.push('exit'); assert.equal(code, 1) } }, quitting: false, clearStayRunning() {},
  }
  runInNewContext(transformSync(text.slice(start, end)+'\nglobalThis.startupFailed = startupFailed', { loader: 'ts' }).code, context)
  await context.startupFailed({ newerData: true, message: 'fixture newer database' })
  assert.deepEqual(calls, ['verify', 'dialog', 'recover', 'exit'])
})

test('C016: the action revalidates the exact offered release before writing a journal or starting its helper', async () => {
  const source = readFileSync(new URL('../src/updater.ts', import.meta.url), 'utf8')
  const start = source.indexOf('export async function recoverFailedUpdate('), end = source.indexOf('\n/**', start)
  const calls: string[] = []
  let candidate: { version: string; build: number; app: string } | null = { version: '0.3.0', build: 3, app: '/fake/.Faro-failed.app' }
  const context: any = { app: { isPackaged: true }, process: { execPath: '/fake/Faro.app/Contents/MacOS/Faro', pid: 123 },
    appBundleOf: () => '/fake/Faro.app', current: () => ({ version: '0.1.0', build: 1 }), BUNDLE_ID: 'com.faro.desktop',
    recoverableApp: async () => { calls.push('verify'); return candidate }, siblings,
    writeJson: () => calls.push('journal'), journalFile: () => '/fake-journal', updatesLog: () => '/fake-log',
    recoveryHelperScript: () => 'fake-helper', basename: () => 'Faro', set: () => calls.push('state'), log() {},
    spawnHelper: () => { calls.push('spawn'); return { unref() {} } },
  }
  runInNewContext(transformSync(source.slice(start, end).replace('export async', 'async')+'\nglobalThis.recover = recoverFailedUpdate', { loader: 'ts' }).code, context)
  const offer = { version: '0.2.0', build: 2 }
  assert.equal(await context.recover(offer), false)
  assert.deepEqual(calls, ['verify'], 'a replacement after the dialog is never silently chosen')
  calls.length = 0; candidate = { ...offer, app: '/fake/.Faro-failed.app' }
  assert.equal(await context.recover(offer), true)
  assert.deepEqual(calls, ['verify', 'journal', 'spawn', 'state'])
})

test('C016: a disappeared recovery candidate leaves the current app and its prior backup intact', async t => {
  const p = fixture(t)
  writeFileSync(join(p.target, 'which'), 'current')
  mkdirSync(p.backup); writeFileSync(join(p.backup, 'which'), 'prior')
  rmSync(p.failed, { recursive: true, force: true })
  const owner = spawn('/bin/sleep', ['0.1'])
  t.after(() => { if (owner.exitCode === null) owner.kill() })
  const result = await shell(recoveryHelperScript({ target: p.target, candidate: p.failed, backup: p.backup, pid: owner.pid!, launcher: '/usr/bin/false', ticks: { quit: 10, settle: 1 } }))
  assert.equal(result.code, 1)
  assert.equal(readFileSync(join(p.target, 'which'), 'utf8'), 'current')
  assert.equal(readFileSync(join(p.backup, 'which'), 'utf8'), 'prior')
})
