import { createHash, createPublicKey, verify as edVerify, type KeyObject } from 'node:crypto'
import { execFile } from 'node:child_process'
import { accessSync, constants, createReadStream, createWriteStream, lstatSync, mkdirSync, openSync, readdirSync, rmSync, type WriteStream } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/*
 * Faro for Mac updates, the parts that do not need Electron (updater.ts wires them; desktop/test and the release
 * tooling use them as they are, through Node's type stripping: keep this file erasable TypeScript with only `node:`
 * imports).
 *
 * Trust comes from two keys, never from where the bytes came from:
 *   1. The release manifest (latest-mac.json: version, build, notes, url, sha256, size, minimum macOS) is signed with
 *      Faro's Ed25519 release key (desktop/scripts/release-tool.mjs; the private half never leaves the owner's Mac).
 *      The app carries the public half and checks the signature BEFORE reading anything in the manifest.
 *   2. The app inside the zip must be signed by the same developer as the running one: `codesign --verify --deep
 *      --strict`, the running app's designated requirement, the same TeamIdentifier and bundle id. No downgrade.
 * Nothing downloaded is opened before both hold.
 */

export const MANIFEST_NAME = 'latest-mac.json'
export const SIGNATURE_NAME = 'latest-mac.json.sig'
/** What the release key signs: this line, then the manifest's exact bytes (so a signature means nothing elsewhere). */
export const MANIFEST_CONTEXT = 'faro-mac-update:v1\n'
export const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_SIGNATURE_BYTES = 1024
/** A Faro.app zip is ~250 MB; anything announced above this is refused outright. */
export const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024

export type UpdateErrorCode =
  | 'private' // the releases repo answered 404/401: private, gone, or not set up yet (shown as «not activated»)
  | 'offline'
  | 'rateLimited'
  | 'http'
  | 'noKey' // this build carries no release public key
  | 'signature' // the manifest's signature does not verify
  | 'manifest' // signed, but not a manifest this app can use
  | 'downgrade'
  | 'system' // needs a newer macOS or another processor
  | 'corrupt' // size or sha256 differ
  | 'verify' // the app inside is not what the manifest says, or its code signature is broken
  | 'signer' // signed by someone else
  | 'unsigned' // the running app is signed ad hoc: no signer to compare with
  | 'disk'
  | 'readOnly'
  | 'translocated'
  | 'install'
  | 'start' // installed, but it did not open; the previous version came back
  | 'dev'
  | 'unknown'

export class UpdateError extends Error {
  code: UpdateErrorCode
  /** Rate limited: when GitHub says to come back (ms since epoch). */
  retryAt?: number
  constructor(code: UpdateErrorCode, message: string, retryAt?: number) {
    super(message)
    this.name = 'UpdateError'
    this.code = code
    if (retryAt) this.retryAt = retryAt
  }
}

/** What a copy whose releases cannot be read says (an anonymous 404/401: private, gone, or not published yet). */
export const NOT_PUBLISHED = 'Las actualizaciones automáticas aún no están activadas en esta copia (no hay versiones publicadas que pueda leer)'

export const isUpdateError = (e: unknown): e is UpdateError => e instanceof Error && e.name === 'UpdateError' && typeof (e as UpdateError).code === 'string'

// ── Versions ────────────────────────────────────────────────────────────────────────────────────────────────

/** «1.2.3», «v1.2», «1.2.3-beta.1» → [1, 2, 3] and the prerelease tag; null if it is not a version. */
export function parseVersion(v: unknown): { core: [number, number, number]; pre: string } | null {
  if (typeof v !== 'string') return null
  const m = /^v?(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim())
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)], pre: m[4] ?? '' } : null
}

/** <0, 0 or >0 as a is older, the same or newer than b. A prerelease is older than its release. Unreadable = equal. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return 0
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  // SemVer 2.0 §11: the tag's dot-separated identifiers one by one, numeric ones as numbers (beta.10 is after beta.2),
  // a numeric one before a text one, text as ASCII; when all they share is equal, the shorter list is older.
  const a1 = x.pre.split('.')
  const b1 = y.pre.split('.')
  for (let i = 0; i < Math.min(a1.length, b1.length); i++) {
    const p = a1[i]!
    const q = b1[i]!
    if (p === q) continue
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1
    if (pn !== qn) return pn ? -1 : 1
    return p < q ? -1 : 1
  }
  return a1.length === b1.length ? 0 : a1.length < b1.length ? -1 : 1
}

export interface Release {
  version: string
  build: number
}

/** Is `candidate` strictly newer than `current`: a higher version, or the same version with a higher build. */
export function isNewer(candidate: Release, current: Release): boolean {
  const c = compareVersions(candidate.version, current.version)
  if (!parseVersion(candidate.version) || !parseVersion(current.version)) return false
  return c > 0 || (c === 0 && candidate.build > current.build)
}

// ── The signed manifest ─────────────────────────────────────────────────────────────────────────────────────

export interface Manifest {
  schema: 1
  product: 'faro-mac'
  bundleId: string
  version: string
  build: number
  notes: string
  /** Where the zip is (https). */
  url: string
  /** The zip's file name (Faro-<version>-mac.zip). */
  name: string
  /** Hex SHA-256 of the zip. */
  sha256: string
  size: number
  minimumSystemVersion: string
  /** Processors the app runs on (`lipo -archs`): ['arm64'], ['arm64', 'x86_64']. */
  arch: string[]
  publishedAt: string
  /**
   * Releases are published somewhere else from now on (owner/name). Signed like the rest, so only Faro's release
   * key can move an installed copy; the copy remembers it and checks there from then on (updater.ts).
   */
  movedTo?: string
  /**
   * The Apple Team ID the release is signed with. A copy built from source with its own certificate carries the same
   * release key and repo but a different team: it can never install this release (stageUpdate says 'signer' after
   * the whole download), so it is told before downloading anything (checkOffer).
   */
  team?: string
}

export const manifestMessage = (bytes: Uint8Array): Buffer => Buffer.concat([Buffer.from(MANIFEST_CONTEXT, 'utf8'), Buffer.from(bytes)])

