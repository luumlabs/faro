import type { ChildProcess } from 'node:child_process'
import { isFaroServer } from './server-files.ts'
import { t } from './i18n/index.ts'

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null || child.pid === undefined

/** A child is still ours until exit, even after kill() has merely delivered its signal. */
function childExited(child: ChildProcess, ms: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = (value: boolean) => { clearTimeout(timer); child.off('exit', onExit); resolve(value) }
    const onExit = () => done(true)
    const timer = setTimeout(() => done(exited(child)), ms)
    child.once('exit', onExit)
    if (exited(child)) done(true)
  })
}

export async function stopServerChild(child: ChildProcess, grace = 8_000, force = 2_000): Promise<void> {
  if (exited(child)) return
  child.kill('SIGTERM')
  if (await childExited(child, grace)) return
  child.kill('SIGKILL')
  if (!await childExited(child, force)) throw new Error(t('server.noSePudoCerrar'))
}

/** A stale pid is re-identified before every signal; a pid recycled for another app is left alone. */
export async function stopRecordedServer(recorded: { pid: number; entry?: string }, entry: string, grace = 8_000, force = 2_000): Promise<void> {
  const alive = () => isFaroServer(recorded, entry)
  const signal = (kind: NodeJS.Signals) => {
    if (!alive()) return
    try { process.kill(recorded.pid, kind) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e }
  }
  const wait = async (ms: number) => {
    const until = Date.now() + ms
    while (alive()) {
      if (Date.now() >= until) return false
      await pause(Math.min(100, until - Date.now()))
    }
    return true
  }
  signal('SIGTERM')
  if (await wait(grace)) return
  signal('SIGKILL')
  if (!await wait(force)) throw new Error(t('server.anteriorSigueAbierto'))
}
