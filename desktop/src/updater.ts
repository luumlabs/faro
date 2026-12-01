import { updateFailure as asError } from './update-error-text.ts'
import { app, net, powerMonitor } from 'electron'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { paths } from './paths'
import { appendFileNoFollow, readPlainFile, writeFileReplacing } from './safe-write'
import { RENDERER_LOG_MAX, RotatingLog } from './server-files'
import { spawnHelper } from './update-spawn'
import { adoptLegacyUpdates, dropStaleHelperPid, helperAlive, helperFiles, retireUpdate, updateFiles, updateStateDir } from './update-state.ts'
import {
  appBundleOf,
  carriedKeys,
  checkOffer,
  downloadVerified,
  fetchFromSources,
  installBlocker,
  installHelperScript,
  isNewer,
  isUpdateError,
  NOT_PUBLISHED,
  publicKeysFrom,
  rollbackHelperScript,
  recoverableApp,
  recoveryHelperScript,
  siblings,
  signerOf,
  stageUpdate,
  trustedJournal,
  UpdateError,
  updateSources,
  type Fetch,
  type InstallJournal,
  type Manifest,
  movedSource,
  rollbackFor,
  updateDownloadDir,
  type Release,
  type UpdateErrorCode,
} from './update-core'
import { t } from './i18n/index.ts'

/*
 * Faro for Mac keeps itself up to date from GitHub Releases (update-core.ts has the checks; this file runs them).
 *
 *   - Checks 45 s after launch and every 6 h (and on wake, if a check is overdue): the latest release's
 *     latest-mac.json, whose Ed25519 signature is checked with the key this build carries before anything in it is
 *     believed. Automatic checks are quiet: the page announces a new version once (api/updates.ts), errors only
 *     show in Ajustes › Estado.
 *   - «Actualizar ahora»: the zip is downloaded (progress to the page), its size and SHA-256 checked, unzipped next
 *     to the app with ditto and the app verified (code signature, same signer, bundle id, newer version).
 *   - Then a detached helper (/bin/sh) is started and Faro quits through main.ts's clean quit. The helper waits for
 *     it, swaps the app (the old one stays beside it as a backup), opens the new one and waits for it to confirm
 *     (confirmStarted, once its window loads). If it quits, asks to go back, or never confirms (hung, or stuck in
 *     «Faro no pudo arrancar»), it is closed, the backup goes back and the old one reopens.
 *   - Once confirmed, the previous version stays beside it for KEEP_PREVIOUS_MS: Ajustes can go back to it.
 *   - Where releases come from: a new home a signed manifest announced (movedTo, remembered in source.json), then
 *     the repos this build carries (faro.updates.repos), in order (docs/profundidad/05 · U1, U2).
 *   - What it keeps (install.json, failed.json, source.json, and what the helper and the new version tell each other)
 *     is in <data>/runtimes/updates, where no box writes (update-state.ts).
 *
 * Electron's autoUpdater (Squirrel.Mac) is not used: it needs a notarized Developer ID app.
 */

const BUNDLE_ID = 'com.faro.desktop'
const FIRST_CHECK_MS = 45_000
const EVERY_MS = 6 * 60 * 60_000
const RETRY_MS = 30 * 60_000
/** How long the previous version is kept after an update that started well (~600 MB beside the app). */
export const KEEP_PREVIOUS_MS = 72 * 60 * 60_000

export type UpdateStatus = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'verifying' | 'restarting' | 'error'
export type UpdateBlock = 'dev' | 'unsigned' | 'readOnly' | 'translocated' | 'noKey' | 'otherSigner'

export interface UpdateState {
  status: UpdateStatus
  current: Release
  /** Where releases come from (owner/name). */
  repo: string
  /** The newer version on offer (its manifest's signature already checked). */
  available?: { version: string; build: number; notes: string; size: number; publishedAt: string }
  progress?: { received: number; total: number }
  error?: { code: UpdateErrorCode; message: string; version?: string }
  /** Why this copy cannot install by itself (checking still works). */
  blocked?: UpdateBlock
  checkedAt?: string
  /** This launch is a new version: the one it replaced. */
  updatedFrom?: string
  /** This version failed to install or start before: it is not announced again on its own. */
  failedBefore?: boolean
  /** The version this one replaced, still beside it: «Volver a la versión anterior» works until `until`. */
  previous?: { version: string; build: number; until: string }
}