/** A release public key as the app carries it: base64 of its SPKI DER. Throws if it is not Ed25519. */
export function publicKeyFrom(base64: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(base64.trim(), 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519') throw new UpdateError('noKey', 'La clave de las actualizaciones no es Ed25519')
  return key
}

/**
 * The release public keys a build's faro.updates carries: publicKeys (a rotation) and publicKey, together and
 * deduplicated. The updater, app-package.mjs and release-tool.mjs all read them through this, so the app never
 * carries a key its updater skips (an empty publicKeys used to hide publicKey).
 */
export function carriedKeys(updates: unknown): string[] {
  const u = (updates ?? {}) as { publicKeys?: unknown; publicKey?: unknown }
  const all = [...(Array.isArray(u.publicKeys) ? u.publicKeys : []), u.publicKey]
  return [...new Set(all.filter((k): k is string => typeof k === 'string' && !!k.trim()))]
}

/** The public keys from the app's config (one string, or several for a key rotation); invalid ones are dropped. */
export function publicKeysFrom(value: unknown): KeyObject[] {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const keys: KeyObject[] = []
  for (const k of list) {
    if (typeof k !== 'string' || !k.trim()) continue
    try {
      keys.push(publicKeyFrom(k))
    } catch {}
  }
  return keys
}

/** Lines a .sig may carry (one per release key in a rotation). */
export const MAX_SIGNATURES = 4

/**
 * Checks the manifest's signature with the app's public keys and only then reads it. `signature` is the .sig asset:
 * one line, the base64 of a 64-byte Ed25519 signature over MANIFEST_CONTEXT + the manifest's bytes. During a key
 * rotation it may carry one such line per key (at most MAX_SIGNATURES): it is accepted when any line verifies with any
 * key the app carries, so a copy that only knows the old key and one that knows both accept the same release.
 */
export function verifyManifest(bytes: Uint8Array, signature: string | Uint8Array, keys: readonly KeyObject[]): Manifest {
  if (!keys.length) throw new UpdateError('noKey', 'Este Faro no lleva la clave pública de las actualizaciones')
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new UpdateError('manifest', 'El manifiesto es demasiado grande')
  const text = (typeof signature === 'string' ? signature : Buffer.from(signature).toString('utf8')).trim()
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const sigs = lines.map((l) => (/^[A-Za-z0-9+/]{86}==$/.test(l) ? Buffer.from(l, 'base64') : null))
  if (!sigs.length || sigs.length > MAX_SIGNATURES || sigs.some((s) => !s || s.length !== 64)) throw new UpdateError('signature', 'La firma del manifiesto no tiene el formato esperado')
  const message = manifestMessage(bytes)
  const ok = sigs.some((sig) =>
    keys.some((k) => {
      try {
        return edVerify(null, message, k, sig!)
      } catch {
        return false
      }
    }),
  )
  if (!ok) throw new UpdateError('signature', 'La firma del manifiesto no es de Faro')
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new UpdateError('manifest', 'El manifiesto no es JSON')
  }
  return parseManifest(value)
}

/** Strict shape of a (signed) manifest. */
export function parseManifest(v: unknown): Manifest {
  const bad = (what: string): never => {
    throw new UpdateError('manifest', `Manifiesto no válido: ${what}`)
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('no es un objeto')
  const m = v as Record<string, unknown>
  if (m.schema !== 1) bad('versión de formato desconocida')
  if (m.product !== 'faro-mac') bad('no es de Faro para Mac')
  if (typeof m.bundleId !== 'string' || !/^[A-Za-z0-9.-]{3,200}$/.test(m.bundleId)) bad('bundleId')
  if (!parseVersion(m.version)) bad('version')
  if (!Number.isSafeInteger(m.build) || (m.build as number) < 0) bad('build')
  if (typeof m.notes !== 'string' || m.notes.length > 20_000) bad('notes')
  if (typeof m.url !== 'string' || !/^https:\/\/[^\s]+$/.test(m.url)) bad('url (solo https)')
  if (typeof m.name !== 'string' || !/^[\w.-]{1,200}\.zip$/.test(m.name)) bad('name')
  if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) bad('sha256')
  if (!Number.isSafeInteger(m.size) || (m.size as number) <= 0 || (m.size as number) > MAX_ZIP_BYTES) bad('size')
  if (typeof m.minimumSystemVersion !== 'string' || !parseVersion(m.minimumSystemVersion)) bad('minimumSystemVersion')
  if (!Array.isArray(m.arch) || !m.arch.length || !m.arch.every((a) => typeof a === 'string' && /^[\w.-]{1,24}$/.test(a))) bad('arch')
  if (typeof m.publishedAt !== 'string') bad('publishedAt')
  if (m.movedTo !== undefined && !validRepo(m.movedTo)) bad('movedTo')
  if (m.team !== undefined && (typeof m.team !== 'string' || !/^[A-Z0-9]{10}$/.test(m.team))) bad('team')
  return {
    schema: 1,
    product: 'faro-mac',
    bundleId: m.bundleId as string,
    version: (m.version as string).replace(/^v/, ''),
    build: m.build as number,
    notes: m.notes as string,
    url: m.url as string,
    name: m.name as string,
    sha256: m.sha256 as string,
    size: m.size as number,
    minimumSystemVersion: m.minimumSystemVersion as string,
    arch: m.arch as string[],
    publishedAt: m.publishedAt as string,
    ...(m.movedTo ? { movedTo: m.movedTo as string } : {}),
    ...(m.team ? { team: m.team as string } : {}),
  }
}

export interface Here extends Release {
  bundleId: string
  /** This Mac's macOS («26.1.0»). */
  systemVersion: string
  /** process.arch: 'arm64' | 'x64'. */
  arch: string
  /** The Team ID this copy is signed with, when known (not ad hoc). */
  team?: string
}

const ARCH_ALIASES: Record<string, string[]> = { x64: ['x86_64', 'x64'], arm64: ['arm64'] }

/** Can this Mac take what the manifest offers? Throws why not (an older or equal version is a downgrade). */
export function checkOffer(m: Manifest, here: Here): void {
  if (m.bundleId !== here.bundleId) throw new UpdateError('manifest', `La versión publicada es de otra app (${m.bundleId})`)
  if (!isNewer(m, here)) throw new UpdateError('downgrade', `La ${m.version} (${m.build}) no es más nueva que la ${here.version} (${here.build})`)
  if (compareVersions(here.systemVersion, m.minimumSystemVersion) < 0) throw new UpdateError('system', `La ${m.version} necesita macOS ${m.minimumSystemVersion} o posterior`)
  const names = ARCH_ALIASES[here.arch] ?? [here.arch]
  if (!m.arch.some((a) => names.includes(a))) throw new UpdateError('system', `La ${m.version} no es para este procesador (${m.arch.join(', ')})`)
  // Last: a copy of someone else's build only hears about it for a release it would otherwise be offered.
  if (m.team && here.team && m.team !== here.team) throw new UpdateError('signer', `La ${m.version} la firma otro desarrollador (${m.team} ≠ ${here.team}): esta copia no puede instalarla`)
}

// ── GitHub Releases ─────────────────────────────────────────────────────────────────────────────────────────

/** The subset of fetch the updater needs: Electron's net.fetch in the app, Node's fetch in the tests. */
export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'follow' }) => Promise<Response>

export interface FeedOptions {
  /** owner/name */
  repo: string
  fetch: Fetch
  userAgent: string
  keys: readonly KeyObject[]
  /** https://api.github.com (a local fake in the tests). */
  apiBase?: string
  /** https://github.com */
  webBase?: string
  signal?: AbortSignal
  /** Longest one request may take (REQUEST_MS by default; short in the tests). */
  timeoutMs?: number
}

export interface FeedResult {
  /** null: nothing for the Mac published (no release yet, or the latest one has no manifest). */
  manifest: Manifest | null
  tag?: string
  releaseUrl?: string
  /** The manifest's bytes and its .sig as they were verified (utf8 and the .sig text): the proof of what it announced. */
  signed?: { manifest: string; signature: string }
}

const signedText = (bytes: Uint8Array, sig: Uint8Array | string) => ({ manifest: Buffer.from(bytes).toString('utf8'), signature: typeof sig === 'string' ? sig : Buffer.from(sig).toString('utf8') })

/**
 * source.json in the update state (update-state.ts) says where releases are published from now on, and anything running
 * as her outside a box can write it (in the data folder's updates/, where versions before kept it, a box could too): it
 * is believed only with the signed manifest that announced the move (kept beside the repo name), verified again against
 * the keys this build carries, and only when that manifest names this very repo. Otherwise it is ignored and the repos
 * the build carries are used (a file anything could write otherwise keeps Faro on an old version for good, by naming a
 * repo with no releases).
 */
