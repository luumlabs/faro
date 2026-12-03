import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { waitFor } from './support/wait.ts'

/*
 * OPT-IN integration test of the privacy code in the REAL macctl helper (audit A017). The unit tests cover the decisions
 * (PrivateScope, SecretMark); this drives the bridges to real Accessibility that they cannot reach: markSecret, the
 * copy/cut refusal on a field Faro wrote a password into, the screenshot refusal and the quarantine after a helper restart.
 *
 * It runs only with FARO_MACCTL_IT=1 and only on a Mac whose process has Accessibility (and Screen Recording for the
 * picture checks) and that has no protected access installed; otherwise it skips and says why. It builds a throwaway AppKit app (native/macctl/IntegrationTests)
 * and runs the helper against THAT app only: never her apps, never her data folder (the helper's data and private-state
 * paths are a temporary folder), never her clipboard (the app's Copy and Cut items only retitle its window).
 *
 *   cd server && FARO_MACCTL_IT=1 node test/hermetico.mjs test/macctl-integracion.test.ts
 * This hermetic invocation builds its own helper with Swift; it inherits no caller's helper or data settings.
 */

const ENABLED = process.env.FARO_MACCTL_IT === '1' && process.platform === 'darwin'
const ROOT = resolve(import.meta.dirname, '../..')
const MACCTL = join(ROOT, 'native/macctl')
const APP_NAME = 'FaroItApp'

type Reply = { id: string; ok: boolean; result?: any; error?: string; code?: string }

/** One `macctl serve` process speaking JSON lines, pointed at a temporary data folder and private-state file. */
class Helper {
  proc: ChildProcess
  ready: Promise<any>
  readonly handbacks: string[] = []
  private waiting = new Map<string, (r: Reply) => void>()
  private n = 0
  readonly stateFile: string
  constructor(bin: string, stateFile: string, dataDir: string) {
    this.stateFile = stateFile
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(FARO|MACCTL|CUA)_/.test(k)) env[k] = v
    Object.assign(env, { FARO_DATA_DIR: dataDir, MACCTL_PRIVATE_STATE_PATH: stateFile, MACCTL_SECURE_TYPING: '1' })
    this.proc = spawn(bin, ['serve'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    let onReady: (e: any) => void
    this.ready = new Promise((r) => (onReady = r))
    createInterface({ input: this.proc.stdout! }).on('line', (line) => {
      const o = JSON.parse(line)
      if (o.event === 'ready') onReady(o)
      else if (o.event === 'handback') this.handbacks.push(o.handoffId)
      else if (o.id && this.waiting.has(o.id)) this.waiting.get(o.id)!(o)
    })
  }
  call(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = `r${++this.n}`
    return new Promise((resolve) => {
      this.waiting.set(id, resolve)
      this.proc.stdin!.write(JSON.stringify({ id, cmd, args }) + '\n')
    })
  }
  act(...steps: Record<string, unknown>[]) { return this.call('act', { app: APP_NAME, steps }) }
  state(extra: Record<string, unknown> = {}) { return this.call('state', { app: APP_NAME, ...extra }) }
  /** What a helper restart is: the process goes, its field references with it; the file of private windows stays. */
  async stop() {
    if (this.proc.exitCode !== null) return
    const closed = new Promise((r) => this.proc.once('exit', r))
    this.proc.stdin!.end()
    await closed
  }
}

const elementOf = (text: string, pattern: RegExp) => Number(new RegExp(`\\[(\\d+)\\] ${pattern.source}`).exec(text)?.[1])

describe('macctl helper, privacy code against a real app', { skip: ENABLED ? false : 'set FARO_MACCTL_IT=1 to run the real-helper integration test' }, () => {
  let dir = ''
  let bin = ''
  let appPid = 0
  let helper: Helper
  let skipWhy = ''
  let screenRecording = false
  let pressHandback = ''
  let secret = 0
  let plain = 0

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'faro-macctl-it-'))
    bin = process.env.FARO_MACCTL_BIN ?? ''
    if (!bin) {
      execFileSync('python3', [join(ROOT, 'native/locked-use/prepare.py')], { stdio: 'ignore' })
      execFileSync('swift', ['build', '--package-path', MACCTL], { stdio: 'ignore' })
      bin = join(execFileSync('swift', ['build', '--package-path', MACCTL, '--show-bin-path'], { encoding: 'utf8' }).trim(), 'macctl')
    }
    // The throwaway app: a bundle (the helper finds apps by name) built from native/macctl/IntegrationTests.
    const bundle = join(dir, `${APP_NAME}.app`)
    mkdirSync(join(bundle, 'Contents/MacOS'), { recursive: true })
    cpSync(join(MACCTL, 'IntegrationTests/Info.plist'), join(bundle, 'Contents/Info.plist'))
    execFileSync('swiftc', ['-O', join(MACCTL, 'IntegrationTests/TestApp/main.swift'), '-o', join(bundle, `Contents/MacOS/${APP_NAME}`)], { stdio: 'ignore' })
    execFileSync('codesign', ['--force', '--sign', '-', bundle], { stdio: 'ignore' })