type Journal = InstallJournal

/** install.json, only when the folders it names are this app's own (update-core.ts trustedJournal). */
const readJournal = (): Journal | null => trustedJournal(readJson<unknown>(journalFile()), appBundleOf(process.execPath))

interface Failed {
  version: string
  build: number
  reason: string
  at?: string
}

/** The update state, in <data>/runtimes/updates (update-state.ts); what versions before left in updates/ is taken first. */
const files = () => {
  adoptOnce()
  return updateFiles(updateStateDir(paths.data()))
}
const journalFile = () => files().journal
const failedFile = () => files().failed
/** A new home for releases, announced by a signed manifest (movedTo). */
const sourceFile = () => files().source
/** Where the helper of the update in `j` looks (those of a helper the version before started: update-state.ts). */
const helperOf = (j: Journal | null) => {
  adoptOnce()
  return helperFiles(paths.data(), j)
}
const downloadDir = () => updateDownloadDir(paths.data())
const updatesLog = () => join(paths.data(), 'logs', 'updates.log')

/** A JSON file of the data folder, as a plain file only (a pipe put there would block the main process: safe-write.ts); `inApp`: a file inside the app's own asar, which a plain read cannot open. */
function readJson<T>(file: string, inApp = false): T | null {
  try {
    return JSON.parse((inApp ? readFileSync(file, 'utf8') : readPlainFile(file)) ?? '') as T
  } catch {
    return null
  }
}

/**
 * The data folder is writable from boxes: its files are written beside their name and renamed over it, never through
 * a link put in their place (safe-write.ts). The rename is atomic too: a half-written journal is never read.
 */
function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileReplacing(file, JSON.stringify(value))
}

let ulog: RotatingLog | undefined
function log(line: string) {
  try {
    mkdirSync(join(paths.data(), 'logs'), { recursive: true })
    if (!ulog || ulog.path !== updatesLog()) ulog = new RotatingLog(updatesLog(), RENDERER_LOG_MAX)
    ulog.write(`${new Date().toISOString()} ${line}\n`)
  } catch {}
}

/**
 * The package.json inside the app, which desktop/scripts/app-package.mjs writes from desktop/package.json: "faro": {
 * "build", "updates": { "repos", "repo", "publicKey(s)" } }. The build is this binary's own number (scripts/build-number.sh),
 * given to assemble-mac.sh when it is built: the source carries none. Where to look, in order: FARO_UPDATE_REPO
 * (development), the new home a signed manifest announced, then the build's repos.
 */
function config(): { repo: string; repos: string[]; overridden: boolean; keys: ReturnType<typeof publicKeysFrom>; build: number } {
  const { u, keys, build } = built()
  const moved = movedSource(readJson<unknown>(sourceFile()), keys)
  // FARO_UPDATE_REPO counts in development only (update-core.ts updateSources).
  const { repos, overridden } = updateSources({ packaged: app.isPackaged, override: process.env.FARO_UPDATE_REPO, moved, built: [...(Array.isArray(u.repos) ? u.repos : []), u.repo] })
  return { repo: repos[0] ?? '', repos, overridden, keys, build }
}

/** What the app's package.json carries for updates: its "faro.updates", the release keys, its build number. */
function built(): { u: any; keys: ReturnType<typeof publicKeysFrom>; build: number } {
  const pkg = readJson<any>(join(app.getAppPath(), 'package.json'), true) ?? {}
  const u = pkg?.faro?.updates ?? {}
  return { u, keys: publicKeysFrom(carriedKeys(u)), build: Number.isSafeInteger(pkg?.faro?.build) ? pkg.faro.build : 0 }
}

let adopted = false
/** Once, before anything reads the update state: what versions before left in the data folder's updates/. */
function adoptOnce() {
  if (adopted) return
  adopted = true
  try {
    const { keys, build } = built()
    adoptLegacyUpdates({ dataDir: paths.data(), target: appBundleOf(process.execPath), here: { version: app.getVersion(), build }, keys })
  } catch (e) {
    log(`updates/ of the version before not taken over: ${(e as Error).message}`)
  }
}