export function movedSource(file: unknown, keys: readonly KeyObject[]): string | undefined {
  if (!file || typeof file !== 'object') return undefined
  const f = file as { repo?: unknown; manifest?: unknown; signature?: unknown }
  if (!validRepo(f.repo) || typeof f.manifest !== 'string' || typeof f.signature !== 'string') return undefined
  try {
    return verifyManifest(Buffer.from(f.manifest, 'utf8'), f.signature, keys).movedTo === f.repo ? f.repo : undefined
  } catch {
    return undefined
  }
}

export const validRepo = (repo: unknown): repo is string => typeof repo === 'string' && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) && !repo.includes('..')

/**
 * Where releases are looked for, in order: the new home a signed manifest announced, then the repos this build
 * carries. `override` (FARO_UPDATE_REPO) replaces them all and is for development only: in the packaged app whatever
 * started Faro (`launchctl setenv`, `open --env`) could otherwise point it at a repo with no releases and keep it
 * from ever updating, the announced move included (audit 2026-11-10). Nothing false could be installed either way
 * (the manifest's signature), but an old Faro stays old.
 */
export function updateSources(o: { packaged: boolean; override?: string; moved?: unknown; built: readonly unknown[] }): { repos: string[]; overridden: boolean } {
  const override = o.packaged ? undefined : o.override
  if (override) return { repos: [override], overridden: true }
  const built = o.built.filter((r): r is string => validRepo(r))
  return { repos: [...new Set([...(validRepo(o.moved) ? [o.moved] : []), ...built])], overridden: false }
}

function rateLimitReset(res: Response): number | undefined {
  const reset = Number(res.headers.get('x-ratelimit-reset'))
  if (Number.isFinite(reset) && reset > 0) return reset * 1000
  const after = Number(res.headers.get('retry-after'))
  if (Number.isFinite(after) && after > 0) return Date.now() + after * 1000
  return undefined
}

const isRateLimited = (res: Response) => res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))

/** How long one request to GitHub (the answer and its whole body) may take before it is given up as offline. */
export const REQUEST_MS = 30_000

/** A request in flight: its signal (the caller's and the deadline), and the deadline alone to tell which one fired. */
const inFlight = new WeakMap<Response, { signal: AbortSignal; deadline: AbortSignal; caller?: AbortSignal }>()

/** Settles with `p`, or rejects as soon as `signal` aborts: a read or a wait that never answers cannot outlive it. */
function until<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function get(o: FeedOptions, url: string, accept: string): Promise<Response> {
  const deadline = AbortSignal.timeout(o.timeoutMs ?? REQUEST_MS)
  const signal = o.signal ? AbortSignal.any([o.signal, deadline]) : deadline
  try {
    const res = await until(o.fetch(url, { headers: { 'User-Agent': o.userAgent, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' }, signal, redirect: 'follow' }), signal)
    inFlight.set(res, { signal, deadline, caller: o.signal })
    return res
  } catch (e) {
    if (deadline.aborted && !o.signal?.aborted) throw new UpdateError('offline', 'Sin respuesta de GitHub: la petición tardó demasiado')
    if ((e as Error)?.name === 'AbortError') throw e
    throw new UpdateError('offline', `Sin conexión con GitHub: ${(e as Error)?.message ?? e}`)
  }
}

/** A small body (manifest, signature, API JSON), refused past `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) throw new UpdateError('manifest', 'Respuesta demasiado grande')
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const live = inFlight.get(res)
  const parts: Buffer[] = []
  let total = 0
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await (live ? until(reader.read(), live.signal) : reader.read())
    } catch (e) {
      void reader.cancel().catch(() => undefined)
      if (live?.deadline.aborted && !live.caller?.aborted) throw new UpdateError('offline', 'Sin respuesta de GitHub: la respuesta tardó demasiado')
      if (live?.caller?.aborted) throw e
      throw new UpdateError('offline', `Se cortó la respuesta de GitHub: ${(e as Error)?.message ?? e}`)
    }
    const { done, value } = chunk
    if (done) break
    total += value.byteLength
    if (total > max) {
      void reader.cancel().catch(() => undefined)
      throw new UpdateError('manifest', 'Respuesta demasiado grande')
    }
    parts.push(Buffer.from(value))
  }
  return Buffer.concat(parts)
}

async function asset(o: FeedOptions, url: string, max: number): Promise<Buffer> {
  if (!/^https:\/\//.test(url) && !(o.webBase && url.startsWith(o.webBase))) throw new UpdateError('manifest', 'Enlace de descarga no seguro')
  const res = await get(o, url, 'application/octet-stream')
  if (res.status === 404 || res.status === 401) throw new UpdateError('private', NOT_PUBLISHED)
  if (!res.ok) throw new UpdateError('http', `GitHub respondió ${res.status} al descargar ${basename(url)}`)
  return readCapped(res, max)
}

/**
 * The newest published Mac release: GET /repos/{repo}/releases/latest, then its latest-mac.json and .sig through
 * their public browser_download_url, verified with the app's keys. 404/401 → 'private' (a private repo looks
 * exactly like a missing one to an anonymous client; a public repo with no release yet is just «nothing new»).
 * Rate limited → the same files through github.com/{repo}/releases/latest/download/ (not counted by the API).
 */
export async function fetchLatestManifest(o: FeedOptions): Promise<FeedResult> {
  if (!validRepo(o.repo)) throw new UpdateError('private', NOT_PUBLISHED)
  if (!o.keys.length) throw new UpdateError('noKey', 'Este Faro no lleva la clave pública de las actualizaciones')
  const api = (o.apiBase ?? 'https://api.github.com').replace(/\/$/, '')
  const web = (o.webBase ?? 'https://github.com').replace(/\/$/, '')
  const res = await get(o, `${api}/repos/${o.repo}/releases/latest`, 'application/vnd.github+json')

  if (isRateLimited(res)) {
    const retryAt = rateLimitReset(res)
    try {
      const bytes = await asset(o, `${web}/${o.repo}/releases/latest/download/${MANIFEST_NAME}`, MAX_MANIFEST_BYTES)
      const sig = await asset(o, `${web}/${o.repo}/releases/latest/download/${SIGNATURE_NAME}`, MAX_SIGNATURE_BYTES)
      return { manifest: verifyManifest(bytes, sig, o.keys), signed: signedText(bytes, sig) }
    } catch (e) {
      if (isUpdateError(e) && (e.code === 'signature' || e.code === 'manifest' || e.code === 'noKey')) throw e
      throw new UpdateError('rateLimited', 'GitHub pide esperar antes de volver a preguntar', retryAt)
    }
  }
  if (res.status === 404 || res.status === 401) {
    // Is the repo itself visible? Then it simply has no published release.
    const repo = await get(o, `${api}/repos/${o.repo}`, 'application/vnd.github+json')
    if (repo.ok) return { manifest: null }
    if (isRateLimited(repo)) throw new UpdateError('rateLimited', 'GitHub pide esperar antes de volver a preguntar', rateLimitReset(repo))
    throw new UpdateError('private', NOT_PUBLISHED)
  }
  if (!res.ok) throw new UpdateError('http', `GitHub respondió ${res.status}`)

  let release: any
  try {
    release = JSON.parse((await readCapped(res, 2 * 1024 * 1024)).toString('utf8'))
  } catch (e) {
    if (isUpdateError(e)) throw e
    throw new UpdateError('http', 'GitHub devolvió algo que no es JSON')
  }
  if (!release || release.draft || release.prerelease) return { manifest: null }
  const assets: any[] = Array.isArray(release.assets) ? release.assets : []
  const find = (name: string) => assets.find((a) => a && a.name === name && typeof a.browser_download_url === 'string')
  const m = find(MANIFEST_NAME)
  const s = find(SIGNATURE_NAME)
  const tag = typeof release.tag_name === 'string' ? release.tag_name : undefined
  const releaseUrl = typeof release.html_url === 'string' ? release.html_url : undefined
  if (!m || !s) return { manifest: null, tag, releaseUrl }
  const bytes = await asset(o, m.browser_download_url, MAX_MANIFEST_BYTES)
  const sig = await asset(o, s.browser_download_url, MAX_SIGNATURE_BYTES)
  return { manifest: verifyManifest(bytes, sig, o.keys), tag, releaseUrl, signed: signedText(bytes, sig) }
}

/**
 * The first source that answers: each repo in order (a copy's remembered new home, then the ones it was built
 * with). A repo that cannot be read («private») hands over to the next; any other answer (a manifest, nothing new,
 * a bad signature, offline) is final. All unreadable: the first one's error.
 */
export async function fetchFromSources(repos: readonly string[], o: Omit<FeedOptions, 'repo'>): Promise<FeedResult & { repo: string }> {
  const list = [...new Set(repos.filter(validRepo))]
  if (!list.length) throw new UpdateError('private', NOT_PUBLISHED)
  let first: unknown
  for (const repo of list) {
    try {
      return { ...(await fetchLatestManifest({ ...o, repo })), repo }
    } catch (e) {
      if (!(isUpdateError(e) && e.code === 'private')) throw e
      first ??= e
    }
  }
  throw first
}

// ── Download ────────────────────────────────────────────────────────────────────────────────────────────────

export function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })
}

export interface DownloadOptions {
  url: string
  dest: string
  size: number
  sha256: string
  fetch: Fetch
  userAgent: string
  onProgress?: (received: number, total: number) => void
  signal?: AbortSignal
  /** Longest wait for the answer and then for each next chunk before the download is given up (DOWNLOAD_IDLE_MS by default). */
  idleMs?: number
}

/** A download that gets nothing for this long is given up as offline (the retry schedule then takes over). */
export const DOWNLOAD_IDLE_MS = 60_000

/** An abort signal that fires by itself when `touch()` is not called again within `idleMs` (and with the caller's own). */
function idleGuard(caller: AbortSignal | undefined, idleMs: number) {
  const ctl = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let stalled = false
  return {
    signal: caller ? AbortSignal.any([caller, ctl.signal]) : ctl.signal,
    get stalled() {
      return stalled
    },
    touch() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        stalled = true
        ctl.abort()
      }, idleMs)
      timer.unref?.()
    },
    stop() {
      clearTimeout(timer)
    },
  }
}

