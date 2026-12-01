import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { readPlainFile, writeFileReplacing } from './safe-write.ts'
import { join } from 'node:path'

/**
 * «Quédate encendida»: the marker outside Faro that tells its supervisor whether a stop was intended.
 *
 * Faro's tailnet node lives inside the app (the Electron process starts `faro-tsnet`), so when the app is not
 * running the iPhone has nothing to reach. A user LaunchAgent (scripts/faro-supervisor.sh, installed by
 * scripts/install-supervisor.sh) checks every minute that the app is up and that its server answers, and opens it
 * again when it is not — but it must not fight a deliberate quit.
 *
 * So the app keeps one tiny marker in its data folder:
 *   - every normal start writes it (this module);
 *   - «Salir de Faro» (the menu-bar item and the app menu's ⌘Q) removes it before quitting, and the supervisor
 *     then leaves the Mac alone; so does any other quit she asks for (the Dock's «Salir», Activity Monitor's), told
 *     apart from the quits that are not hers (QuitIntent below);
 *   - opening Faro again writes it again, so supervision resumes without touching the terminal;
 *   - a copy whose files changed after it was built takes it away as it refuses to run them (markRefused), and leaves
 *     a record so the supervisor does not open that copy again (a fresh copy in its place is opened once more).
 *
 * The marker holds no secret: only when it was written and which process wrote it (for diagnostics).
 */

export const STAY_RUNNING_FILE = 'stay-running'

/** `format` lets a future Faro read an old marker without guessing; it is not a version gate today. */
export interface StayRunning {
  format: 1
  since: string
  pid: number
}

export function stayRunningPath(dataDir: string): string {
  return join(dataDir, STAY_RUNNING_FILE)
}

export function isStayRunning(dataDir: string): boolean {
  return existsSync(stayRunningPath(dataDir))
}

/**
 * Says «stay running» before the server and the tailnet node start. Called on every normal start (including the one
 * the supervisor itself triggers), so a marker that a deliberate quit removed comes back with the next launch.
 * Never throws: a read-only or missing data folder must not keep Faro from starting (the supervisor just will not
 * supervise; the menu still works).
 */
export function markStayRunning(dataDir: string, pid: number = process.pid): StayRunning | undefined {
  const marker: StayRunning = { format: 1, since: new Date().toISOString(), pid }
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileReplacing(stayRunningPath(dataDir), `${JSON.stringify(marker)}\n`, 0o644)
  } catch {
    return undefined
  }
  // Faro writes the marker only once its files are known to be its own (main.ts): a refusal before that is over.
  try {
    rmSync(refusedPath(dataDir), { force: true })
  } catch {}
  return marker
}

/**
 * Faro found its own files changed and closed (integrity.ts; main.ts, refuseChangedFiles). Opening that copy again
 * would only refuse again, and say so again, every few minutes: so the supervisor must not. This record says why (the
 * supervisor reads it; launch_app does not put the marker back after its own stop while it is there), and the marker
 * goes after it, so the supervisor never finds the marker gone without the record and takes it for a quit it may
 * undo. The next start whose files are intact removes it (markStayRunning), and so does `faro-supervisor.sh --resume`.
 *
 * It is about that copy, not about Faro: `exec` names the executable that refused (its inode, which a reinstall
 * replaces, as a string so no digit is lost). When the app the supervisor opens is no longer that file — she put a
 * fresh copy where it was, or the one that refused was somewhere else — the supervisor takes the refusal as over and
 * gives that app the marker back, once; if it refuses too, it leaves its own record. A record without `exec` (an
 * older Faro, or an executable that could not be read) stays until one of the above removes it.
 * No secret in it: when, which process, how many paths, which file.
 */
export const REFUSED_FILE = 'files-refused'

export function refusedPath(dataDir: string): string {
  return join(dataDir, REFUSED_FILE)
}

export function isRefused(dataDir: string): boolean {
  return existsSync(refusedPath(dataDir))
}

/** The inode of the file at `file` (links followed), as `stat -L -f %i` prints it; undefined when it cannot be read. */
export function inodeOf(file: string): string | undefined {
  try {
    return statSync(file, { bigint: true }).ino.toString()
  } catch {
    return undefined
  }
}

