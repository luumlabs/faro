import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { openAppendNoFollow, writeFileReplacing } from './safe-write.ts'

/**
 * What every update helper carries in its command line (`sh -c <script> faro-update-helper`): a pid file is believed
 * only for a process that says so, since after a crash or a reboot that pid may belong to anything else.
 */
export const HELPER_TAG = 'faro-update-helper'

/**
 * Starts an update helper (update-core.ts installHelperScript, rollbackHelperScript) detached, outside every box,
 * from memory: `sh -c` with its text, never a script file in the data folder, where boxed code may write and where sh
 * would read it as it goes, so what ran would be whatever the file said by then. What it says goes to `log`, opened
 * here as a plain file (never through a link); its pid goes to `pidFile` the same way, and the helper removes it.
 */
export function spawnHelper(script: string, o: { log: string; pidFile?: string }): ChildProcess {
  let log: number | 'ignore' = 'ignore'
  try {
    mkdirSync(dirname(o.log), { recursive: true })
    log = openAppendNoFollow(o.log, 0o644)
  } catch {
    // The update goes on without its log.
  }
  let child: ChildProcess
  try {
    child = spawn('/bin/sh', ['-c', script, HELPER_TAG], { detached: true, stdio: ['ignore', 'ignore', log] })
  } finally {
    if (typeof log === 'number') closeSync(log)
  }
  if (o.pidFile && child.pid) writeFileReplacing(o.pidFile, `${child.pid}\n`)
  return child
}
