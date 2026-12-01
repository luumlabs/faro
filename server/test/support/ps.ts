import { spawn, spawnSync } from 'node:child_process'
import { waitFor } from './wait.ts'

/** What a process was started with, read the way any process of this user can (ps -E goes through KERN_PROCARGS2). */
export const startedWith = (pid: number): string => spawnSync('/bin/ps', ['-E', '-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout ?? ''

/** What the control process runs: ps listing it means it has started (before that, ps shows its parent's arguments). */
export const CONTROL = 'setTimeout(() => {}, 20000)'

/**
 * Whether ps shows on this Mac the environment a process was started with, asked of a control process that carries
 * `name=marker`. False only when ps lists the control with its own arguments and without that environment. A control
 * ps never lists fails, naming what it waited for: a loaded Mac does not turn the test that needs this into a skip
 * that a green run hides. `read` and `ms` are for the probe's own test.
 */
export async function psShowsEnvironments(name: string, marker: string, read = startedWith, ms = 15_000): Promise<boolean> {
  const control = spawn(process.execPath, ['-e', CONTROL], { env: { PATH: '/usr/bin:/bin', [name]: marker }, stdio: 'ignore' })
  try {
    const shown = await waitFor(() => {
      const s = read(control.pid!)
      return s.includes(CONTROL) && s
    }, { ms, step: 20, what: 'ps to list the control process with its arguments' })
    return shown.includes(marker)
  } finally {
    control.kill()
  }
}
