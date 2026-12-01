import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'
import { placeIdentity, samePlace } from '../../shared/app-place.ts'

/*
 * Whether the packaged app's files are still the ones it was built with. assemble-mac.sh writes the SHA-256 of every
 * file under the folders of Resources that Faro runs or shows (the server, the page, the native helpers, the Proton
 * Pass extension, the Node that runs the server) into integrity.json inside app.asar. Electron checks app.asar itself
 * against Info.plist (the asar integrity fuses) and Info.plist is sealed by the code signature, so the list cannot be
 * rewritten without breaking those. main.ts compares before the server starts or the page loads: a file changed,
 * missing or added since the build means something rewrote Faro on disk, and Faro does not run it. This is detection
 * only: it decides nothing about what Faro may do once it runs.
 *
 * No Electron import: the tests and the release tool use the same code. Inside Electron, main.ts hands in
 * original-fs, so a file named *.asar under these folders is read as the file it is, as at build time.
 */

type Fs = typeof nodeFs

/** Inside app.asar, next to main.cjs. */
export const MANIFEST_NAME = 'integrity.json'
/**
 * The folders of Resources whose files are code or pages Faro loads. Node and npm add ~0.1 s to the ~0.3 s the rest
 * takes (410 MB in all, measured on the built app), so they are checked too.
 */
export const CHECKED_DIRS: readonly string[] = ['server', 'ui', 'proton-pass', 'bin', 'native', 'node', 'LockedUse']
/** `Faro --faro-self-check`: checks the files, prints {ok, mismatches} and exits, touching nothing else. */
export const SELF_CHECK_ARG = '--faro-self-check'
/**
 * What a version to publish always carries in Resources (release-tool.mjs verify). A build made on a Mac without one
 * of them could still be signed, notarized and published, and every copy that updated to it would lose what it does:
 * Cua Driver (bin/cua-driver), above all, is what types and clicks in apps in the background and shows a window of
 * a locked Mac, and prepare.sh leaves it out without failing.
 */
export const RELEASE_REQUIRED: readonly string[] = ['bin/macctl', 'bin/cua-driver', 'bin/faro-tsnet', 'bin/faro-voice', 'bin/faro-auth', 'bin/faro-pdftext', 'node/bin/node']

export interface IntegrityManifest {
  format: 1
  /** The folders listed, relative to Resources. */
  dirs: string[]
  /** Path relative to Resources ('/'-separated) → SHA-256 of the file, or `link:<target>` for a symlink. */
  files: Record<string, string>
}

export interface IntegrityResult {
  ok: boolean
  /** Paths relative to Resources that changed, are missing or were added (sorted). */
  mismatches: string[]
}

/** Only this exact form: the packaged app refuses every other switch (launch-guard.ts). */
export function isSelfCheck(argv: readonly string[]): boolean {
  return argv.length === 2 && argv[1] === SELF_CHECK_ARG
}

type Entry = { rel: string; kind: 'file' | 'link' | 'other' }

// Finder writes these when someone browses the package; nothing loads them. Only Finder's file: a folder or a link by
// that name is listed like any other (a plugin folder named .DS_Store would be loaded as one).
const ignored = (d: { name: string; isFile(): boolean }) => d.name === '.DS_Store' && d.isFile()
// A file that became a symlink between listing and reading fails to open instead of being followed.
const READ_FLAGS = nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW
const CHUNK = 1 << 20

function kindOf(d: { isFile(): boolean; isSymbolicLink(): boolean }): Entry['kind'] {
  return d.isFile() ? 'file' : d.isSymbolicLink() ? 'link' : 'other'
}

/**
 * A folder that went away between listing the one that holds it and reading it (a bundle being moved to the Trash and
 * emptied): its files are simply not there, and count as missing like any other. Any other error still fails the
 * whole listing.
 */
const gone = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT'

/** Every file and symlink under `dirs`, relative to `root`. Links are listed, never followed. */
function listSync(fs: Fs, root: string, dirs: readonly string[]): Entry[] {
  const out: Entry[] = []
  const walk = (rel: string) => {
    let dirents: nodeFs.Dirent[]
    try {
      dirents = fs.readdirSync(join(root, rel), { withFileTypes: true })
    } catch (e) {
      if (gone(e)) return
      throw e
    }
    for (const d of dirents) {
      if (ignored(d)) continue
      const child = `${rel}/${d.name}`
      if (d.isDirectory()) walk(child)
      else out.push({ rel: child, kind: kindOf(d) })
    }
  }
  for (const dir of dirs) {
    let st: nodeFs.Stats
    try {
      st = fs.lstatSync(join(root, dir))
    } catch {
      continue
    }
    if (st.isDirectory()) walk(dir)
    else out.push({ rel: dir, kind: kindOf(st) })
  }
  return out
}