const current = (): Release => ({ version: app.getVersion(), build: config().build })
const systemVersion = () => (typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '0.0.0')
const userAgent = () => `Faro/${app.getVersion()} (macOS ${systemVersion()}; ${process.arch})`
// Chromium's network stack (system proxy and certificates), never from the HTTP cache: «latest» must be fresh and a
// 250 MB zip has no business in the cache.
const fetcher: Fetch = (url, init) => net.fetch(url, { ...init, cache: 'no-store' } as RequestInit)
/** Development only: a fake GitHub (FARO_UPDATE_API / FARO_UPDATE_WEB) to try the flow end to end. */
const devBases = () => (app.isPackaged ? {} : { apiBase: process.env.FARO_UPDATE_API || undefined, webBase: process.env.FARO_UPDATE_WEB || undefined })

/** The Team ID this app is signed with (asked of codesign once); undefined: ad hoc, or not a packaged app. */
let myTeam: Promise<string | undefined> | undefined
const runningTeam = (): Promise<string | undefined> =>
  (myTeam ??= (async () => {
    const target = appBundleOf(process.execPath)
    return app.isPackaged && target ? (await signerOf(target)).team : undefined
  })().catch(() => undefined))

let state: UpdateState = { status: 'idle', current: { version: '0.0.0', build: 0 }, repo: '' }
let offer: Manifest | null = null
const listeners = new Set<(s: UpdateState) => void>()
let timer: NodeJS.Timeout | undefined
let lastCheckAt = 0
let checking: Promise<UpdateState> | undefined
/** When the last failed check says to look again (offline, GitHub busy, rate limited); undefined: the usual 6 h. */
let retryAt: number | undefined
let confirmPending: Journal | null = null

function set(patch: Partial<UpdateState>) {
  state = { ...state, ...patch }
  for (const l of listeners) {
    try {
      l(state)
    } catch {}
  }
}

let started = false

export function updateState(): UpdateState {
  // Asked before startUpdater (a page that loads early): at least the right version and repo.
  if (!started) state = { ...state, current: current(), repo: config().repo }
  return state
}

function readFailed(): Failed | null {
  const f = readJson<Failed>(failedFile())
  return f && typeof f.version === 'string' && typeof f.reason === 'string' ? { ...f, build: Number(f.build) || 0 } : null
}

function rememberFailed(m: Manifest, reason: string) {
  try {
    writeJson(failedFile(), { version: m.version, build: m.build, reason, at: new Date().toISOString() })
  } catch {}
}

// ── Checking ───────────────────────────────────────────────────────────────────────────────────────────────

/** Looks for a newer version. `manual`: from Ajustes or the menu (errors replace what was shown). */
export function checkForUpdates(manual = false): Promise<UpdateState> {
  if (state.status === 'downloading' || state.status === 'verifying' || state.status === 'restarting') return Promise.resolve(state)
  checking ??= doCheck(manual).finally(() => (checking = undefined))
  return checking
}

