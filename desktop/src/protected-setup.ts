import { app } from 'electron'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { protectedEndpoint, type ProtectedScope, type ProtectedSetupState } from '../../shared/protected-access.ts'
import { paths } from './paths'
import { ProtectedAccessClient } from './protected-access'
import { protectedSigningTeam } from './protected-peer.mts'
import { t } from './i18n/index.ts'
import { placeIntact } from './place-guard'

const exec = promisify(execFile)
const installedRoot = '/Library/Application Support/Faro/LockedUse'
const stageParent = '/Library/Application Support/FaroLockedUseStaging'
const guardian = join(installedRoot, 'Faro Guardian.app')
const components = () => join(process.resourcesPath, 'LockedUse')
const installed = () => existsSync(join(installedRoot, 'FaroLockService'))
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const requirement = (id: string, team: string) => `=identifier "${id}" and anchor apple generic and certificate leaf[subject.OU] = "${team}"`

/** Only a click in Faro's own Mac settings calls this. macOS owns the administrator prompt. */
async function administer(action: 'install' | 'promote' | 'recover', team: string) {
  const uid = process.getuid?.()
  if (!uid) throw new Error(t('protectedAccess.setupUnsupported'))
  // What is copied out of Resources and run as administrator is the bundle Faro opened from, or nothing (place-guard.ts).
  if (!placeIntact()) throw new Error(t('protectedAccess.setupNativeFailed'))
  const stage = join(stageParent, randomUUID())
  const installer = join(stage, 'FaroLockInstaller')
  const cmd = [
    'set -eu', 'umask 077',
    `/bin/test ! -L ${quote(stageParent)}`,
    `/bin/mkdir -p ${quote(stageParent)}`,
    `/usr/sbin/chown root:wheel ${quote(stageParent)}`,
    `/bin/chmod -N ${quote(stageParent)}`,
    `/bin/chmod 700 ${quote(stageParent)}`,
    `/bin/mkdir ${quote(stage)}`,
    `trap ${quote(`/bin/rm -rf ${quote(stage)}`)} EXIT`,
  ]
  if (action === 'install') {
    // Verify the full client seal after copying to immutable staging. Internal
    // Electron framework links are checked by the native installer.
    cmd.push(`/usr/bin/ditto ${quote(components())} ${quote(stage)}`,
      `/usr/bin/ditto ${quote(resolve(process.resourcesPath, '../..'))} ${quote(join(stage, 'Client.app'))}`)
  } else {
    cmd.push(`/usr/bin/ditto ${quote(join(components(), 'FaroLockInstaller'))} ${quote(installer)}`)
  }
  cmd.push(`/bin/test -f ${quote(installer)}`, `/bin/test ! -L ${quote(installer)}`,
    `/usr/sbin/chown -hR -P root:wheel ${quote(stage)}`,
    `/usr/bin/find ${quote(stage)} \\( -type d -o -type f \\) -exec /bin/chmod -N {} +`,
    `/usr/bin/find ${quote(stage)} \\( -type d -o -type f \\) -exec /bin/chmod go-w {} +`,
    `/usr/bin/codesign --verify --strict -R ${quote(requirement('com.faro.locked-use.installer', team))} ${quote(installer)}`,
    `${quote(installer)} ${action === 'install' ? `install ${quote(stage)} ${uid} validation` : action}`)
  const script = 'on run argv\nreturn do shell script (item 1 of argv) with administrator privileges\nend run'
  try {
    await exec('/usr/bin/osascript', ['-e', script, cmd.join('\n')], { timeout: 180_000, maxBuffer: 32768 })
  } catch {
    throw new Error(t('protectedAccess.setupAdminFailed'))
  }
}

async function checkGuardian(team: string) {
  await exec('/usr/bin/codesign', ['--verify', '--strict', '-R', requirement('com.faro.locked-use.guardian', team), guardian], { timeout: 5000 })
}

type Reply = { id?: string; event?: string; protectedAccess?: { endpoint?: unknown }; ok?: boolean; result?: unknown; error?: string }
type NativeStatus = { available?: boolean; brokerReachable?: boolean; accessibility?: boolean; screenRecording?: boolean;
  guardianAccessibility?: boolean; guardianInputMonitoring?: boolean; guardsReleased?: boolean; session?: { state?: string } }

/** A local setup check owns its own run, signed channel, native process and disposable window. */
class SetupTest {
  private process: ChildProcessWithoutNullStreams
  private fixture?: ChildProcessWithoutNullStreams
  private readonly bridge = new ProtectedAccessClient()
  private ready: Promise<ProtectedScope>
  private pending?: { id: string; accept(reply: Reply): void; fail(error: Error): void }
  private heartbeat?: NodeJS.Timeout
  private expiry?: NodeJS.Timeout
  private closed = false
  state: ProtectedSetupState['test'] = 'idle'

  constructor() {
    // Before macctl is launched from Resources: a swapped bundle starts nothing (place-guard.ts).
    if (!placeIntact()) throw new Error(t('protectedAccess.setupNativeFailed'))
    this.process = spawn(paths.macctl(), ['serve'], { stdio: 'pipe', env: { PATH: '/usr/bin:/bin', MACCTL_LOCK_POLICY: 'background' } })
    this.process.stdin.on('error', () => this.close())
    this.process.stderr.resume()
    this.ready = new Promise((resolve, reject) => {
      const failure = () => new Error(t('protectedAccess.setupNativeFailed'))
      const timer = setTimeout(() => reject(failure()), 6000)
      const gone = () => { clearTimeout(timer); reject(failure()); this.close() }
      this.process.once('error', gone)
      this.process.once('exit', gone)
      createInterface({ input: this.process.stdout }).on('line', line => {
        let reply: Reply
        try { reply = JSON.parse(line) } catch { return }
        if (reply.event === 'ready') {
          clearTimeout(timer)
          const endpoint = reply.protectedAccess?.endpoint
          if (!protectedEndpoint(endpoint, process.getuid?.() ?? -1) || endpoint.pid !== this.process.pid) reject(failure())
          else resolve({ endpoint, runId: randomUUID(), conversationId: randomUUID() })
        }
        if (reply.id && this.pending?.id === reply.id) this.pending.accept(reply)
      })
    })
  }