/**
 * Never throws; the marker goes even when the record cannot be written. Returns whether the record was written.
 * `execInode` is the executable's inode as it was when this copy OPENED (`inodeOf`, taken once at launch, main.ts):
 * the refusal is often the swap itself (a fresh Faro.app put over this one), and by then the path names the fresh
 * copy, so a stat now would record the wrong file and the supervisor would never open the fresh one. `null`: the
 * launch could not read it, so the record names no copy. Omitted: the file at the path right now (tests, scripts).
 */
export function markRefused(dataDir: string, paths = 0, pid: number = process.pid, execInode: string | null = inodeOf(process.execPath) ?? null): boolean {
  let written = false
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileReplacing(refusedPath(dataDir), `${JSON.stringify({ format: 1, at: new Date().toISOString(), pid, paths, ...(execInode === null ? {} : { exec: execInode }) })}\n`, 0o644)
    written = true
  } catch {}
  clearStayRunning(dataDir)
  return written
}

/**
 * «Salir de Faro»: the person means it. Returns whether a marker was there to remove; never throws. The record
 * itself is not read before removing it: a half-written marker still means «stay running» and taking it away on a
 * deliberate quit is the safe reading.
 */
export function clearStayRunning(dataDir: string): boolean {
  try {
    if (!existsSync(stayRunningPath(dataDir))) return false
    rmSync(stayRunningPath(dataDir), { force: true })
    return true
  } catch {
    return false
  }
}

/** The marker as last written, or undefined if there is none or it is not readable as one (diagnostics only). */
export function readStayRunning(dataDir: string): StayRunning | undefined {
  try {
    const raw = JSON.parse(readPlainFile(stayRunningPath(dataDir)) ?? '') as Partial<StayRunning>
    if (raw?.format !== 1 || typeof raw.since !== 'string' || typeof raw.pid !== 'number') return undefined
    return { format: 1, since: raw.since, pid: raw.pid }
  } catch {
    return undefined
  }
}

/**
 * Whose quit this is (audit 2026-11-10): the Dock's «Salir» and every other quit macOS delivers for her arrive as a
 * plain `before-quit`, the same as a logout. Without telling them apart the marker stayed and the supervisor opened
 * Faro again minutes after she closed it. A quit is hers unless one of these was seen first:
 *   - Faro's own: an update or a rollback swapping the app: `expected()`. (A signal would be one too, but on macOS
 *     Electron quits on SIGTERM before the app hears of it, so a signal cannot be told from her quit here: the
 *     supervisor, which sends one to a hung Faro, writes the marker back itself — scripts/faro-supervisor.sh);
 *   - macOS logging out, restarting or shutting down (powerMonitor's «shutdown», posted before apps are asked to
 *     quit): `poweringOff()`. If it ever arrives after the quit began, the marker this quit removed is written back,
 *     so Faro still comes back with the next session.
 * No Electron here: main.ts wires the events, the desktop tests drive it.
 */
export class QuitIntent {
  private notHers = false
  private asked = false
  private removed = false
  private dataDir: () => string

  constructor(dataDir: () => string) {
    this.dataDir = dataDir
  }

  /** Faro itself is about to quit (update, rollback) or was told to by a signal. */
  expected() {
    this.notHers = true
  }

  /** «Salir de Faro» in a menu: hers whatever else happens. */
  deliberate() {
    this.asked = true
    clearStayRunning(this.dataDir())
  }

  /** macOS is ending the session. */
  poweringOff() {
    this.notHers = true
    if (this.removed && !this.asked) {
      this.removed = false
      markStayRunning(this.dataDir())
    }
  }

  /** `before-quit`: removes the marker when the quit is hers. Returns whether it is. */
  quitting(): boolean {
    if (this.asked) return true
    if (this.notHers) return false
    this.removed = clearStayRunning(this.dataDir())
    return true
  }
}

/** Which button of «Faro no pudo arrancar» was pressed, by its place: the labels are in her language. `retryFirst`: «Reintentar» is the default and «Volver» second
 * (a version that had already started well: the failure may not be its doing). */
export function startupChoice(response: number, canGoBack: boolean, retryFirst = false): 'back' | 'retry' | 'quit' {
  const order = canGoBack ? (retryFirst ? (['retry', 'back', 'quit'] as const) : (['back', 'retry', 'quit'] as const)) : (['retry', 'quit'] as const)
  return order[response] ?? 'quit'
}