async function doCheck(manual: boolean): Promise<UpdateState> {
  const cfg = config()
  const before = state
  set({ status: 'checking', repo: cfg.repo, current: current() })
  lastCheckAt = Date.now()
  const checkedAt = new Date().toISOString()
  try {
    if (!cfg.keys.length) throw new UpdateError('noKey', t('updater.esteFaroNoLlevaLaClave'))
    if (!cfg.repos.length) throw new UpdateError('private', NOT_PUBLISHED)
    const feed = await fetchFromSources(cfg.repos, { fetch: fetcher, userAgent: userAgent(), keys: cfg.keys, ...devBases() })
    retryAt = undefined
    if (feed.repo !== state.repo) set({ repo: feed.repo })
    const m = feed.manifest
    // Releases move: a signed manifest says where they are published from now on.
    if (m?.movedTo && m.movedTo !== feed.repo && !cfg.overridden && feed.signed) {
      try {
        // With the manifest and its signature that announced it: without them the file is not believed (update-core.ts movedSource).
        writeJson(sourceFile(), { repo: m.movedTo, from: feed.repo, at: new Date().toISOString(), manifest: feed.signed.manifest, signature: feed.signed.signature })
        log(`source: releases move from ${feed.repo} to ${m.movedTo}`)
      } catch {}
    }
    if (!m) {
      offer = null
      set({ status: 'current', available: undefined, error: undefined, failedBefore: undefined, checkedAt })
      return state
    }
    try {
      checkOffer(m, { ...current(), bundleId: BUNDLE_ID, systemVersion: systemVersion(), arch: process.arch, team: m.team ? await runningTeam() : undefined })
    } catch (e) {
      offer = null
      if (isUpdateError(e) && e.code === 'downgrade') {
        set({ status: 'current', available: undefined, error: undefined, failedBefore: undefined, checkedAt })
        return state
      }
      // A copy built from source (its own certificate) reads the owner's release: said once, in plain words, before any download.
      if (isUpdateError(e) && e.code === 'signer') {
        set({ blocked: 'otherSigner' })
        throw Object.assign(new UpdateError('signer', blockText('otherSigner')), { version: m.version })
      }
      throw Object.assign(e as Error, { version: m.version })
    }
    if (state.blocked === 'otherSigner') set({ blocked: blockedNow() })
    offer = m
    const failed = readFailed()
    const failedBefore = !!failed && failed.version === m.version && failed.build === m.build
    log(`check: ${m.version} (${m.build}) available${failedBefore ? ' (failed before)' : ''}`)
    set({ status: 'available', available: { version: m.version, build: m.build, notes: m.notes, size: m.size, publishedAt: m.publishedAt }, error: undefined, failedBefore, checkedAt })
  } catch (e) {
    const error = asError(e, (e as any)?.version)
    log(`check failed: ${error.code} ${String((e as Error)?.message ?? e).slice(0, 1000)}`)
    // A quiet check that fails keeps what was already known (a version on offer stays on offer).
    if (!manual && before.status === 'available' && offer) set({ ...before, checkedAt })
    // Without a verified offer there is nothing to install: no stale card with a button that cannot work.
    else set({ status: 'error', error, checkedAt, ...(offer ? {} : { available: undefined, failedBefore: undefined }) })
    retryAt = isUpdateError(e) && e.code === 'rateLimited' ? (e.retryAt ?? Date.now() + RETRY_MS) : isUpdateError(e) && (e.code === 'offline' || e.code === 'http') ? Date.now() + RETRY_MS : undefined
  }
  return state
}

function schedule(ms: number) {
  clearTimeout(timer)
  timer = setTimeout(() => void tick(), ms)
  timer.unref?.()
}

async function tick() {
  await checkForUpdates(false)
  schedule(retryAt ? Math.min(EVERY_MS, Math.max(60_000, retryAt - Date.now() + 5_000)) : EVERY_MS)
}

// ── Installing ─────────────────────────────────────────────────────────────────────────────────────────────

/** Why this copy cannot replace itself, known without asking codesign; 'unsigned' is added by start(). */
function blockedNow(): UpdateBlock | undefined {
  if (!app.isPackaged) return 'dev'
  if (!config().keys.length) return 'noKey'
  const target = appBundleOf(process.execPath)
  if (!target) return 'dev'
  return installBlocker(target) ?? (state.blocked === 'unsigned' ? 'unsigned' : undefined)
}

/** Said when it is needed, in the language of that moment (the Mac app's language can change while it runs). */
const BLOCK_KEY = {
  dev: 'updater.enDesarrolloNoSeInstalaNada',
  noKey: 'updater.esteFaroNoLlevaLaClaveDeLas',
  unsigned: 'updater.estaCopiaDeFaroEstaFirmadaAd',
  readOnly: 'updater.faroNoPuedeEscribirEnLa',
  translocated: 'updater.macosAbrioFaroDesdeUnaCopia',
  otherSigner: 'updater.laVersionNuevaLaFirmaOtro',
} as const satisfies Record<UpdateBlock, string>
const blockText = (b: UpdateBlock) => t(BLOCK_KEY[b])

/**
 * «Actualizar ahora»: download, verify, hand over to the helper and quit. Resolves with the state (on success,
 * 'restarting': the app quits a moment later). Never throws.
 */