    helper = new Helper(bin, join(dir, 'private.json'), join(dir, 'data'))
    const ready = await helper.ready
    if (!ready.accessibility) { skipWhy = 'this process has no Accessibility permission (grant it to the app that runs the tests; the test never changes TCC)'; return }
    // With protected access installed (working with the screen locked), the helper serves GUI commands only through
    // its signed, task-scoped desktop connection, which this throwaway helper has not got: every read would be refused.
    if (ready.protectedAccess?.installed) { skipWhy = 'protected access (working with the screen locked) is installed on this Mac: the helper then acts only for a signed, scoped Faro task (the test never changes it)'; return }
    screenRecording = ready.screenRecording === true
    pressHandback = join(dir, 'press-handback')
    execFileSync('swiftc', ['-O', join(MACCTL, 'IntegrationTests/PressHandback.swift'), '-o', pressHandback], { stdio: 'ignore' })
    // Started through LaunchServices (a process started directly has no launch date, which the helper keeps marks by).
    execFileSync('open', ['-n', '-g', bundle])
    const first = await waitFor(async () => {
      const r = await helper.state()
      return r.ok && r.result?.text?.includes('SecureTextField') ? r : undefined
    }, { ms: 15000, step: 100, what: 'the test app to show its window' })
    appPid = first.result.app.pid
    assert.equal(first.result.app.bundleId, 'test.itapp.fixture', 'the helper is pointed at the throwaway app, nothing else')
    secret = elementOf(first.result.text, /TextField:SecureTextField/)
    plain = elementOf(first.result.text, /TextField "Plain field"/)
  })

  after(async () => {
    await helper?.stop()
    if (appPid) try { process.kill(appPid) } catch { /* already gone */ }
    // An app opened whose window never showed has no pid here: it goes by its own executable, in this run's folder.
    else if (dir) try { execFileSync('pkill', ['-f', join(dir, `${APP_NAME}.app`, 'Contents/MacOS', APP_NAME)], { stdio: 'ignore' }) } catch { /* none running */ }
    rmSync(dir, { recursive: true, force: true })
  })

  const guarded = (name: string, body: (t: import('node:test').TestContext) => Promise<void>) =>
    test(name, async (t) => {
      if (skipWhy) return t.skip(skipWhy)
      await body(t)
    })

  guarded('nothing is private before Faro writes a secret: the picture and the copy go through', async (t) => {
    assert.ok(secret > 0 && plain > 0, 'both fields are found in the app')
    if (screenRecording) {
      const shot = await helper.call('screenshot', { app: APP_NAME, out: join(dir, 'before.png') })
      assert.equal(shot.ok, true, 'a window with no secret in it can be pictured')
    }
    const copy = await helper.act({ action: 'menu', path: 'Edit>Copy' })
    assert.equal(copy.ok, true)
    assert.equal(copy.result.state.window, 'copy-fired', 'the app\'s Copy ran: the refusals below are the helper\'s')
  })

  guarded('the real handoff button exposes AXPress and returns control only to its own session', async () => {
    const owner = 'synthetic-handoff'
    assert.equal((await helper.call('handoff', { handoffId: owner, conversationId: 'fixture', reason: 'Test' })).ok, true)
    try {
      assert.equal((await helper.call('handoff_end', { handoffId: 'obsolete' })).ok, true)
      assert.equal((await helper.act({ action: 'menu', path: 'Edit>Cut' })).code, 'person_control')
      execFileSync(pressHandback, [String(helper.proc.pid)], { timeout: 5000 })
      await waitFor(() => helper.handbacks.includes(owner), { ms: 1500, step: 20, what: 'the accessibility press to return this handoff' })
      assert.equal((await helper.call('ping')).result.personHasControl, false)
      const resumed = await helper.act({ action: 'menu', path: 'Edit>Copy' })
      assert.equal(resumed.result.state.window, 'copy-fired')
    } finally { await helper.call('handoff_end', { handoffId: owner }) }
  })

  guarded('markSecret: a password written into the secure field is private from then on', async () => {
    const wrote = await helper.act({ action: 'set_value', element: secret, value: 'hunter2-zz', secret: true })
    assert.equal(wrote.ok, true, wrote.error ?? "")
    const read = await helper.state()
    assert.equal(read.ok, true)
    assert.ok(!read.result.text?.includes('hunter2-zz'), 'its text is never read back')
    assert.match(read.result.focused ?? read.result.text, /\[private input\]/, 'the field reads as private')
    const saved = JSON.parse(readFileSync(helper.stateFile, 'utf8'))
    assert.equal(saved.length, 1, 'the window was written to the private-state file before it could outlive a restart')
    assert.ok(!JSON.stringify(saved).includes('hunter2-zz'), 'the file holds a digest of the page, never the text')
  })

  guarded('copy and cut of the secret field are refused, from the keys and from the menu bar', async () => {
    const reset = await helper.act({ action: 'focus', element: secret })
    assert.equal(reset.ok, true)
    for (const step of [
      { action: 'key', key: 'cmd+c' },
      { action: 'key', key: 'cmd+x', element: secret },
      { action: 'menu', path: 'Edit>Copy' },
      { action: 'menu', path: 'Edit>Cut' },
    ]) {
      const r = await helper.act(step)
      assert.equal(r.ok, false, `${JSON.stringify(step)} must be refused`)
      assert.equal(r.code, 'private_field', `${JSON.stringify(step)}: ${r.error}`)
    }
    const after = await helper.state()
    assert.equal(after.result.window, 'copy-fired', 'neither the menu nor the keys reached the app after the first, allowed, Copy')
  })

  guarded('copy from the normal field next to the secret one is not refused', async () => {
    const moved = await helper.act({ action: 'focus', element: plain })
    assert.equal(moved.ok, true)
    const cut = await helper.act({ action: 'menu', path: 'Edit>Cut' })
    assert.equal(cut.ok, true, cut.error ?? "")
    assert.equal(cut.result.state.window, 'cut-fired', 'the refusal is about the secret field, not about the whole app')
  })

  guarded('the picture of an app holding a secret is refused, as text is still offered', async (t) => {
    if (!screenRecording) return t.skip('this process has no Screen Recording permission')
    const shot = await helper.call('screenshot', { app: APP_NAME, out: join(dir, 'after.png') })
    assert.equal(shot.ok, false)
    assert.equal(shot.code, 'private_capture')
    assert.equal(existsSync(join(dir, 'after.png')), false, 'no image was written')
    const read = await helper.state({ screenshot: true, out: join(dir, 'after-state.png') })
    assert.equal(read.ok, true, 'the reading goes on as text')
    assert.equal(read.result.captureRefused, 'private_capture')
    assert.equal(read.result.screenshot, undefined)
  })

  guarded('after a helper restart the window stays quarantined: no reads, no pictures, no acting', async (t) => {
    await helper.stop()
    helper = new Helper(bin, helper.stateFile, join(dir, 'data'))
    assert.equal((await helper.ready).accessibility, true)
    const read = await helper.state()
    assert.equal(read.ok, false)
    assert.equal(read.code, 'private_window', 'the new process lost the field references and keeps the window private')
    const acted = await helper.act({ action: 'focus', element: plain })
    assert.equal(acted.ok, false)
    assert.equal(acted.code, 'private_window')
    if (screenRecording) {
      const shot = await helper.call('screenshot', { app: APP_NAME, out: join(dir, 'restart.png') })
      assert.equal(shot.code, 'private_capture')
    } else t.diagnostic('picture refusal after the restart not checked: no Screen Recording')
  })

  guarded('a private-state file the helper cannot read counts every window as private', async () => {
    await helper.stop()
    const broken = join(dir, 'broken.json')
    writeFileSync(broken, 'not json')
    helper = new Helper(bin, broken, join(dir, 'data-2'))
    await helper.ready
    const read = await helper.state()
    assert.equal(read.ok, false, 'an unreadable file counts every window as private')
    assert.equal(read.code, 'private_window')
  })
})