/** Waits for the stream to take more (or to close, which it does on a failed write), or for `signal` to abort. */
function drained(out: WriteStream, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const clear = () => {
      out.off('drain', ok)
      out.off('close', ok)
      signal.removeEventListener('abort', no)
    }
    const ok = () => (clear(), resolve())
    const no = () => (clear(), reject(signal.reason))
    out.once('drain', ok)
    out.once('close', ok)
    signal.addEventListener('abort', no, { once: true })
  })
}

/**
 * Streams the zip to `dest`, never past the signed size, then checks size and SHA-256 (of what is on disk, read
 * back). On any mismatch the file is deleted and UpdateError('corrupt') thrown. A connection that goes silent
 * (nothing for o.idleMs) ends as 'offline', and a write that fails (disk full) as 'disk', never a hang.
 */
export async function downloadVerified(o: DownloadOptions): Promise<void> {
  const guard = idleGuard(o.signal, o.idleMs ?? DOWNLOAD_IDLE_MS)
  try {
    await download(o, guard)
  } finally {
    guard.stop()
  }
}

async function download(o: DownloadOptions, guard: ReturnType<typeof idleGuard>): Promise<void> {
  if (!/^https:\/\//.test(o.url) && !/^http:\/\/127\.0\.0\.1[:/]/.test(o.url)) throw new UpdateError('manifest', 'Enlace de descarga no seguro')
  const silent = () => new UpdateError('offline', 'La descarga se paró: no llegó nada durante un buen rato')
  let res: Response
  try {
    guard.touch()
    res = await until(o.fetch(o.url, { headers: { 'User-Agent': o.userAgent, Accept: 'application/octet-stream' }, signal: guard.signal, redirect: 'follow' }), guard.signal)
  } catch (e) {
    if (guard.stalled) throw silent()
    if ((e as Error)?.name === 'AbortError') throw e
    throw new UpdateError('offline', `No se pudo descargar: ${(e as Error)?.message ?? e}`)
  }
  if (res.status === 404 || res.status === 401) throw new UpdateError('private', 'No se pudo descargar: el repositorio de versiones es privado')
  if (!res.ok || !res.body) throw new UpdateError('http', `GitHub respondió ${res.status} al descargar`)
  mkdirSync(dirname(o.dest), { recursive: true })
  // The main process writes here outside every box, and boxed code may write in the temporary folder too: whatever
  // was put at this name while the request was on its way (a link to faro.db, say) goes, and the file is made anew,
  // never opened through a link.
  let fd: number
  try {
    rmSync(o.dest, { force: true })
    fd = openSync(o.dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch (e) {
    void res.body.cancel().catch(() => undefined)
    if (isNoSpace(e)) throw new UpdateError('disk', 'No queda espacio en el disco para la descarga')
    throw new UpdateError('disk', `No se pudo guardar la descarga: ${(e as Error)?.message ?? e}`)
  }
  const out = createWriteStream(o.dest, { fd })
  // A failed write (disk full) destroys the stream: it says so here, never through 'drain', which then never comes.
  let writeError: UpdateError | undefined
  const closed = new Promise<void>((resolve, reject) => {
    out.on('close', resolve)
    out.on('error', (e) => {
      writeError ??= isNoSpace(e) ? new UpdateError('disk', 'No queda espacio en el disco para la descarga') : new UpdateError('disk', `No se pudo guardar la descarga: ${(e as Error)?.message ?? e}`)
      reject(e)
    })
  })
  closed.catch(() => undefined)
  const reader = res.body.getReader()
  let received = 0
  let failure: unknown
  try {
    for (;;) {
      const { done, value } = await until(reader.read(), guard.signal)
      guard.touch()
      if (done) break
      received += value.byteLength
      if (received > o.size) throw new UpdateError('corrupt', 'La descarga es más grande de lo anunciado')
      if (writeError) throw writeError
      if (!out.write(value)) {
        await drained(out, guard.signal)
        guard.touch()
      }
      if (writeError || out.destroyed) throw writeError ?? new UpdateError('disk', 'No se pudo guardar la descarga')
      o.onProgress?.(received, o.size)
    }
  } catch (e) {
    failure = guard.stalled && !isUpdateError(e) ? silent() : e
    void reader.cancel().catch(() => undefined)
  }
  guard.stop()
  out.end()
  await closed.catch((e) => (failure ??= writeError ?? e))
  if (failure) {
    rmSync(o.dest, { force: true })
    if ((failure as Error)?.name === 'AbortError' || isUpdateError(failure)) throw failure
    if (isNoSpace(failure)) throw new UpdateError('disk', 'No queda espacio en el disco para la descarga')
    throw new UpdateError('offline', `La descarga se cortó: ${(failure as Error)?.message ?? failure}`)
  }
  if (received !== o.size) {
    rmSync(o.dest, { force: true })
    throw new UpdateError('corrupt', `La descarga quedó incompleta (${received} de ${o.size} bytes)`)
  }
  const sum = await fileSha256(o.dest)
  if (sum !== o.sha256) {
    rmSync(o.dest, { force: true })
    throw new UpdateError('corrupt', 'La descarga no coincide con la versión firmada (SHA-256 distinto)')
  }
}

const isNoSpace = (e: unknown) => /ENOSPC|no space left/i.test(String((e as Error)?.message ?? e) + String((e as NodeJS.ErrnoException)?.code ?? ''))

// ── Staging: unzip and verify the app ───────────────────────────────────────────────────────────────────────

export type Run = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>

/** execFile; rejects with stderr in the message. */
export const run: Run = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${basename(cmd)}: ${String(stderr || err.message).trim().slice(0, 600)}`))
      else resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
  })

export interface Signer {
  identifier?: string
  team?: string
  /** The designated requirement («identifier "…" and anchor apple generic and …»); undefined when ad hoc. */
  requirement?: string
  adhoc: boolean
  /** Signed with the hardened runtime (`flags=0x10000(runtime)`): no injected libraries, no debugger attach. */
  runtime?: boolean
}

/** A code requirement for «this app, signed with a certificate Apple issued to this team». */
export function teamRequirement(bundleId: string, team: string): string {
  if (!/^[A-Za-z0-9.-]{3,200}$/.test(bundleId) || !/^[A-Z0-9]{10}$/.test(team)) throw new UpdateError('signer', 'Firma de la app en uso ilegible')
  return `identifier "${bundleId}" and anchor apple generic and certificate leaf[subject.OU] = "${team}"`
}

/** Who signed an app: `codesign -dv` (identifier, team, ad hoc?) and `codesign -d -r-` (designated requirement). */
export async function signerOf(app: string, exec: Run = run): Promise<Signer> {
  let info = ''
  try {
    const r = await exec('/usr/bin/codesign', ['-dv', '--verbose=2', app])
    info = r.stdout + r.stderr
  } catch {
    return { adhoc: true }
  }
  const field = (name: string) => new RegExp(`^${name}=(.+)$`, 'm').exec(info)?.[1]?.trim()
  const team = field('TeamIdentifier')
  const adhoc = /^Signature=adhoc$/m.test(info) || !team || team === 'not set'
  let requirement: string | undefined
  try {
    const r = await exec('/usr/bin/codesign', ['-d', '-r-', app])
    requirement = /designated => (.+)/.exec(r.stdout + r.stderr)?.[1]?.trim()
  } catch {}
  if (requirement?.startsWith('cdhash')) requirement = undefined
  const flags = /^CodeDirectory .*\bflags=(0x[0-9a-f]+)/im.exec(info)?.[1]
  const runtime = flags !== undefined && (Number.parseInt(flags, 16) & 0x10000) !== 0
  return { identifier: field('Identifier'), team: adhoc ? undefined : team, requirement: adhoc ? undefined : requirement, adhoc: adhoc || !requirement, runtime }
}

async function readPlist(file: string, exec: Run): Promise<Record<string, unknown>> {
  try {
    const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file])
    const v = JSON.parse(stdout)
    if (v && typeof v === 'object') return v
  } catch {}
  throw new UpdateError('verify', 'La app descargada no tiene un Info.plist legible')
}

export interface StageOptions {
  zip: string
  /** Emptied first; next to the app being replaced (same volume: the swap is two renames). */
  stageDir: string
  manifest: Manifest
  /** The running app: its bundle, identity and version. */
  current: Release & { app: string; bundleId: string }
  systemVersion: string
  run?: Run
}

/**
 * Unzips with ditto and verifies the app before anything of it runs: one .app, the bundle id / version / build the
 * signed manifest names, newer than the running one, a macOS this Mac has, a valid code signature, and the same
 * signer as the running app (its designated requirement, TeamIdentifier and identifier). Returns the staged .app.
 */
export async function stageUpdate(o: StageOptions): Promise<string> {
  const exec = o.run ?? run
  const m = o.manifest
  // The running app first: with an ad hoc signature there is no developer to compare with, so nothing is installed.
  const mine = await signerOf(o.current.app, exec)
  if (mine.adhoc || !mine.requirement || !mine.team) throw new UpdateError('unsigned', 'Esta copia de Faro está firmada ad hoc: no hay firma con la que comparar la nueva')
  rmSync(o.stageDir, { recursive: true, force: true })
  mkdirSync(o.stageDir, { recursive: true, mode: 0o700 })
  try {
    await exec('/usr/bin/ditto', ['-x', '-k', o.zip, o.stageDir])
  } catch (e) {
    rmSync(o.stageDir, { recursive: true, force: true })
    if (isNoSpace(e)) throw new UpdateError('disk', 'No queda espacio en el disco para descomprimir la versión nueva')
    throw new UpdateError('corrupt', `No se pudo descomprimir: ${(e as Error).message}`)
  }
  try {
    const entries = readdirSync(o.stageDir).filter((f) => f !== '.DS_Store')
    if (entries.length !== 1 || !entries[0]!.endsWith('.app')) throw new UpdateError('verify', `El zip debe traer solo Faro.app (trae: ${entries.join(', ') || 'nada'})`)
    const app = join(o.stageDir, entries[0]!)
    const st = lstatSync(app)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new UpdateError('verify', 'Lo que trae el zip no es una app')
    const plist = await readPlist(join(app, 'Contents', 'Info.plist'), exec)
    if (plist.CFBundleIdentifier !== o.current.bundleId || plist.CFBundleIdentifier !== m.bundleId) throw new UpdateError('verify', `La app descargada es ${String(plist.CFBundleIdentifier)}, no ${o.current.bundleId}`)
    if (plist.CFBundleShortVersionString !== m.version || String(plist.CFBundleVersion) !== String(m.build)) {
      throw new UpdateError('verify', `La app descargada es la ${String(plist.CFBundleShortVersionString)} (${String(plist.CFBundleVersion)}), no la ${m.version} (${m.build}) firmada`)
    }
    if (!isNewer({ version: String(plist.CFBundleShortVersionString), build: Number(plist.CFBundleVersion) }, o.current)) throw new UpdateError('downgrade', `La ${m.version} no es más nueva que la ${o.current.version}`)
    const minimum = typeof plist.LSMinimumSystemVersion === 'string' ? plist.LSMinimumSystemVersion : ''
    if (minimum && compareVersions(o.systemVersion, minimum) < 0) throw new UpdateError('system', `La ${m.version} necesita macOS ${minimum} o posterior`)
    try {
      await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
    } catch (e) {
      throw new UpdateError('verify', `La firma de la app descargada no es válida: ${(e as Error).message}`)
    }
    const theirs = await signerOf(app, exec)
    if (theirs.adhoc || theirs.team !== mine.team || theirs.identifier !== mine.identifier || theirs.identifier !== o.current.bundleId) {
      throw new UpdateError('signer', `La versión nueva no la firmó el mismo desarrollador (${theirs.team ?? 'sin equipo'} ≠ ${mine.team})`)
    }
    // The same developer: a certificate Apple issued to the same team, for the same app. Not the running app's own
    // designated requirement, which pins its certificate's name («Apple Development: …»): a renewed certificate, one
    // made on another Mac, or Developer ID later must still be accepted (docs/profundidad/05 · U5).
    try {
      await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${teamRequirement(o.current.bundleId, mine.team)}`, app])
    } catch (e) {
      throw new UpdateError('signer', `La versión nueva no cumple el requisito de firma de esta: ${(e as Error).message}`)
    }
    // A hardened copy never updates to one without the hardened runtime (other apps could inject code into it).
    if (mine.runtime && !theirs.runtime) throw new UpdateError('signer', 'La versión nueva no está firmada con el runtime reforzado')
    return app
  } catch (e) {
    rmSync(o.stageDir, { recursive: true, force: true })
    throw e
  }
}

