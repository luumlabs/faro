import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readPlainFile, writeFileReplacing } from './safe-write.ts'

/*
 * «Mover a Aplicaciones» (main.ts, movedToApplications) is a modal question that holds the start of Faro until it is
 * answered: no server, no tailnet node, no window. So it is asked only when someone is there to answer it, and an
 * «Ahora no» is kept for the version it was said to — the next version may ask again, a relaunch never does. A Faro
 * that opens with nobody at the Mac (the supervisor after a crash, a login item after a power cut) must start.
 *
 * No Electron here: the desktop tests drive it.
 */

const FILE = 'move-declined.json'

/** The version she said «Ahora no» to, if any. A pipe, a link or a damaged file reads as «never answered». */
function declinedVersion(dataDir: string): string | undefined {
  try {
    const v = JSON.parse(readPlainFile(join(dataDir, FILE)) ?? '')?.version
    return typeof v === 'string' ? v : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether to ask now. `supervised`: the «stay running» marker was there when Faro opened (stay-running.ts), which
 * only a Faro that was running and not quit on purpose leaves, so this launch is a relaunch by the supervisor or the
 * login item and no one asked for it.
 */
export function shouldAskToMove(o: { dataDir: string; version: string; supervised: boolean }): boolean {
  return !o.supervised && declinedVersion(o.dataDir) !== o.version
}

/** «Ahora no»: not asked again until another version. Never throws (a read-only folder only means it is asked again). */
export function rememberNotNow(dataDir: string, version: string) {
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileReplacing(join(dataDir, FILE), `${JSON.stringify({ version })}\n`, 0o644)
  } catch {}
}