async function list(fs: Fs, root: string, dirs: readonly string[]): Promise<Entry[]> {
  const out: Entry[] = []
  const walk = async (rel: string): Promise<void> => {
    const subdirs: Promise<void>[] = []
    let dirents: nodeFs.Dirent[]
    try {
      dirents = await fs.promises.readdir(join(root, rel), { withFileTypes: true })
    } catch (e) {
      if (gone(e)) return
      throw e
    }
    for (const d of dirents) {
      if (ignored(d)) continue
      const child = `${rel}/${d.name}`
      if (d.isDirectory()) subdirs.push(walk(child))
      else out.push({ rel: child, kind: kindOf(d) })
    }
    await Promise.all(subdirs)
  }
  await Promise.all(
    dirs.map(async (dir) => {
      const st = await fs.promises.lstat(join(root, dir)).catch(() => undefined)
      if (!st) return
      if (st.isDirectory()) await walk(dir)
      else out.push({ rel: dir, kind: kindOf(st) })
    }),
  )
  return out
}

function digestSync(fs: Fs, root: string, e: Entry, buf: Buffer): string {
  const path = join(root, e.rel)
  if (e.kind === 'link') return `link:${fs.readlinkSync(path)}`
  if (e.kind === 'other') return 'other'
  const fd = fs.openSync(path, READ_FLAGS)
  try {
    const hash = createHash('sha256')
    let n = 0
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n))
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

async function digest(fs: Fs, root: string, e: Entry, buf: Buffer): Promise<string> {
  const path = join(root, e.rel)
  if (e.kind === 'link') return `link:${await fs.promises.readlink(path)}`
  if (e.kind === 'other') return 'other'
  const fh = await fs.promises.open(path, READ_FLAGS)
  try {
    const hash = createHash('sha256')
    let n = 0
    while ((n = (await fh.read(buf, 0, buf.length, null)).bytesRead) > 0) hash.update(buf.subarray(0, n))
    return hash.digest('hex')
  } finally {
    await fh.close()
  }
}

/** The manifest of `root` (Resources) as it is now. Run by assemble-mac.sh after the code inside is signed. */
export function buildManifest(root: string, dirs: readonly string[] = CHECKED_DIRS, fs: Fs = nodeFs): IntegrityManifest {
  const buf = Buffer.allocUnsafe(CHUNK)
  const entries = listSync(fs, root, dirs).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const files: Record<string, string> = {}
  for (const e of entries) files[e.rel] = digestSync(fs, root, e, buf)
  return { format: 1, dirs: [...dirs], files }
}

function parse(text: unknown): IntegrityManifest | undefined {
  try {
    const m = JSON.parse(String(text))
    const ok =
      m?.format === 1 &&
      Array.isArray(m.dirs) &&
      m.dirs.length > 0 &&
      m.dirs.every((d: unknown) => typeof d === 'string' && d && !d.includes('/') && d !== '.' && d !== '..') &&
      m.files &&
      typeof m.files === 'object' &&
      Object.keys(m.files).length > 0 &&
      Object.values(m.files).every((v) => typeof v === 'string')
    return ok ? (m as IntegrityManifest) : undefined
  } catch {
    return undefined
  }
}

/** Which of RELEASE_REQUIRED a list (the text of integrity.json) lacks; all of them when it cannot be read. */
export function missingFromRelease(manifestText: unknown): string[] {
  const m = parse(manifestText)
  return RELEASE_REQUIRED.filter((p) => !m || !Object.hasOwn(m.files, p))
}

/** What differs before hashing: added paths, and the ones still to compare. */
function plan(m: IntegrityManifest, entries: Entry[]) {
  const mismatches: string[] = []
  const toHash: Entry[] = []
  const seen = new Set<string>()
  for (const e of entries) {
    seen.add(e.rel)
    if (Object.hasOwn(m.files, e.rel)) toHash.push(e)
    else mismatches.push(e.rel)
  }
  for (const rel of Object.keys(m.files)) if (!seen.has(rel)) mismatches.push(rel)
  return { mismatches, toHash }
}

const result = (mismatches: string[]): IntegrityResult => ({ ok: mismatches.length === 0, mismatches: [...new Set(mismatches)].sort() })

/**
 * Compares `root` with the manifest's text (undefined when it could not be read). Never throws: anything unreadable
 * is a mismatch. Synchronous for the self-check, which must finish before Electron goes on starting.
 */