/** A rollback may leave the only build that understands faro.db beside the old app. It is usable only
 * after the same identity/signature checks as an update; no path from the data folder chooses executable code. */
export async function recoverableApp(current: Release & { app: string; bundleId: string }, exec: Run = run): Promise<(Release & { app: string }) | null> {
  const candidate = siblings(current.app).failed
  const stat = lstatSync(candidate, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return null
  const mine = await signerOf(current.app, exec)
  if (mine.adhoc || !mine.team || !mine.requirement || mine.identifier !== current.bundleId) throw new UpdateError('unsigned', 'The running app has no valid signing identity for recovery')
  const plist = await readPlist(join(candidate, 'Contents', 'Info.plist'), exec)
  const release = { version: String(plist.CFBundleShortVersionString), build: Number(plist.CFBundleVersion) }
  if (plist.CFBundleIdentifier !== current.bundleId || !Number.isSafeInteger(release.build) || !isNewer(release, current)) throw new UpdateError('verify', 'The preserved app is not a newer version of this Faro')
  try { await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', candidate]) }
  catch { throw new UpdateError('verify', 'The preserved app signature is invalid') }
  const theirs = await signerOf(candidate, exec)
  if (theirs.adhoc || theirs.team !== mine.team || theirs.identifier !== mine.identifier || (mine.runtime && !theirs.runtime)) throw new UpdateError('signer', 'The preserved app does not match the running identity and signing requirements')
  try { await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${teamRequirement(current.bundleId, mine.team)}`, candidate]) }
  catch { throw new UpdateError('signer', 'The preserved app does not satisfy the Faro signing requirement') }
  return { ...release, app: candidate }
}

// ── Installing: where, and the helper that swaps the app after Faro quits ───────────────────────────────────

/** `/…/Faro.app/Contents/MacOS/Faro` → `/…/Faro.app` (null outside an app bundle). */
export function appBundleOf(execPath: string): string | null {
  const i = execPath.lastIndexOf('.app/Contents/MacOS/')
  return i < 0 ? null : execPath.slice(0, i + 4)
}

/** The working copies, beside the app (same folder: the swap is a rename). Hidden, so Finder does not show them. */
/**
 * Where a release's zip is downloaded, hashed and unzipped from: inside <data>/runtimes, which every box (the terminal's
 * in «Automático» included) can read but never write. In the shared temporary folder a boxed process could swap the zip
 * between the hash and the unzip (or make it a link), and the genuine release would then fail as «verify».
 */
export function updateDownloadDir(dataDir: string): string {
  return join(dataDir, 'runtimes', 'update-download')
}

export function siblings(target: string): { backup: string; stageDir: string; failed: string } {
  const name = basename(target, '.app')
  const dir = dirname(target)
  return { backup: join(dir, `.${name}-previous.app`), stageDir: join(dir, `.${name}-update`), failed: join(dir, `.${name}-failed.app`) }
}

/**
 * What «Faro no pudo arrancar» can offer: going back to the version the running one replaced. `confirmed`: the running
 * version already started well once, so this failure may well not be the update's doing (the offer is then worded
 * neutrally and is not the default button).
 */
export function rollbackFor(j: InstallJournal | null, here: Release, backupExists: boolean): { version: string; confirmed: boolean } | null {
  if (!j?.to || !j.from || j.to.version !== here.version || j.to.build !== here.build || !backupExists) return null
  return { version: j.from.version, confirmed: !!j.confirmedAt }
}

/**
 * Does what a copy installed reads match what was just published? Installed copies ask the repos they carry in order
 * and the first they can read is final, so a release published somewhere else (or behind an older repo that still has
 * releases) is never seen. `found` is that resolution; `repo`: where it was published; `version`: what was published.
 */
export function feedMismatch(o: { repo?: string; found: { repo: string; manifest: Manifest | null }; version?: string; carried: readonly string[] }): string | null {
  const { found } = o
  if (o.repo && found.repo !== o.repo && found.manifest?.movedTo !== o.repo) {
    return `las copias instaladas leen ${found.repo} (entre ${o.carried.join(', ') || 'ninguno'}), no ${o.repo}: no ven lo publicado en ${o.repo}`
  }
  if (o.version && found.manifest && compareVersions(found.manifest.version, o.version) !== 0) {
    return `las copias instaladas ven la ${found.manifest.version} en ${found.repo}, no la ${o.version} recién publicada`
  }
  return null
}

/** install.json in the update state (update-state.ts): the update under way or just done (updater.ts). */
export interface InstallJournal {
  from: Release
  to: Release
  target: string
  backup: string
  stageDir: string
  at: string
  /** When the new version confirmed it started (its backup is kept a while after that). */
  confirmedAt?: string
  /**
   * Written by a version that kept its update state in the data folder's updates/ (update-state.ts
   * adoptLegacyUpdates): the helper of this update, and that version if it comes back, use the files there.
   */
  legacy?: true
}

/**
 * The journal as this app writes it for itself, or null. It sits in the data folder, where boxed code may write, so
 * the folders it names are never believed: they must be exactly the running app's own (siblings()), or the main
 * process could be made to delete any folder (`…/backups/..`) or put any app in Faro's place.
 */
export function trustedJournal(raw: unknown, target: string | null): InstallJournal | null {
  if (!target || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const j = raw as Record<string, unknown>
  const release = (r: unknown): Release | null => {
    const v = r as Record<string, unknown> | null
    return v && typeof v === 'object' && typeof v.version === 'string' && Number.isSafeInteger(v.build) ? { version: v.version, build: v.build as number } : null
  }
  const from = release(j.from)
  const to = release(j.to)
  const own = siblings(target)
  if (!from || !to || j.target !== target || j.backup !== own.backup || j.stageDir !== own.stageDir) return null
  const confirmedAt = typeof j.confirmedAt === 'string' && !Number.isNaN(Date.parse(j.confirmedAt)) ? j.confirmedAt : undefined
  if (j.confirmedAt !== undefined && !confirmedAt) return null
  return { from, to, target, backup: own.backup, stageDir: own.stageDir, at: typeof j.at === 'string' ? j.at : '', ...(confirmedAt ? { confirmedAt } : {}), ...(j.legacy === true ? { legacy: true as const } : {}) }
}

/**
 * Is Faro running from where a download leaves it, instead of from a place of its own? macOS opens an app that
 * is still in Downloads from a temporary read-only copy (a different path each time), and one on a disk image
 * goes away with the image: there it cannot update itself and the helpers macOS knows by path stop matching.
 * Anywhere else (Applications, or a folder she chose) it is left alone: so is a disk she keeps Faro on, an external
 * SSD under /Volumes that she can write to. Under /Volumes only a read-only volume is a disk image (the one place
 * installBlocker also cannot replace the app in); `writable` is how that is looked at, a stand-in in the tests.
 */
export function leftWhereItLanded(bundle: string, home: string, writable: (folder: string) => boolean = canWrite): boolean {
  if (bundle.startsWith('/Volumes/')) return !writable(dirname(bundle))
  return bundle.includes('/AppTranslocation/') || bundle.startsWith(`${home.replace(/\/+$/, '')}/Downloads/`)
}

function canWrite(p: string): boolean {
  try {
    accessSync(p, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Can this app be replaced in place? null = yes. */
export function installBlocker(target: string): 'translocated' | 'readOnly' | null {
  if (target.includes('/AppTranslocation/')) return 'translocated'
  const writable = canWrite
  if (target.startsWith('/Volumes/') && !writable(dirname(target))) return 'translocated'
  if (!writable(dirname(target)) || !writable(target)) return 'readOnly'
  return null
}

export interface HelperOptions {
  /** The app to replace (…/Faro.app). */
  target: string
  /** The verified new app (in stageDir, same volume). */
  staged: string
  stageDir: string
  backup: string
  failedApp: string
  /** The new version writes this file once it has started well (updater.ts → confirmStarted). */
  marker: string
  /** Where a version that did not start is noted (the old one reads it back). */
  failedFile: string
  version: string
  build: number
  /** The running Faro: the helper waits for it to quit. */
  pid: number
  /**
   * Where the helper's pid is while it runs (the new version asks it to go back instead of starting another): written
   * by whoever starts it (update-spawn.ts), removed by the helper when it ends.
   */
  pidFile?: string
  /** The new version writes this file to ask to go back (its startup failed and she chose «Volver a la …»). */
  request?: string
  /** The bundle's executable name (CFBundleExecutable: basename of process.execPath); default: the bundle's name. */
  executable?: string
  /**
   * Faro was keeping the display on («pantalla siempre encendida»): the helper keeps it on while it works, or with
   * Faro quit the screen would go dark at once and the Mac lock before the new version starts.
   */
  holdDisplay?: boolean
  /** How the app is opened (default /usr/bin/open); the tests pass a fake. */
  launcher?: string
  /**
   * Half-second ticks: for Faro to quit, for what runs from the bundle to stop, for the new one to start (confirm),
   * how long it may be gone before it counts as failed, when to start looking, and for a hung one to close.
   */
  ticks?: { quit?: number; settle?: number; start?: number; gone?: number; firstLook?: number; stop?: number }
}

const q = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`

/**
 * Shell functions both helpers share: the log (their stderr, which update-spawn.ts opens on updates.log), a file
 * written without ever opening it through a link (the data folder is writable from boxes: a new file made with
 * noclobber under a name no one can guess, then renamed over the name, which replaces a link instead of following
 * it), and the app's own processes (by their exact executable path).
 */
function shellCommon(): string {
  return `log() { printf '%s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
put() {
  t="$(mktemp -u "$1.XXXXXXXX")" || return 1
  if ( set -C; printf '%s\\n' "$2" > "$t" ) 2>/dev/null && mv -f -h "$t" "$1"; then return 0; fi
  rm -f "$t"; return 1
}
pids() { ps -axo pid=,comm= 2>/dev/null | while read -r p c; do [ "$c" = "$EXEC" ] && echo "$p"; done; }
running() { [ -n "$(pids)" ]; }
inside() { ps -axo comm= 2>/dev/null | grep -Fq -- "$TARGET/Contents/"; }
# Asks it to quit (Faro quits cleanly on SIGTERM), then makes sure.
stop_app() {
  for p in $(pids); do kill -TERM "$p" 2>/dev/null; done
  i=0; while running && [ $i -lt $STOPTICKS ]; do sleep 0.5; i=$((i+1)); done
  for p in $(pids); do kill -KILL "$p" 2>/dev/null; done
  i=0; while running && [ $i -lt 10 ]; do sleep 0.5; i=$((i+1)); done
}
`
}

/**
 * The detached helper (plain /bin/sh): waits for Faro to quit (main.ts's clean quit, which force-exits within
 * seconds), lets what ran from the bundle stop, swaps the app with two renames (the old one kept as the backup),
 * opens the new one and waits for it to say it started. The previous version goes back in place, the failure is
 * noted and it opens again when the new one:
 *   - quits or crashes before confirming («start»);
 *   - asks for it (its server did not start and she chose «Volver a la …» in the dialog: «rollback»);
 *   - is still running without confirming when the time is up (stuck in a dialog, or hung): it is closed first
 *     («hung»; docs/profundidad/05 · U3).
 * Once it confirms, the backup stays beside it for a few days so she can go back from Ajustes (updater.ts drops
 * it later). If anything in the swap fails, the old app is put back first.
 */
export function installHelperScript(o: HelperOptions): string {
  const t = { quit: 240, settle: 30, start: 1200, gone: 10, firstLook: 60, stop: 20, ...o.ticks }
  const launcher = o.launcher ?? '/usr/bin/open'
  const exec = join(o.target, 'Contents', 'MacOS', o.executable ?? basename(o.target, '.app'))
  return `#!/bin/sh
# Faro update helper (desktop/src/update-core.ts → installHelperScript). Runs once, detached, from memory (sh -c):
# there is no copy of it on disk for anything to change while it waits.
TARGET=${q(o.target)}
STAGED=${q(o.staged)}
STAGEDIR=${q(o.stageDir)}
BACKUP=${q(o.backup)}
FAILEDAPP=${q(o.failedApp)}
MARKER=${q(o.marker)}
FAILED=${q(o.failedFile)}
EXEC=${q(exec)}
LAUNCH=${q(launcher)}
PIDFILE=${q(o.pidFile ?? '')}
REQUEST=${q(o.request ?? '')}
VERSION=${q(o.version)}
BUILD=${Math.max(0, Math.floor(o.build))}
OLDPID=${Math.floor(o.pid)}
STOPTICKS=${Math.max(1, Math.floor(t.stop))}
${shellCommon()}cleanup() { [ -z "$PIDFILE" ] || rm -f "$PIDFILE"; }
trap cleanup EXIT
${o.holdDisplay ? '# The display stays on for as long as this helper runs (the new Faro takes over once it starts).\n/usr/bin/caffeinate -d -i -w $$ >/dev/null 2>&1 &\n' : ''}[ -n "$REQUEST" ] && rm -f "$REQUEST"

log "update to $VERSION ($BUILD): waiting for Faro ($OLDPID) to quit"
i=0
while kill -0 "$OLDPID" 2>/dev/null; do
  if [ $i -ge ${t.quit} ]; then log "Faro did not quit; nothing changed"; rm -rf "$STAGEDIR"; exit 1; fi
  sleep 0.5; i=$((i+1))
done
# The server and the tailnet node stop with Faro; give them a moment (renaming under them would be safe anyway).
i=0
while inside && [ $i -lt ${t.settle} ]; do sleep 0.5; i=$((i+1)); done

if [ ! -d "$STAGED" ] || [ ! -d "$TARGET" ]; then log "staged or current app missing; nothing changed"; exit 1; fi
rm -rf "$BACKUP" "$FAILEDAPP"
if ! mv "$TARGET" "$BACKUP"; then
  log "could not move the current app aside; nothing changed"
  rm -rf "$STAGEDIR"; "$LAUNCH" "$TARGET" >/dev/null 2>&1; exit 1
fi
if ! mv "$STAGED" "$TARGET"; then
  log "could not put the new app in place; restoring"
  mv "$BACKUP" "$TARGET"; rm -rf "$STAGEDIR"; "$LAUNCH" "$TARGET" >/dev/null 2>&1; exit 1
fi
rm -rf "$STAGEDIR"
rm -f "$MARKER"
log "swapped; opening $VERSION"
"$LAUNCH" "$TARGET" >/dev/null 2>&1

# It has started once it writes the marker. Not running for a few seconds in a row (after a first look) = it failed.
i=0; gone=0; asked=0
while [ $i -lt ${t.start} ]; do
  if [ -f "$MARKER" ]; then log "Faro $VERSION started; the previous version stays beside it for a few days"; exit 0; fi
  if [ -n "$REQUEST" ] && [ -f "$REQUEST" ]; then asked=1; break; fi
  if [ $i -ge ${t.firstLook} ]; then
    if running; then gone=0; else gone=$((gone+1)); fi
    [ $gone -ge ${t.gone} ] && break
  fi
  sleep 0.5; i=$((i+1))
done
if [ -f "$MARKER" ]; then log "Faro $VERSION started; the previous version stays beside it for a few days"; exit 0; fi
if [ $asked -eq 1 ]; then
  REASON=rollback; log "Faro $VERSION asked to go back"; stop_app
elif [ $gone -ge ${t.gone} ]; then
  REASON=start; log "Faro $VERSION did not start; going back"
else
  REASON=hung; log "Faro $VERSION is running but never confirmed; closing it and going back"; stop_app
fi
if running; then log "Faro $VERSION would not close; keeping it"; exit 1; fi
[ -d "$BACKUP" ] || { log "no backup to go back to"; exit 1; }
if mv "$TARGET" "$FAILEDAPP" && mv "$BACKUP" "$TARGET"; then
  # Keep the newer app: it may already have migrated the data before failing to confirm.
  mkdir -p "$(dirname "$FAILED")"
  put "$FAILED" "$(printf '{"version":"%s","build":%s,"reason":"%s","at":"%s"}' "$VERSION" "$BUILD" "$REASON" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" || log "could not note the failure"
  log "previous version restored"
  "$LAUNCH" "$TARGET" >/dev/null 2>&1
else
  [ -d "$TARGET" ] || mv "$FAILEDAPP" "$TARGET"
  log "could not restore the previous version"
fi
exit 0
`
}

export interface RollbackOptions {
  target: string
  /** The previous version, kept beside it since the update. */
  backup: string
  failedApp: string
  failedFile: string
  /** install.json in the update state: gone once the previous version is back. */
  journal: string
  /** The version being left (noted as failed so it is not offered again on its own). */
  version: string
  build: number
  pid: number
  executable?: string
  launcher?: string
  ticks?: { quit?: number; settle?: number; stop?: number }
}

/**
 * «Volver a la versión anterior» (Ajustes, or the dialog when no install helper is around any more): once Faro
 * quits, the backup goes back in place, the version left is noted («rollback», never offered again on its own)
 * and the previous one opens. Nothing is touched if there is no backup.
 */
export function rollbackHelperScript(o: RollbackOptions): string {
  const t = { quit: 240, settle: 30, stop: 20, ...o.ticks }
  const exec = join(o.target, 'Contents', 'MacOS', o.executable ?? basename(o.target, '.app'))
  return `#!/bin/sh
# Faro rollback helper (desktop/src/update-core.ts → rollbackHelperScript). Runs once, detached, from memory (sh -c).
TARGET=${q(o.target)}
BACKUP=${q(o.backup)}
FAILEDAPP=${q(o.failedApp)}
FAILED=${q(o.failedFile)}
JOURNAL=${q(o.journal)}
EXEC=${q(exec)}
LAUNCH=${q(o.launcher ?? '/usr/bin/open')}
VERSION=${q(o.version)}
BUILD=${Math.max(0, Math.floor(o.build))}
OLDPID=${Math.floor(o.pid)}
STOPTICKS=${Math.max(1, Math.floor(t.stop))}
${shellCommon()}
log "going back from $VERSION ($BUILD): waiting for Faro ($OLDPID) to quit"
i=0
while kill -0 "$OLDPID" 2>/dev/null; do
  if [ $i -ge ${t.quit} ]; then log "Faro did not quit; nothing changed"; exit 1; fi
  sleep 0.5; i=$((i+1))
done
i=0
while inside && [ $i -lt ${t.settle} ]; do sleep 0.5; i=$((i+1)); done
running && stop_app
if [ ! -d "$BACKUP" ]; then log "no previous version to go back to"; "$LAUNCH" "$TARGET" >/dev/null 2>&1; exit 1; fi
rm -rf "$FAILEDAPP"
if mv "$TARGET" "$FAILEDAPP" && mv "$BACKUP" "$TARGET"; then
  # Keep the newer app: it may already have migrated the data before failing to confirm.
  mkdir -p "$(dirname "$FAILED")"
  put "$FAILED" "$(printf '{"version":"%s","build":%s,"reason":"rollback","at":"%s"}' "$VERSION" "$BUILD" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" || log "could not note the version left"
  rm -f "$JOURNAL"
  log "previous version restored"
else
  [ -d "$TARGET" ] || mv "$FAILEDAPP" "$TARGET"
  log "could not restore the previous version"
fi
"$LAUNCH" "$TARGET" >/dev/null 2>&1
exit 0
`
}


/** A user-selected recovery after NewerDatabase. The verified newer bundle replaces the old one; the old
 * bundle remains beside it. No database file is opened, restored, moved or removed, and there is no automatic
 * rollback timer to send the person around the same migration/rollback loop again. */
export function recoveryHelperScript(o: { target: string; candidate: string; backup: string; pid: number; executable?: string; launcher?: string; ticks?: { quit?: number; settle?: number } }): string {
  const ticks = { quit: 240, settle: 30, ...o.ticks }
  return `#!/bin/sh
TARGET=${q(o.target)}
CANDIDATE=${q(o.candidate)}
BACKUP=${q(o.backup)}
EXEC=${q(join(o.target, 'Contents', 'MacOS', o.executable ?? basename(o.target, '.app')))}
LAUNCH=${q(o.launcher ?? '/usr/bin/open')}
OLDPID=${Math.floor(o.pid)}
${shellCommon()}
i=0
while kill -0 "$OLDPID" 2>/dev/null; do
  [ $i -lt ${ticks.quit} ] || { log "Faro did not quit; recovery left both apps in place"; exit 1; }
  sleep 0.5; i=$((i+1))
done
i=0
while inside && [ $i -lt ${ticks.settle} ]; do sleep 0.5; i=$((i+1)); done
if [ ! -d "$CANDIDATE" ] || [ -L "$CANDIDATE" ] || [ ! -d "$TARGET" ] || [ -L "$TARGET" ]; then
  log "recovery app missing or replaced by a link; nothing changed"; exit 1
fi
rm -rf "$BACKUP"
if ! mv "$TARGET" "$BACKUP"; then log "could not preserve current app; nothing changed"; exit 1; fi
if ! mv "$CANDIDATE" "$TARGET"; then
  mv "$BACKUP" "$TARGET"; log "could not restore the newer app; current app put back"; exit 1
fi
log "newer app recovered; data left unchanged"
"$LAUNCH" "$TARGET" >/dev/null 2>&1
`
}