export async function updateNow(): Promise<UpdateState> {
  if (state.status === 'downloading' || state.status === 'verifying' || state.status === 'restarting') return state
  if (!offer) await checkForUpdates(true)
  const m = offer
  if (!m) return state
  const blocked = blockedNow()
  if (blocked) {
    set({ status: 'error', blocked, error: { code: blocked === 'otherSigner' ? 'signer' : blocked, message: blockText(blocked), version: m.version } })
    return state
  }
  const target = appBundleOf(process.execPath)!
  const here = current()
  const dir = downloadDir()
  const zip = join(dir, m.name)
  const { stageDir, backup, failed } = siblings(target)
  let lastEmit = 0
  set({ status: 'downloading', progress: { received: 0, total: m.size }, error: undefined })
  log(`install: downloading ${m.version} (${m.build}) from ${m.url}`)
  try {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    await downloadVerified({
      url: m.url,
      dest: zip,
      size: m.size,
      sha256: m.sha256,
      fetch: fetcher,
      userAgent: userAgent(),
      onProgress: (received, total) => {
        const now = Date.now()
        if (now - lastEmit < 200 && received < total) return
        lastEmit = now
        set({ progress: { received, total } })
      },
    })
    set({ status: 'verifying', progress: undefined })
    const staged = await stageUpdate({ zip, stageDir, manifest: m, current: { app: target, bundleId: BUNDLE_ID, ...here }, systemVersion: systemVersion() })
    rmSync(dir, { recursive: true, force: true })
    startHelper({ target, staged, stageDir, backup, failedApp: failed, from: here, to: { version: m.version, build: m.build } })
    log(`install: ${m.version} verified; quitting to install`)
    set({ status: 'restarting' })
    // A moment for the page to say so, then main.ts's clean quit (the helper waits for it).
    setTimeout(() => app.quit(), 1500)
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    const error = asError(e, m.version)
    log(`install failed: ${error.code} ${String((e as Error)?.message ?? e).slice(0, 1000)}`)
    if (error.code === 'unsigned') set({ blocked: 'unsigned' })
    // A bad download may be the network: it can be tried again. A bad signature or signer is not offered again on its own.
    if (error.code === 'verify' || error.code === 'signer' || error.code === 'install') rememberFailed(m, error.code)
    set({ status: 'error', error, progress: undefined, failedBefore: error.code === 'verify' || error.code === 'signer' || error.code === 'install' || state.failedBefore })
  }
  return state
}

/** Whether Faro holds the display on now (main.ts gives the keep-awake controller's answer). */
let holdingDisplay: () => boolean = () => false
export function displayDuringUpdates(held: () => boolean) {
  holdingDisplay = held
}

function startHelper(o: { target: string; staged: string; stageDir: string; backup: string; failedApp: string; from: Release; to: Release }) {
  try {
    const f = files()
    mkdirSync(f.dir, { recursive: true })
    const journal: Journal = { from: o.from, to: o.to, target: o.target, backup: o.backup, stageDir: o.stageDir, at: new Date().toISOString() }
    writeJson(f.journal, journal)
    rmSync(f.marker(o.to), { force: true })
    // From memory, never a script file in the data folder (update-spawn.ts).
    spawnHelper(
      installHelperScript({
        target: o.target,
        staged: o.staged,
        stageDir: o.stageDir,
        backup: o.backup,
        failedApp: o.failedApp,
        marker: f.marker(o.to),
        failedFile: f.failed,
        version: o.to.version,
        build: o.to.build,
        pid: process.pid,
        pidFile: f.pid,
        request: f.request,
        executable: basename(process.execPath),
        holdDisplay: holdingDisplay(),
      }),
      { log: updatesLog(), pidFile: f.pid },
    ).unref()
  } catch (e) {
    rmSync(journalFile(), { force: true })
    rmSync(o.stageDir, { recursive: true, force: true })
    throw new UpdateError('install', t('updater.noSePudoPrepararLa', { message: (e as Error).message }))
  }
}

// ── After an update ────────────────────────────────────────────────────────────────────────────────────────

const FAILED_TEXT: Record<string, (to: string, here: string) => string> = {
  start: (to, here) => t('updater.laToNoLlegoAAbrirseSiguesCon', { to, here }),
  hung: (to, here) => t('updater.laToSeQuedoSinArrancarYFaro', { to, here }),
  rollback: (to, here) => t('updater.volvisteALaHereLaToNoSe', { here, to }),
}

/** The backup beside the app, when it is ours (hidden, «.Faro-previous.app») and still there as a folder, not a link. */
const backupOf = (j: Journal | null): string | null => {
  if (!j?.backup || !basename(j.backup).startsWith('.') || !j.backup.endsWith('.app')) return null
  const st = lstatSync(j.backup, { throwIfNoEntry: false })
  return st?.isDirectory() ? j.backup : null
}

