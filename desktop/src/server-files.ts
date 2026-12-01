import { execFileSync } from 'node:child_process'
import { closeSync, fstatSync, renameSync, rmSync, writeSync } from 'node:fs'
import { NEWER_DATA_EXIT } from '../../shared/newer-data.ts'
import { openAppendNoFollow, readPlainFile, writeFileReplacing } from './safe-write.ts'

/*
 * The server's files in the data folder, the parts that need no Electron (server.ts and main.ts use them; the
 * desktop's unit tests check them): its logs, which never grow without bound, and its pid file, which is checked
 * before anything is killed.
 */

/** server.log: plenty for a support question, small next to faro.db. */
export const SERVER_LOG_MAX = 5 * 1024 * 1024
export const RENDERER_LOG_MAX = 1024 * 1024

/**
 * A log that never grows past `maxBytes`: when the next line would not fit, `name.log` becomes `name.log.1` (the
 * old `.1` becomes `.2`, up to `keep`) and a new one starts. Appends are synchronous and O_APPEND, so «Borrar todo»
 * emptying the file in place from the server never fights with an offset kept here.
 */
export class RotatingLog {
  readonly path: string
  private maxBytes: number
  private keep: number
  private fd: number | undefined
  private size = 0

  constructor(path: string, maxBytes = SERVER_LOG_MAX, keep = 2) {
    this.path = path
    this.maxBytes = maxBytes
    this.keep = keep
  }

  write(chunk: string | Uint8Array) {
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    try {
      this.ensureOpen()
      if (this.size + data.length > this.maxBytes) {
        // Emptied by «Borrar todo» since: the disk says how big it really is.
        this.size = fstatSync(this.fd!).size
        if (this.size + data.length > this.maxBytes && this.size > 0) this.rotate()
      }
      writeSync(this.fd!, data)
      this.size += data.length
    } catch {
      // A full disk loses log lines, never the app.
    }
  }

  close() {
    if (this.fd !== undefined) {
      try {
        closeSync(this.fd)
      } catch {}
    }
    this.fd = undefined
  }

  private ensureOpen() {
    if (this.fd !== undefined) return
    // Only a plain file of its own: never through a link put in its place (safe-write.ts).
    this.fd = openAppendNoFollow(this.path, 0o600)
    this.size = fstatSync(this.fd).size
  }

  private rotate() {
    this.close()
    rmSync(`${this.path}.${this.keep}`, { force: true })
    for (let i = this.keep - 1; i >= 1; i--) {
      try {
        renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`)
      } catch {}
    }
    try {
      renameSync(this.path, `${this.path}.1`)
    } catch {}
    this.ensureOpen()
  }
}

/**
 * Lines an older Faro wrote with personal content in them (facts reflection chose not to keep, «dropped «…»»):
 * rewritten once, before the log is opened, to say only that something was dropped. Returns how many changed.
 */
export function scrubOldLines(path: string): number {
  // A link in its place is not read (what it points to would be rewritten into the log) nor written through.
  const text = readPlainFile(path)
  if (text === undefined) return 0
  let changed = 0
  const next = text.replace(/^(\[faro\] reflection \S+: dropped) «.*$/gm, (_line, head: string) => {
    changed++
    return `${head} (borrado: contenía texto personal)`
  })
  if (changed) writeFileReplacing(path, next, 0o600)
  return changed
}

/** What server.pid records: the pid, and the entry it was started with (an older Faro wrote the pid alone). */
export function readPidFile(text: string): { pid: number; entry?: string } | undefined {
  const raw = String(text ?? '').trim()
  if (/^\d+$/.test(raw)) return Number(raw) > 1 ? { pid: Number(raw) } : undefined
  try {
    const v = JSON.parse(raw)
    if (Number.isSafeInteger(v?.pid) && v.pid > 1) return { pid: v.pid, entry: typeof v.entry === 'string' ? v.entry : undefined }
  } catch {}
  return undefined
}

export function pidFileText(pid: number | undefined, entry: string) {
  return JSON.stringify({ pid: pid ?? null, entry })
}

/** The command line of a running process of this user, or undefined if there is none with that pid. */
export function commandOf(pid: number): string | undefined {
  try {
    const out = execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
    return out.trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the process with the recorded pid is still a Faro server (its command line runs that server entry). After
 * a crash and a reboot the old pid may belong to any other app of the person (an editor with unsaved work): that one
 * is never signalled.
 */
export function isFaroServer(recorded: { pid: number; entry?: string }, entry: string, command: (pid: number) => string | undefined = commandOf): boolean {
  const cmd = command(recorded.pid)
  if (!cmd) return false
  if (cmd.includes(entry)) return true
  // Faro moved (another copy of the app): the recorded entry counts only if it is the same file of the server.
  const tail = (p: string) => p.split('/').slice(-3).join('/')
  return !!recorded.entry && recorded.entry.length > 3 && tail(recorded.entry) === tail(entry) && cmd.includes(recorded.entry)
}

/**
 * The error of a server that exited with the code of «your data belongs to a newer Faro» (shared/newer-data.ts), and
 * nothing for any other exit. It does not start again: it left her data as it was, and would say the same. `newerData`
 * tells the failure dialog not to offer a way back to an even older version.
 */
export function newerDataFailure(code: number | null | undefined, message: string): (Error & { newerData: true }) | undefined {
  return code === NEWER_DATA_EXIT ? Object.assign(new Error(message), { newerData: true as const }) : undefined
}