export function verifyManifestSync(root: string, manifestText: unknown, fs: Fs = nodeFs): IntegrityResult {
  const m = parse(manifestText)
  if (!m) return result([MANIFEST_NAME])
  let entries: Entry[]
  try {
    entries = listSync(fs, root, m.dirs)
  } catch {
    return result([...m.dirs])
  }
  const { mismatches, toHash } = plan(m, entries)
  const buf = Buffer.allocUnsafe(CHUNK)
  for (const e of toHash) {
    let d: string | undefined
    try {
      d = digestSync(fs, root, e, buf)
    } catch {}
    if (d !== m.files[e.rel]) mismatches.push(e.rel)
  }
  return result(mismatches)
}

/** The same, without blocking: listing in parallel, then a few files read and hashed at a time. */
export async function verifyManifest(root: string, manifestText: unknown, fs: Fs = nodeFs, parallel = 8): Promise<IntegrityResult> {
  const m = parse(manifestText)
  if (!m) return result([MANIFEST_NAME])
  let entries: Entry[]
  try {
    entries = await list(fs, root, m.dirs)
  } catch {
    return result([...m.dirs])
  }
  const { mismatches, toHash } = plan(m, entries)
  let next = 0
  const worker = async () => {
    const buf = Buffer.allocUnsafe(CHUNK)
    while (next < toHash.length) {
      const e = toHash[next++]!
      const d = await digest(fs, root, e, buf).catch(() => undefined)
      if (d !== m.files[e.rel]) mismatches.push(e.rel)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker))
  return result(mismatches)
}

/**
 * Which folders were Faro's bundle when it opened: the real path and the device and inode of Resources, of Contents and
 * of the .app itself. Writing in place under Resources makes an event for the watch; swapping the whole .app (or
 * Contents) for another copy by renames does not, and from then on the path Faro launches its helpers from names the
 * other copy. `same()` is true only while all three are still the very folders recorded (cheap: three stats). If
 * nothing could be recorded it stays true: the manifest check is then all there is.
 */
export function recordPlace(resources: string, fs: Fs = nodeFs): { same(): boolean; record(): { resources: string; identity: string[] } | undefined } {
  let recorded: string[] | undefined
  try {
    recorded = placeIdentity(resources, fs)
  } catch {}
  return {
    same() {
      return !recorded || samePlace(recorded, resources, fs)
    },
    /** What the server checks before it launches a helper (shared/app-place.ts); nothing when nothing could be recorded. */
    record() {
      return recorded && { resources, identity: [...recorded] }
    },
  }
}

/** Where the running app was opened from (main.ts: process.resourcesPath and process.execPath). */
export interface AppPlace {
  /** Its Contents/Resources folder. */
  resources: string
  /** Its executable, Contents/MacOS/Faro. */
  exec: string
}

/**
 * Whether a mismatch is the app as a whole having left the place it was opened from — she dragged Faro.app to another
 * folder, an installer moved it, it went to the Trash — rather than its files changing there: its Resources folder is
 * gone; or its executable is gone and every path that differs is simply missing (nothing added, nothing rewritten), as
 * while a bundle in the Trash is still being emptied. Nothing can load from a place that is gone and what already runs
 * keeps running, so it is not a change to refuse. Only «not there» counts as gone: any other error reads as present.
 */
export async function appLeft(place: AppPlace, r: IntegrityResult, fs: Fs = nodeFs): Promise<boolean> {
  const missing = (path: string) =>
    fs.promises.lstat(path).then(
      () => false,
      (e: NodeJS.ErrnoException) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR',
    )
  if (await missing(place.resources)) return true
  if (r.ok || !(await missing(place.exec))) return false
  for (const rel of r.mismatches) if (!(await missing(join(place.resources, rel)))) return false
  return true
}

/** How `FilesWatch` hears that the app left its place (`appLeft`) instead of its files changing. */
export interface WhenGone {
  /** Whether this mismatch is the app gone from its place. */
  test(r: IntegrityResult): Promise<boolean>
  /** Once each time it is found gone (main.ts writes it in the log; Faro keeps running). */
  seen(r: IntegrityResult): void
}

/**
 * The check at start, then Resources watched for as long as Faro runs (FSEvents; reading files makes no event, so
 * checking does not wake the watch). A change there is checked at once, and what Faro is about to load from it again
 * waits for that answer (`idle`, `settled`). `checkNow` checks whatever the watch saw, for a server or a page about
 * to load again. A mismatch is checked once more before it counts (a read that failed for a moment is not a change);
 * then `refuse` gets it, once (main.ts: the same outcome as at start). Nothing else here changes what Faro does.
 *
 * Unless the app as a whole left its place (`whenGone`, `appLeft`): then nothing is refused and what runs keeps
 * running; only loading from there again waits (`gone`, and `settled`/`checkNow` answer false) until the files are
 * back as they were built, or something else turns up there, which is checked like any change. (FSEvents says nothing
 * when the folder watched is moved or deleted as a whole, measured: the check before the next load is what notices.)
 */