/** At launch: did we just come from an update (confirm it once healthy), or did the helper have to go back? */
function settle() {
  const here = current()
  const failed = readFailed()
  if (failed && !isNewer(failed, here)) rmSync(failedFile(), { force: true })
  const raw = readJson<unknown>(journalFile())
  const target = appBundleOf(process.execPath)
  const j = trustedJournal(raw, target)
  for (const request of new Set([files().request, helperOf(j).request])) rmSync(request, { force: true })
  // A helper that died without running its trap (SIGKILL, a power cut) leaves its pid file: nothing is waiting for this version then.
  for (const pidFile of new Set([files().pid, helperOf(j).pid])) dropStaleHelperPid(pidFile)
  if (raw && !j) {
    // Not one this app wrote for itself (the folders it names are not its own): nothing in it is acted on.
    rmSync(journalFile(), { force: true })
    log('install.json ignored: it names folders that are not this app\'s own')
  }
  if (!j) {
    // Leftovers of an install that never got to the swap (Faro was quit mid-way): only our own hidden folders.
    if (target && app.isPackaged) {
      const s = siblings(target)
      // settle runs only after the server opened its data: a preserved failed app is no longer needed then.
      for (const p of [s.stageDir, s.failed]) if (existsSync(p)) rmSync(p, { recursive: true, force: true })
    }
    rmSync(downloadDir(), { recursive: true, force: true })
    try {
      const dir = files().dir
      for (const f of readdirSync(dir)) if (f.startsWith('started-')) rmSync(join(dir, f), { force: true })
    } catch {}
    return
  }
  if (j.to.version === here.version && j.to.build === here.build) {
    const backup = backupOf(j)
    if (j.confirmedAt) {
      // An update that started well: its previous version stays a while for «Volver a la versión anterior».
      const until = Date.parse(j.confirmedAt) + KEEP_PREVIOUS_MS
      if (backup && Date.now() < until) state = { ...state, previous: { version: j.from.version, build: j.from.build, until: new Date(until).toISOString() } }
      else {
        if (backup) rmSync(backup, { recursive: true, force: true })
        rmSync(journalFile(), { force: true })
        log(`previous version ${j.from.version} removed`)
      }
      return
    }
    confirmPending = j
    state = { ...state, updatedFrom: j.from.version }
    log(`started as ${here.version} (${here.build}), updated from ${j.from.version}`)
    return
  }
  // The helper went back to this version (the new one did not start, hung, or she asked to), or never swapped.
  // (j.stageDir is this app's own staging folder: trustedJournal checked it.)
  // Or she replaced Faro.app by hand: the backup of the version before is then no use to anyone (retireUpdate).
  if (retireUpdate(j, { journal: journalFile(), backup: backupOf(j), here, helperWaiting: installHelperAlive(j) }).backupRemoved) log(`previous version ${j.from.version} removed: this copy was replaced by hand`)
  const f = readFailed()
  if (f && f.version === j.to.version) {
    const text = (FAILED_TEXT[f.reason] ?? FAILED_TEXT.start!)(j.to.version, here.version)
    state = { ...state, status: 'error', failedBefore: true, error: { code: 'start', message: text, version: j.to.version } }
    log(`the ${j.to.version} did not stay (${f.reason}); back on ${here.version}`)
  }
}

/** main.ts, once the server is up and the window has loaded: this version works. The previous one is kept a while. */
export function confirmStarted() {
  const j = confirmPending
  if (!j) return
  confirmPending = null
  try {
    // Where its helper looks: one the version before started waits in that version's folder.
    const helper = helperOf(j)
    mkdirSync(helper.dir, { recursive: true })
    writeFileReplacing(helper.marker(j.to), new Date().toISOString())
    // That version's journal has done its part: taken once (update-state.ts), never again.
    if (j.legacy) rmSync(helper.journal, { force: true })
    const confirmed: Journal = { ...j, confirmedAt: new Date().toISOString() }
    writeJson(journalFile(), confirmed)
    if (backupOf(confirmed)) set({ previous: { version: j.from.version, build: j.from.build, until: new Date(Date.now() + KEEP_PREVIOUS_MS).toISOString() } })
  } catch {}
}

/**
 * An update whose previous version is still beside it (`confirmed`: the new one already started well once): what
 * «Faro no pudo arrancar» offers to go back to (main.ts). Readable before startUpdater (the server failed before it ran).
 */
export function rollbackOffer(): { version: string; confirmed: boolean } | null {
  const j = readJournal()
  return rollbackFor(j, current(), !!backupOf(j))
}

