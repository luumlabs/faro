import { lstat, readdir, realpath, rm, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { agentPartitionDirs } from './cookie-crypt.ts'
import { readPlainFile, readPlainPieces, writeFileReplacing } from './safe-write.ts'

/*
 * Until 1 December 2026 Finances ran Actual Budget on this Mac (http://127.0.0.1:<its port>), and its web client keeps
 * her whole budget in the browser's storage of wherever it was opened. Finances are gone; once, at a start without
 * them, what it left goes:
 *
 *  - Its window of Faro's own kept a partition of its own, `persist:faro-actual` (<data>/Partitions/faro-actual):
 *    Chromium empties it, then its folder goes (forgetActualView).
 *  - The agents could open it too, in their own profiles (`persist:agent-*`, `persist:faro-agent`), the one exception
 *    their browser made for this Mac. That exception is gone, so whatever an origin of this Mac (127.0.0.1, localhost,
 *    [::1]) left in an agent's profile is Actual's: Chromium clears those origins there, and nothing else of the
 *    profile (forgetActualInAgents).
 *
 * Each part has a marker of its own in the data folder and is tried again at the next start until it is done; the
 * agents' part remembers each profile it finished, and gives up on one that was started three times without finishing
 * (and says so once). Nothing here holds the main process: every read and removal is asynchronous, a store is read a
 * piece at a time, and the agents' part never makes the start wait more than its patience. Only inside the data folder
 * as the disk has it: a `Partitions` that leads anywhere else is left alone, no link is followed, and a link where
 * Actual's folder was goes as a link, never what it points to.
 *
 * No Electron here: main.ts passes Electron's session.fromPartition; the tests, a stand-in (forget-actual.test.ts).
 */

export const ACTUAL_PARTITION = 'persist:faro-actual'
/** In the data folder once the partition is emptied and its folder gone. */
export const FORGOTTEN_MARKER = 'actual-view-forgotten'
/** In the data folder once no agent's profile keeps anything of an origin of this Mac. */
export const AGENTS_MARKER = 'actual-agents-forgotten'
/** While the agents' part is under way: the profiles done, the starts each one was begun in, the ones given up. */
export const AGENTS_PROGRESS = 'actual-agents-progress.json'
/** A profile begun in this many starts without finishing is given up on. */
export const AGENTS_TRIES = 3
/** How long Chromium's emptying of Actual's partition is waited for: the folder goes either way. */
const CLEAR_PATIENCE_MS = 15_000
/** How long the agents' part may hold the start (their browser waits for it); what is left, the next start does. */
const AGENTS_PATIENCE_MS = 30_000

export interface ForgetActualOptions {
  /** Electron's userData (paths.data()). */
  dataDir: string
  fromPartition: (partition: string) => { clearStorageData(): Promise<void> }
  log?: (m: string) => void
  patienceMs?: number
}

/**
 * `forgotten`: emptied and its folder removed. `nothing`: it was never there. `already`: done at an earlier start.
 * `swept`: done earlier, and what Chromium wrote back into the folder is removed now. `outside`: emptied, but its
 * folder is not inside the data folder and stays. `failed`: tried again at the next start.
 */
export type ForgetActualResult = 'forgotten' | 'nothing' | 'already' | 'swept' | 'outside' | 'failed'

const missing = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
/** What is at `path` itself (a link as a link), or undefined when nothing is. */
const stat = (path: string) => lstat(path).catch((e: unknown) => (missing(e) ? undefined : Promise.reject(e)))

/** `inner` is `outer` or inside it. */
function within(outer: string, inner: string): boolean {
  const rel = relative(outer, inner)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** <data>/Partitions as the disk has it, and whether it is inside the data folder; undefined when there is none. */
async function partitionsFolder(dataDir: string): Promise<{ path: string; inside: boolean } | undefined> {
  try {
    const root = await realpath(dataDir)
    const path = await realpath(join(dataDir, 'Partitions'))
    return { path, inside: within(root, path) }
  } catch (e) {
    if (missing(e)) return undefined
    throw e
  }
}

/** The partition's folder as the disk has it, if it is there, and whether it is inside the data folder. */
async function locate(dataDir: string): Promise<{ folder: string; inside: boolean } | 'absent'> {
  const parent = await partitionsFolder(dataDir)
  if (!parent) return 'absent'
  const folder = join(parent.path, 'faro-actual')
  if (!(await stat(folder))) return 'absent'
  return { folder, inside: parent.inside }
}

/** Removes the folder, found again right before: it may have changed while Chromium emptied the partition. */
async function remove(dataDir: string): Promise<'gone' | 'absent' | 'outside'> {
  const where = await locate(dataDir)
  if (where === 'absent') return 'absent'
  if (!where.inside) return 'outside'
  if ((await stat(where.folder))?.isSymbolicLink()) await unlink(where.folder)
  else await rm(where.folder, { recursive: true, force: true })
  return 'gone'
}

const logger = (log?: (m: string) => void) => (m: string) => {
  try {
    log?.(m)
  } catch {}
}

/** Waits `ms`, or less if `signal` says so; never keeps the process alive. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal?.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true })
  })
}

/** Gives the rest of the main process its turn. */
const turn = () => new Promise<void>((done) => setImmediate(done))

export async function forgetActualView(o: ForgetActualOptions): Promise<ForgetActualResult> {
  const log = logger(o.log)
  try {
    const marker = join(o.dataDir, FORGOTTEN_MARKER)
    const where = await locate(o.dataDir)
    if (await stat(marker)) return where !== 'absent' && (await remove(o.dataDir)) === 'gone' ? 'swept' : 'already'
    let result: ForgetActualResult = 'nothing'
    if (where !== 'absent') {
      // Chromium empties what it keeps for the partition (storage, cookies, caches), for as long as it takes or the
      // patience lasts; then the folder goes.
      const waited = new AbortController()
      const cleared = Promise.resolve()
        .then(() => o.fromPartition(ACTUAL_PARTITION).clearStorageData())
        .catch((e) => log(`${ACTUAL_PARTITION}: clearStorageData ${(e as Error)?.message ?? e}`))
      await Promise.race([cleared, sleep(o.patienceMs ?? CLEAR_PATIENCE_MS, waited.signal)])
      waited.abort()
      result = (await remove(o.dataDir)) === 'outside' ? 'outside' : 'forgotten'
      if (result === 'outside') log(`${ACTUAL_PARTITION}: emptied; its folder is outside ${o.dataDir} and stays`)
    }
    writeFileReplacing(marker, `${new Date().toISOString()}\n`)
    return result
  } catch (e) {
    log(`${ACTUAL_PARTITION}: ${(e as Error)?.message ?? e}`)
    return 'failed'
  }
}

// ── What Actual left in the agents' profiles ──────────────────────────────────────────────────────────────────────

/** What an origin keeps in a profile, cleared by origin. The HTTP cache of those origins goes with them (clearData). */
export const LOOPBACK_STORAGES = ['cookies', 'filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage'] as const

/** As much of Electron's Session as this needs. */
export interface AgentProfileSession {
  clearStorageData(options: { origin: string; storages: (typeof LOOPBACK_STORAGES)[number][] }): Promise<void>
  clearData(options: { dataTypes: 'cache'[]; origins: string[] }): Promise<void>
}

export interface ForgetActualInAgentsOptions {
  /** Electron's userData (paths.data()). */
  dataDir: string
  fromPartition: (partition: string) => AgentProfileSession
  log?: (m: string) => void
  /** How long the start may wait for it (30 s): what is left then, the next start does. */
  patienceMs?: number
}

/**
 * `forgotten`: origins of this Mac were cleared in some agent's profile. `nothing`: no profile left had any.
 * `already`: done at an earlier start. `outside`: `Partitions` is not inside the data folder, left alone. `failed`: a
 * profile failed, tried again at the next start. `unfinished`: the patience ran out; the next start goes on.
 */
export type ForgetAgentsResult = 'forgotten' | 'nothing' | 'already' | 'outside' | 'failed' | 'unfinished'

/** An origin of this Mac as storage keys and addresses write it: scheme://host[:port]. */
const AS_URL = /(?<![A-Za-z0-9+.-])(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(?![\w.:-])/g
/** The same as Chromium names an origin's folders and records (IndexedDB, File System): scheme_host_port. */
const AS_ID = /(?<![A-Za-z0-9+.-])(https?)_(127\.0\.0\.1|localhost|\[(?:__|::)1\])_(\d{1,5})(?!\d)/g
/** The hosts of this Mac a cookie can be for (cookies carry no port). */
const COOKIE_HOSTS = ['127.0.0.1', 'localhost', '[::1]']
/** A store bigger than this is not read: these are small databases and logs. */
const MAX_STORE_BYTES = 64 * 1024 * 1024
/** A store is read and searched this much at a time, so the main process is never held for long. */
const PIECE_BYTES = 1024 * 1024
/** What each piece carries over from the one before it: longer than any origin, so none is cut in two. */
const OVERLAP = 256

function origin(scheme: string, host: string, port: string | undefined): string | undefined {
  const h = host.replace(/^\[(?:__|::)1\]$/, '[::1]')
  const n = port === undefined ? 0 : Number(port)
  if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined
  const usual = n === 0 || (scheme === 'http' && n === 80) || (scheme === 'https' && n === 443)
  return `${scheme}://${h}${usual ? '' : `:${n}`}`
}

/** `base/parts…` when each step is a folder and none a link; else undefined. */
async function folder(base: string, ...parts: string[]): Promise<string | undefined> {
  let path = base
  for (const part of parts) {
    path = join(path, part)
    if (!(await stat(path))?.isDirectory()) return undefined
  }
  return path
}

/** What a folder holds (a link inside it stays a link), or nothing. */
async function entries(dir: string | undefined) {
  return dir ? readdir(dir, { withFileTypes: true }) : []
}

/** Feeds a store's text to `see` a piece at a time (never a link nor a pipe; nothing if too big), with a turn for the rest between pieces. */
async function readStore(file: string | undefined, see: (text: string) => void, signal?: AbortSignal) {
  if (!file) return
  let tail = ''
  for await (const piece of readPlainPieces(file, PIECE_BYTES, MAX_STORE_BYTES)) {
    signal?.throwIfAborted()
    const text = tail + piece.toString('latin1')
    see(text)
    tail = text.slice(-OVERLAP)
    await turn()
  }
}

/**
 * The origins of this Mac that left anything in a profile's folder, read where Chromium keeps storage by origin
 * (measured on Electron 45): the names of IndexedDB's folders; the keys of Local Storage, Session Storage, service
 * workers, the origins' file systems, Cache Storage's indexes and the quota database; and the hosts of its cookies.
 * Only those stores are read, each a small database or log, and no link is followed on the way.
 */
export async function loopbackOrigins(profile: string, signal?: AbortSignal): Promise<string[]> {
  const found = new Set<string>()
  const scan = (text: string) => {
    for (const re of [AS_URL, AS_ID]) {
      for (const m of text.matchAll(re)) {
        const o = origin(m[1]!, m[2]!, m[3])
        if (o) found.add(o)
      }
    }
  }
  scan((await entries(await folder(profile, 'IndexedDB'))).map((e) => e.name).join('\n'))
  const files = async (...parts: string[]) => {
    const dir = await folder(profile, ...parts)
    return (await entries(dir)).filter((e) => e.isFile()).map((e) => join(dir!, e.name))
  }
  const webStorage = await folder(profile, 'WebStorage')
  const cacheStorage = await folder(profile, 'Service Worker', 'CacheStorage')
  const stores = [
    ...(await files('Local Storage', 'leveldb')),
    ...(await files('Session Storage')),
    ...(await files('Service Worker', 'Database')),
    ...(await files('File System', 'Origins')),
    ...['QuotaManager', 'QuotaManager-journal'].flatMap((f) => [join(profile, f), webStorage && join(webStorage, f)]),
    ...(await entries(cacheStorage)).filter((e) => e.isDirectory()).map((e) => join(cacheStorage!, e.name, 'index.txt')),
  ]
  for (const file of stores) await readStore(file, scan, signal)
  // A cookie names its host and no port: the origin without one stands for all of them.
  const hosts = new Set([...found].map((o) => new URL(o).hostname))
  const network = await folder(profile, 'Network')
  const named = new Set<string>()
  for (const file of ['Cookies', 'Cookies-journal'].flatMap((f) => [join(profile, f), network && join(network, f)])) {
    await readStore(file, (text) => COOKIE_HOSTS.forEach((h) => text.includes(h) && named.add(h)), signal)
  }
  for (const host of COOKIE_HOSTS) if (named.has(host) && !hosts.has(host)) found.add(`http://${host}`)
  return [...found].sort()
}

interface Progress {
  done: string[]
  tries: Record<string, number>
  gaveUp: string[]
}

/** What earlier starts got through; a damaged or foreign file reads as nothing done. */
function readProgress(file: string): Progress {
  try {
    const p = JSON.parse(readPlainFile(file) ?? '') as Partial<Progress>
    const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    const tries = Object.fromEntries(Object.entries(p.tries ?? {}).filter(([, n]) => Number.isInteger(n) && (n as number) > 0)) as Record<string, number>
    return { done: names(p.done), tries, gaveUp: names(p.gaveUp) }
  } catch {
    return { done: [], tries: {}, gaveUp: [] }
  }
}

export async function forgetActualInAgents(o: ForgetActualInAgentsOptions): Promise<ForgetAgentsResult> {
  const stop = new AbortController()
  try {
    return await Promise.race([forgetInAgents(o, stop.signal), sleep(o.patienceMs ?? AGENTS_PATIENCE_MS, stop.signal).then(() => 'unfinished' as const)])
  } finally {
    // Whatever is still under way stops at its next step; the next start goes on from what was saved.
    stop.abort()
  }
}

async function forgetInAgents(o: ForgetActualInAgentsOptions, signal: AbortSignal): Promise<ForgetAgentsResult> {
  const log = logger(o.log)
  try {
    const marker = join(o.dataDir, AGENTS_MARKER)
    const progressFile = join(o.dataDir, AGENTS_PROGRESS)
    if (await stat(marker)) return 'already'
    const partitions = await partitionsFolder(o.dataDir)
    let result: ForgetAgentsResult = 'nothing'
    if (partitions && !partitions.inside) {
      log(`agents' profiles: Partitions is outside ${o.dataDir}, left alone`)
      result = 'outside'
    } else if (partitions) {
      const progress = readProgress(progressFile)
      const save = () => writeFileReplacing(progressFile, `${JSON.stringify(progress)}\n`)
      const profiles: string[] = []
      for (const dir of agentPartitionDirs(await readdir(partitions.path))) if ((await stat(join(partitions.path, dir)))?.isDirectory()) profiles.push(dir)
      let failed = false
      for (const dir of profiles) {
        if (progress.done.includes(dir) || progress.gaveUp.includes(dir)) continue
        if ((progress.tries[dir] ?? 0) >= AGENTS_TRIES) {
          // Begun that many times and never finished (it failed, or held the start too long): given up, and said once.
          progress.gaveUp.push(dir)
          save()
          log(`${dir}: given up after ${AGENTS_TRIES} starts`)
          continue
        }
        if (signal.aborted) return 'unfinished'
        // Counted as it begins: a profile whose clearing never ends is given up all the same.
        progress.tries[dir] = (progress.tries[dir] ?? 0) + 1
        save()
        try {
          const origins = await loopbackOrigins(join(partitions.path, dir), signal)
          if (origins.length) {
            signal.throwIfAborted()
            const ses = o.fromPartition(`persist:${dir}`)
            for (const origin of origins) await ses.clearStorageData({ origin, storages: [...LOOPBACK_STORAGES] })
            await ses.clearData({ dataTypes: ['cache'], origins })
            result = 'forgotten'
            log(`${dir}: cleared ${origins.length} origin(s) of this Mac`)
          }
          progress.done.push(dir)
          save()
        } catch (e) {
          if (signal.aborted) return 'unfinished'
          failed = true
          log(`${dir}: ${(e as Error)?.message ?? e}`)
        }
        await turn()
      }
      if (failed) return 'failed'
    }
    writeFileReplacing(marker, `${new Date().toISOString()}\n`)
    await rm(progressFile, { force: true }).catch(() => undefined)
    return result
  } catch (e) {
    if (signal.aborted) return 'unfinished'
    log(`agents' profiles: ${(e as Error)?.message ?? e}`)
    return 'failed'
  }
}
