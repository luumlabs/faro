import * as nodeFs from 'node:fs'
import { dirname, sep } from 'node:path'

/*
 * Which folders were Faro's bundle when it opened, and whether they still are: the real path and the device and inode of
 * Resources, of Contents and of the .app itself. Writing in place under Resources makes an event for the files watch;
 * swapping the whole .app (or Contents) for another copy by renames does not, and from then on the path a helper is
 * launched from names the other copy. Cheap: three stats. The desktop records it (desktop/src/integrity.ts,
 * recordPlace) and checks it every few seconds and before its own helpers; it hands the record to the server, which
 * checks it right before each launch of a program that lives inside the bundle (macctl in server/src/tools/computer.ts;
 * the voice and PDF helpers, the bundled Node and the dictation worker through server/src/tools/app-launch.ts).
 * Nothing here decides what Faro may do.
 */

type Fs = Pick<typeof nodeFs, 'statSync' | 'realpathSync'>

/** The three folders from `resources` up, each as `realpath|dev:ino`. Throws if one cannot be read. */
export function placeIdentity(resources: string, fs: Fs = nodeFs): string[] {
  const out: string[] = []
  let dir = resources
  for (let i = 0; i < 3; i++) {
    const st = fs.statSync(dir)
    out.push(`${fs.realpathSync(dir)}|${st.dev}:${st.ino}`)
    dir = dirname(dir)
  }
  return out
}

/** Whether the folders at `resources` are still the very ones recorded. Not readable: not the same. */
export function samePlace(recorded: readonly string[], resources: string, fs: Fs = nodeFs): boolean {
  try {
    const now = placeIdentity(resources, fs)
    return now.length === recorded.length && now.every((v, i) => v === recorded[i])
  } catch {
    return false
  }
}

/** What the desktop handed the server (FARO_APP_PLACE): the Resources folder it opened from and its identity. Null: none, or not one. */
export function recordedPlace(env: Record<string, string | undefined> = process.env): { resources: string; identity: string[] } | null {
  const raw = env.FARO_APP_PLACE
  if (!raw) return null
  let place: { resources?: unknown; identity?: unknown } = {}
  try {
    place = JSON.parse(raw)
  } catch {}
  const identity = Array.isArray(place.identity) && place.identity.every((v) => typeof v === 'string') ? (place.identity as string[]) : []
  // A record that is not one is not trusted: it reads as a place that no longer holds (the same as a mismatch).
  return { resources: typeof place.resources === 'string' ? place.resources : '', identity }
}

/** Whether `file` is inside the bundle recorded (by the path the desktop knows it by, or by its real path). */
export function insideRecordedApp(file: string, record: { resources: string; identity: string[] }, fs: Pick<typeof nodeFs, 'realpathSync'> = nodeFs): boolean {
  const bundles = new Set<string>()
  if (record.resources) bundles.add(dirname(dirname(record.resources)))
  // identity[2] is `realpath|dev:ino` of the .app itself.
  const app = record.identity[2]?.split('|')[0]
  if (app) bundles.add(app)
  let real = file
  try {
    real = fs.realpathSync(file)
  } catch {}
  return [...bundles].some((b) => b.length > 1 && [file, real].some((f) => f === b || f.startsWith(b + sep)))
}

/**
 * Whether Faro.app is still the folders it was opened from, right before a program is launched from it. `file`: the
 * program about to be launched; one that is not inside Faro.app (the system's, her own) is not this check's business.
 * A mismatch is told to the desktop (it refuses as for its own check, `place:changed`) and the program is not started.
 * Without the desktop's record (development, tests) nothing is checked.
 */
export function appInPlace(file?: string, env: Record<string, string | undefined> = process.env, tell: (m: { type: 'place:changed' }) => void = (m) => void process.send?.(m)): boolean {
  const record = recordedPlace(env)
  if (!record) return true
  if (file !== undefined && !insideRecordedApp(file, record)) return true
  if (record.resources && record.identity.length && samePlace(record.identity, record.resources)) return true
  tell({ type: 'place:changed' })
  return false
}
