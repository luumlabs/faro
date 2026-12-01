import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'

/*
 * Running Proton's official command-line tools (pass-cli, proton-drive). Always execFile without a shell,
 * with a timeout and a clean environment: this process holds the Bridge password and the Pass token, and none
 * of that may reach a child that does not need it.
 */

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface ExecOptions {
  env?: NodeJS.ProcessEnv
  timeout?: number
  input?: string
  cwd?: string
}

export type Exec = (file: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>

/** Never throws: a missing program is code 127, a timeout 124, anything else the program's exit code. */
export const exec: Exec = (file, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { env: opts.env ?? baseEnv(), timeout: opts.timeout ?? 60_000, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, cwd: opts.cwd }, (e: any, stdout, stderr) => {
      if (!e) return resolve({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      const code = typeof e.code === 'number' ? e.code : e.code === 'ENOENT' ? 127 : e.killed || e.signal ? 124 : 1
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? e.message ?? '') })
    })
    child.stdin?.on('error', () => undefined)
    if (opts.input !== undefined) child.stdin?.end(opts.input)
    else child.stdin?.end()
  })

/** The minimum a CLI needs to run as this person: no inherited secrets. */
export function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', '__CF_USER_TEXT_ENCODING']
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]
  env.HOME ??= homedir()
  env.TMPDIR ??= tmpdir()
  return { ...env, ...extra }
}

/** Removes Pass tokens and any known secret from text that may reach the model or a log. */
export function redact(text: string, secrets: (string | undefined | null)[] = []): string {
  let out = String(text ?? '').replace(/pst_[A-Za-z0-9_\-]+(::[A-Za-z0-9_\-+/=]+)?/g, 'pst_[oculto]')
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[oculto]')
  return out
}

/** The short, readable part of a failed run, without control characters or secrets. */
export function failure(r: ExecResult, secrets: (string | undefined | null)[] = []): string {
  if (r.code === 127) return 'no encontré el programa'
  if (r.code === 124) return 'tardó demasiado'
  const text = `${r.stderr}\n${r.stdout}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()
  return redact(text, secrets).split('\n').filter(Boolean).slice(-3).join(' · ').slice(0, 300) || `código ${r.code}`
}

/** Parses JSON a CLI printed, tolerating log lines before it. */
export function parseJsonOutput(text: string): any {
  const t = text.trim()
  try {
    return JSON.parse(t)
  } catch {
    const start = t.search(/[[{]/)
    if (start < 0) throw new Error('La respuesta no es JSON')
    return JSON.parse(t.slice(start))
  }
}
