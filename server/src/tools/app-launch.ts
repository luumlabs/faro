import { appInPlace } from '../../../shared/app-place.ts'
import { say } from '../i18n/index.ts'
import { UserError } from '../util.ts'

/*
 * The check that Faro.app is still the folders it was opened from, right before the server launches a program that lives
 * inside it: the voice and PDF helpers, the bundled Node (the dictation worker, plugins, local connectors, Actual) and
 * whatever else is run from Resources. macctl has its own (tools/computer.ts) and the desktop checks before the programs
 * it launches itself (desktop/src/place-guard.ts); all of them ask the same record (shared/app-place.ts). A program that
 * is not inside Faro.app is not asked about, and without the desktop's record (development, tests) nothing is checked.
 * A mismatch is told to the desktop (`place:changed`, which refuses as for its own check) and the program is not started.
 */

/** Faro.app is not the folders it was opened from: another copy was put in its place. */
export class AppSwapped extends UserError {
  constructor() {
    super(say('computer.appCambiada'), 503)
  }
}

/** Throws AppSwapped unless `program` may be launched now. */
export function guardLaunch(program: string): void {
  if (!appInPlace(program)) throw new AppSwapped()
}