/** Available before the server or normal updater can start: the preserved app can read newer data. */
export async function failedUpdateOffer(): Promise<Release | null> {
  const target = appBundleOf(process.execPath)
  if (!app.isPackaged || !target) return null
  try { return await recoverableApp({ ...current(), app: target, bundleId: BUNDLE_ID }) }
  catch (error) { log(`preserved app verification failed: ${String(error)}`); return null }
}

/** Reverify the exact version offered before dispatching its helper. The database is never rolled back. */
export async function recoverFailedUpdate(expected: Release): Promise<boolean> {
  const target = appBundleOf(process.execPath)
  if (!app.isPackaged || !target) return false
  try {
    const here = current(), recovered = await recoverableApp({ ...here, app: target, bundleId: BUNDLE_ID })
    if (!recovered || recovered.version !== expected.version || recovered.build !== expected.build) return false
    const side = siblings(target)
    const journal: Journal = { from: here, to: { version: recovered.version, build: recovered.build }, target, backup: side.backup, stageDir: side.stageDir, at: new Date().toISOString() }
    writeJson(journalFile(), journal)
    spawnHelper(recoveryHelperScript({ target, candidate: recovered.app, backup: side.backup, pid: process.pid, executable: basename(process.execPath) }), { log: updatesLog() }).unref()
    set({ status: 'restarting' })
    return true
  } catch (error) { log(`preserved app recovery failed: ${String(error)}`); return false }
}

/** Is the install helper of this update still waiting for this version to confirm? */
const installHelperAlive = (j: Journal) => helperAlive(helperOf(j).pid)

/**
 * «Volver a la versión anterior»: from the dialog when this version cannot start, or from Ajustes while the previous
 * one is kept. The install helper, if it is still waiting, is asked to do it; otherwise a rollback helper is
 * started. Then Faro quits (the caller quits right after, so the helper finds it gone). False: nothing to go back to.
 */
export function rollBack(): boolean {
  const j = readJournal()
  const target = appBundleOf(process.execPath)
  const backup = backupOf(j)
  if (!j || !target || !backup || !app.isPackaged) return false
  const here = current()
  try {
    const helper = helperOf(j)
    mkdirSync(helper.dir, { recursive: true })
    if (!j.confirmedAt && installHelperAlive(j)) {
      writeFileReplacing(helper.request, new Date().toISOString())
      log(`rollback to ${j.from.version} asked of the install helper`)
    } else {
      // The version left is noted where the one it goes back to reads it (that version's own folder, for one before).
      spawnHelper(rollbackHelperScript({ target, backup, failedApp: siblings(target).failed, failedFile: helper.failed, journal: journalFile(), version: here.version, build: here.build, pid: process.pid, executable: basename(process.execPath) }), { log: updatesLog() }).unref()
      log(`rollback to ${j.from.version} started`)
    }
    set({ status: 'restarting' })
    return true
  } catch (e) {
    log(`rollback failed: ${(e as Error).message}`)
    return false
  }
}

// ── Start ──────────────────────────────────────────────────────────────────────────────────────────────────

/** From main.ts once the app is ready. `onChange` gets every state (to the page, the tray). */
export function startUpdater(onChange: (s: UpdateState) => void) {
  if (started) return
  started = true
  listeners.add(onChange)
  const cfg = config()
  state = { ...state, current: current(), repo: cfg.repo }
  try {
    settle()
  } catch (e) {
    log(`settle: ${(e as Error).message}`)
  }
  set({ blocked: blockedNow() })
  // Ad hoc signed copies cannot compare signers: say so before anyone downloads 250 MB.
  const target = appBundleOf(process.execPath)
  if (app.isPackaged && target && !state.blocked)
    void signerOf(target)
      .then((s) => s.adhoc && set({ blocked: 'unsigned' }))
      .catch(() => undefined)
  // In development only «Buscar actualizaciones» checks (no timers against GitHub from every dev run).
  if (!app.isPackaged) return
  schedule(FIRST_CHECK_MS)
  // Timers do not run while the Mac sleeps: on waking, check soon if a check is overdue.
  powerMonitor.on('resume', () => {
    if (Date.now() - lastCheckAt > EVERY_MS) schedule(60_000)
  })
  app.once('before-quit', () => clearTimeout(timer))
}