export class FilesWatch {
  private readonly check: () => Promise<IntegrityResult>
  private readonly refuse: (r: IntegrityResult) => void
  private readonly whenGone?: WhenGone
  /** A burst of writes comes as several events: one check after them. */
  private readonly settleMs: number
  private watchers: nodeFs.FSWatcher[] = []
  private pending?: Promise<boolean>
  private again = false
  private state: 'intact' | 'gone' | 'changed' = 'intact'

  constructor(check: () => Promise<IntegrityResult>, refuse: (r: IntegrityResult) => void, settleMs = 100, whenGone?: WhenGone) {
    this.check = check
    this.refuse = refuse
    this.settleMs = settleMs
    this.whenGone = whenGone
  }

  /** Checks the folders listed under `root` now, and watches them from before that check begins. */
  start(root: string, fs: Fs = nodeFs): void {
    try {
      // One watch on the folder that holds them: an FSEvents stream starts a moment after fs.watch returns, and each
      // new watch restarts the stream of those already started (libuv), losing what changes meanwhile. Nothing is
      // filtered out: after dropped events FSEvents names only a parent folder, and nothing else there changes.
      const w = fs.watch(root, { recursive: true }, () => this.changed())
      // A watch that breaks is a change too.
      w.on('error', () => this.changed())
      this.watchers.push(w)
    } catch {
      // Not watched: the checks before a server or a page loads again still run.
    }
    this.changed(0)
  }

  /** Something outside the watch's sight changed (the app swapped by renames): check now, as for any change. */
  changedNow(): void {
    this.changed(0)
  }

  /** No check pending and none failed: a load may go ahead at once. */
  get idle(): boolean {
    return this.state === 'intact' && !this.pending
  }

  /** The last check found the app gone from where it was opened (`appLeft`), not its files changed. */
  get gone(): boolean {
    return this.state === 'gone'
  }

  /** Whether the files are still Faro's, once every change seen so far has been checked. */
  settled(): Promise<boolean> {
    return this.pending ?? Promise.resolve(this.state === 'intact')
  }

  /** A check now, whatever the watch saw. Never rejects. */
  async checkNow(): Promise<boolean> {
    if (this.state !== 'changed') await this.verdict()
    return this.state === 'intact'
  }

  /**
   * What a load does with a check's answer (`settled`, `checkNow`): `load` when the files are Faro's; `moved` when the
   * app left the place it was opened from, so that Faro says why nothing loads instead of leaving a window blank;
   * nothing after a refusal (`refuse` already said so, and Faro is closing).
   */
  follow(ok: boolean, load: () => void, moved: () => void): void {
    if (ok) load()
    else if (this.gone) moved()
  }

  /** `load` once every change seen so far is checked (at once when `idle`), or else as `follow` says. */
  afterSettled(load: () => void, moved: () => void): void {
    if (this.idle) load()
    else void this.settled().then((ok) => this.follow(ok, load, moved))
  }

  close(): void {
    for (const w of this.watchers) w.close()
    this.watchers = []
  }

  private changed(delay = this.settleMs): void {
    if (this.state === 'changed') return
    if (this.pending) {
      this.again = true
      return
    }
    this.pending = this.run(delay).finally(() => (this.pending = undefined))
  }

  private async run(delay: number): Promise<boolean> {
    do {
      await new Promise((r) => setTimeout(r, delay))
      // What changes from here on is after this check began: it gets one of its own.
      this.again = false
      await this.verdict()
      delay = this.settleMs
    } while (this.again && this.state !== 'changed')
    return this.state === 'intact'
  }

  private async verdict(): Promise<void> {
    const once = () => this.check().catch((): IntegrityResult => ({ ok: false, mismatches: [MANIFEST_NAME] }))
    let r = await once()
    if (!r.ok) {
      await new Promise((res) => setTimeout(res, this.settleMs))
      r = await once()
    }
    const gone = !r.ok && this.whenGone ? await this.whenGone.test(r).catch(() => false) : false
    if (this.state === 'changed') return
    if (r.ok) {
      this.state = 'intact'
      return
    }
    if (gone) {
      if (this.state === 'gone') return
      this.state = 'gone'
      this.whenGone!.seen(r)
      return
    }
    this.state = 'changed'
    this.close()
    this.refuse(r)
  }
}
