import { randomBytes, type KeyObject } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { commandOf } from './server-files.ts'
import { readPlainFile, writeFileReplacing } from './safe-write.ts'
import { HELPER_TAG } from './update-spawn.ts'
import { movedSource, trustedJournal, type InstallJournal, type Release } from './update-core.ts'

/*
 * Where Faro for Mac keeps its update state (updater.ts): the update under way (install.json), a version that failed
 * (failed.json), where releases moved (source.json), and what the update helper and the new version tell each other
 * (helper.pid, rollback-request, started-<version>-<build>). It is in <data>/runtimes/updates, which every box (the
 * terminal's in «Automático» included) can read but never write (server/src/tools/seatbelt.ts faroClosed). In the data
 * folder itself, where versions before kept it (updates/), a command left running there could ask a waiting helper to
 * go back, tell it the new version had started when it had not (so nothing went back), or keep a version from being
 * announced (audit 2 A082). No Electron here: the tests use it as is.
 */

export const updateStateDir = (dataDir: string) => join(dataDir, 'runtimes', 'updates')

/** Where versions before kept it, writable from the boxes: read once with care, then removed (adoptLegacyUpdates). */
export const legacyUpdateDir = (dataDir: string) => join(dataDir, 'updates')

export interface UpdateFiles {
  dir: string
  journal: string
  failed: string
  source: string
  pid: string
  request: string
  marker: (r: Release) => string
}

export function updateFiles(dir: string): UpdateFiles {
  return {
    dir,
    journal: join(dir, 'install.json'),
    failed: join(dir, 'failed.json'),
    source: join(dir, 'source.json'),
    pid: join(dir, 'helper.pid'),
    request: join(dir, 'rollback-request'),
    marker: (r) => join(dir, `started-${r.version}-${r.build}`),
  }
}

/**
 * The files the helper of an update looks at (its marker, a request to go back, its pid) and where the version it goes
 * back to reads its failure note: those it was started with. The update that brought this version from one that kept
 * them in updates/ (`legacy`) has its helper waiting there.
 */
export function helperFiles(dataDir: string, j: InstallJournal | null): UpdateFiles {
  return updateFiles(j?.legacy ? legacyUpdateDir(dataDir) : updateStateDir(dataDir))
}

const parse = (text: string | undefined): unknown => {
  try {
    return text === undefined ? null : JSON.parse(text)
  } catch {
    return null
  }
}

const same = (a: Release, b: Release) => a.version === b.version && a.build === b.build

/** Is `pid` a running update helper: a live process whose command line carries HELPER_TAG, not whatever reused the number. */
const runningHelper = (pid: number): boolean => {
  process.kill(pid, 0)
  return !!commandOf(pid)?.includes(HELPER_TAG)
}

/**
 * Does a helper's pid file name a running update helper? A helper killed without running its trap (SIGKILL, a power
 * cut) leaves the file, and after a reboot its pid may belong to any other process: that one is not a helper.
 */
export function helperAlive(pidFile: string, alive = runningHelper): boolean {
  const pid = Number(readPlainFile(pidFile)?.trim())
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    return alive(pid)
  } catch {
    return false
  }
}

/** Removes a helper's pid file that names no running helper (at launch: nothing can be waiting for this version then). */
export function dropStaleHelperPid(pidFile: string, alive?: (pid: number) => boolean): void {
  if (!lstatSync(pidFile, { throwIfNoEntry: false })) return
  if (!helperAlive(pidFile, alive)) rmSync(pidFile, { force: true })
}

/**
 * At launch, an update journal whose new version is not the one running: the helper went back, it never swapped, or she
 * replaced Faro.app by hand (a newer copy dragged over it). The journal and the staging folder go, and with them the
 * hidden backup of the version before (~600 MB), which nothing would ever remove otherwise, unless it may still be
 * needed: this is the version it holds (a rollback that did not finish) or its helper is still waiting. `backup` is the
 * journal's backup folder when it is there (the caller has checked that it is this app's own).
 */
export function retireUpdate(j: InstallJournal, o: { journal: string; backup: string | null; here: Release; helperWaiting: boolean }): { backupRemoved: boolean } {
  rmSync(o.journal, { force: true })
  if (existsSync(j.stageDir)) rmSync(j.stageDir, { recursive: true, force: true })
  const orphan = !!o.backup && !o.helperWaiting && !same(j.from, o.here)
  if (orphan) rmSync(o.backup!, { recursive: true, force: true })
  return { backupRemoved: orphan }
}

/**
 * Once, before anything reads the update state: what a version that kept it in the data folder's updates/ left there.
 * Nothing in that folder is believed as it is, since anything boxed could have written it:
 *   - install.json, only as trustedJournal takes it, and only when it is the update that brought this very version and
 *     is not confirmed yet: its helper, started by the version before with those paths, waits there for this one. It is
 *     kept as `legacy`, so the marker and a request to go back reach that helper (helperFiles).
 *   - source.json, only as movedSource takes it (the signed manifest that announced the move).
 *   - failed.json, helper.pid, rollback-request and started-* are not carried: nothing tells them from forged ones.
 * The folder goes once no helper waits in it (its pid file names no running process), moved first where no box writes,
 * so nothing in it can be swapped for a link while it is removed.
 */
export function adoptLegacyUpdates(o: { dataDir: string; target: string | null; here: Release; keys: readonly KeyObject[]; alive?: (pid: number) => boolean }): void {
  const legacy = legacyUpdateDir(o.dataDir)
  const st = lstatSync(legacy, { throwIfNoEntry: false })
  if (!st) return
  if (!st.isDirectory() || st.isSymbolicLink()) {
    // A link (or anything else) where the folder was: the name goes, never what it points to.
    try {
      unlinkSync(legacy)
    } catch {}
    return
  }
  const old = updateFiles(legacy)
  const now = updateFiles(updateStateDir(o.dataDir))
  mkdirSync(now.dir, { recursive: true })
  const j = trustedJournal(parse(readPlainFile(old.journal)), o.target)
  if (j && !j.confirmedAt && same(j.to, o.here)) {
    // Taken at an earlier start already (and maybe confirmed since): left as it is.
    const mine = trustedJournal(parse(readPlainFile(now.journal)), o.target)
    if (!mine || mine.at !== j.at || !same(mine.from, j.from) || !same(mine.to, j.to)) writeFileReplacing(now.journal, JSON.stringify({ ...j, legacy: true }))
  }
  if (!lstatSync(now.source, { throwIfNoEntry: false })) {
    const s = parse(readPlainFile(old.source)) as Record<string, unknown> | null
    if (s && movedSource(s, o.keys)) writeFileReplacing(now.source, JSON.stringify({ repo: s.repo, from: s.from, at: s.at, manifest: s.manifest, signature: s.signature }))
  }
  if (helperAlive(old.pid, o.alive)) return
  const aside = join(now.dir, `.legacy-${randomBytes(6).toString('hex')}`)
  try {
    renameSync(legacy, aside)
  } catch {
    return
  }
  rmSync(aside, { recursive: true, force: true })
}