  private async call<T>(cmd: string, scoped = false, timeout = 8000): Promise<T> {
    const scope = await this.ready
    if (this.closed || this.pending) throw new Error(t('protectedAccess.setupNativeFailed'))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); reject(new Error(t('protectedAccess.timedOut'))) }, timeout)
      this.pending = {
        id,
        accept: reply => {
          clearTimeout(timer)
          this.pending = undefined
          if (reply.ok) resolve(reply.result as T)
          else reject(new Error(t('protectedAccess.setupNativeFailed')))
        },
        fail: error => { clearTimeout(timer); reject(error) },
      }
      const args = scoped ? { _protected: { runId: scope.runId, conversationId: scope.conversationId } } : {}
      this.process.stdin.write(JSON.stringify({ id, cmd, args }) + '\n')
    })
  }

  async start(team: string) {
    const status = await this.call<NativeStatus>('protected_status')
    if (status.session?.state !== 'unlocked') throw new Error(t('protectedAccess.setupUnlock'))
    if (!status.brokerReachable || status.available) throw new Error(t('protectedAccess.setupNativeFailed'))
    if (!status.accessibility || !status.screenRecording || !status.guardianAccessibility || !status.guardianInputMonitoring) {
      throw new Error(t('protectedAccess.setupPermissions'))
    }
    await checkGuardian(team)
    const fixture = join(components(), 'Faro Validation.app')
    // The check above ran a moment ago: the fixture is launched from the same bundle, so it asks again.
    if (!placeIntact()) throw new Error(t('protectedAccess.setupNativeFailed'))
    await exec('/usr/bin/codesign', ['--verify', '--strict', '-R', requirement('com.faro.locked-use.validationfixture', team), fixture], { timeout: 5000 })
    const child = this.fixture = spawn(join(fixture, 'Contents/MacOS/FaroLockValidation'), [], { stdio: 'pipe', env: { PATH: '/usr/bin:/bin' } })
    child.stderr.resume()
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(t('protectedAccess.setupNativeFailed'))), 5000)
      child.stdout.once('data', () => { clearTimeout(timer); resolve() })
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', () => { clearTimeout(timer); reject(new Error(t('protectedAccess.setupNativeFailed'))) })
    })
    const scope = await this.ready
    await this.bridge.grant(scope)
    this.heartbeat = setInterval(() => void this.bridge.grant(scope).catch(() => this.close()), 10000)
    this.expiry = setTimeout(() => this.close(), 180000)
    await this.call('protected_validation_prepare', true)
    await exec(join(guardian, 'Contents/MacOS/FaroGuardian'), ['--request-lock'], { timeout: 5000 })
    const lockDeadline = performance.now() + 5000
    let locked = false
    while (performance.now() < lockDeadline && !locked) {
      locked = (await this.call<{ locked: boolean }>('ping')).locked
      if (!locked) await delay(100)
    }
    if (!locked) throw new Error(t('protectedAccess.setupNativeFailed'))
    await this.call('protected_validation', true, 30000)
    this.state = 'awaitingUnlock'
  }

  async verifyAfterUnlock() {
    if (this.state === 'verified') return
    const status = await this.call<NativeStatus>('protected_status')
    if (status.session?.state !== 'unlocked' || status.guardsReleased !== true) throw new Error(t('protectedAccess.setupUnlock'))
    await this.call('protected_validation_manual', true)
    this.state = 'verified'
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.heartbeat)
    clearTimeout(this.expiry)
    this.bridge.close()
    this.pending?.fail(new Error(t('protectedAccess.setupNativeFailed')))
    this.pending = undefined
    this.process.stdin.end()
    this.fixture?.kill()
    if (test === this) test = undefined
  }
}

let test: SetupTest | undefined
let busy = false

export function closeProtectedSetup() { test?.close() }

export async function protectedSetup(action: unknown): Promise<ProtectedSetupState> {
  const team = process.platform === 'darwin' && app.isPackaged ? protectedSigningTeam() : undefined
  const state = (): ProtectedSetupState => ({ supported: !!team, installed: installed(), test: test?.state ?? 'idle' })
  if (action === 'status') return state()
  if (!team) throw new Error(t('protectedAccess.setupUnsupported'))
  if (busy) throw new Error(t('protectedAccess.setupBusy'))
  busy = true
  try {
    switch (action) {
      case 'install': await administer('install', team); break
      case 'permissions':
        await checkGuardian(team)
        await exec('/usr/bin/open', ['-n', '-a', guardian, '--args', '--request-permissions'], { timeout: 5000 })
        break
      case 'test': {
        closeProtectedSetup()
        const candidate = test = new SetupTest()
        try { await candidate.start(team) } catch (error) { candidate.close(); throw error }
        break
      }
      case 'finish':
        if (!test) throw new Error(t('protectedAccess.setupNativeFailed'))
        await test.verifyAfterUnlock()
        await administer('promote', team)
        closeProtectedSetup()
        break
      case 'cancel': closeProtectedSetup(); break
      case 'remove':
        closeProtectedSetup()
        await administer('recover', team)
        break
      default: throw new Error(t('protectedAccess.setupUnsupported'))
    }
    return state()
  } finally { busy = false }
}
