import { createHash, randomUUID } from 'node:crypto'
import { spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir, hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { App } from '../app.ts'
import type { CatalogEntry } from './mcp-catalog.ts'
import { bus } from '../bus.ts'
import { id, log, now, parseJson, UserError } from '../util.ts'
import { normalizeDomain } from '../gate/policy.ts'
import { realPath, within } from '../tools/seatbelt.ts'
import { PASS_BRAND } from './vault.ts'
import { baseEnv, exec as defaultExec, failure, type Exec } from '../../mcp/proton/src/cli.ts'
import { normalizeFingerprint, probeStartTls, type CertPin } from '../../mcp/proton/src/pin.ts'
import { PASS_CLI_MAX_BYTES, PassCli, parseAgentToken, passCliSha256, trustedPassDigest, type PassItem, type PassVault } from '../../mcp/proton/src/pass.ts'
import { sealedCopy } from '../../mcp/proton/src/file-hash.ts'
import { DriveCli } from '../../mcp/proton/src/drive.ts'
import { say } from '../i18n/index.ts'
import { proofBody } from '../../../shared/proof.ts'
import type { ProtonKeyProblem, ProtonKeyRequest } from '../../../shared/proton-key.ts'

/*
 * Proton, switched on from Faro without a Terminal. Proton has no public API for Mail, Calendar or Pass, so
 * Faro drives Proton's own apps: Proton Mail Bridge (IMAP/SMTP on this Mac), `pass-cli` and `proton-drive`.
 *
 * Installing is always the person's decision, never automatic, and nothing runs that Faro did not verify:
 *   - CLIs: downloaded from proton.me, checked against the hash pinned below (published by Proton), signature
 *     inspected, smoke-tested, then moved into Faro's runtimes folder. Node downloads carry no quarantine flag,
 *     so Gatekeeper would not look at them: Faro does the checking.
 *   - Bridge: the DMG's SHA-256 is pinned; the app inside must pass `codesign --verify --deep --strict`, be
 *     notarized per `spctl`, and be signed by Proton's Team ID. It is copied to /Applications only after a
 *     second, explicit yes. Bridge updates itself afterwards; Faro does not interfere.
 *
 * She sets it up by talking (tools/proton.ts, `proton_connect`): Faro does each step and stops where only she can
 * go on. Her yes to installing is her own later message in that chat (protonOffer / the tool's check); the one
 * secret she hands over, Bridge's password for mail apps, goes through a private form of the conversation
 * (openProtonKey, saveProtonKey) and never through the chat's text or the model.
 *
 * Secrets: the Proton password and 2FA never touch Faro (they are typed in Bridge or on proton.me). The Bridge
 * password, the pinned Bridge certificate, calendar links (which carry a decryption key) and the Pass agent
 * token live in the Keychain. The connector process gets them from Faro's MCP hub (also Keychain-backed).
 */

// ── Pinned manifest (update together with the hashes Proton publishes) ──────────────────────────────────────

export type Component = 'bridge' | 'pass' | 'drive'
export type Product = 'mail' | 'drive' | 'pass'
export type Arch = 'arm64' | 'x64'

export interface CliAsset {
  url: string
  algo: 'sha256' | 'sha512'
  hash: string
}

export const PROTON_MANIFEST = {
  /** Proton's Apple Team ID, as listed for Proton Mail Bridge. [sin verificar en una Mac real]: confirm with `codesign -dv`. */
  teamId: '2SB5Z68H26',
  bridge: {
    name: 'Proton Mail Bridge',
    /**
     * The app's bundle identifier: what a copy must say it is before it is installed, and what the Mac helper never
     * reads or drives (native/macctl Policy.swift lists the same one). [sin verificar en una Mac real]: confirm with
     * `codesign -dv`.
     */
    bundleId: 'com.protonmail.bridge',
    version: '3.27.1',
    // Same file as https://proton.me/download/bridge/Bridge-Installer.dmg, but versioned so the hash stays valid.
    url: 'https://github.com/ProtonMail/proton-bridge/releases/download/v3.27.1/Bridge-Installer.dmg',
    sha256: '91ef13aad7c6ddac00527e850350583ff88138b07fe46e72bbf0318a217bad4b',
    app: 'Proton Mail Bridge.app',
    maxBytes: 400 * 1024 * 1024,
  },
  pass: {
    name: 'pass-cli',
    version: '2.6.0',
    file: 'pass-cli',
    versionArgs: ['--version'],
    // Also the most Faro reads to hash it before every run.
    maxBytes: PASS_CLI_MAX_BYTES,
    // https://proton.me/download/pass-cli/versions.json
    assets: {
      arm64: { url: 'https://proton.me/download/pass-cli/2.6.0/pass-cli-macos-aarch64', algo: 'sha256', hash: '004efc4dbc30cbcd8b85506b24687b4cfdc75c9b412b2efb9efce685f09e42e3' },
      x64: { url: 'https://proton.me/download/pass-cli/2.6.0/pass-cli-macos-x86_64', algo: 'sha256', hash: '2a36d1923be5257ddc0efc3383b78362b1cb612595da49ee92fcfd9aa0c02823' },
    } as Record<Arch, CliAsset>,
  },
  drive: {
    name: 'proton-drive',
    version: '0.9.0',
    file: 'proton-drive',
    versionArgs: ['version'],
    maxBytes: 250 * 1024 * 1024,
    // https://proton.me/download/drive/cli/index.html
    assets: {
      arm64: {
        url: 'https://proton.me/download/drive/cli/0.9.0/darwin-arm64/proton-drive',
        algo: 'sha512',
        hash: '3f4125de5e41dcc7f4e0e07e8d60737aa18f35c6ecc1ba3fce47ea97b331857eefaf88e74671135af57122d4cb5439b817ec528f8df383550ac7810aeaf0217b',
      },
      x64: {
        url: 'https://proton.me/download/drive/cli/0.9.0/darwin-x64/proton-drive',
        algo: 'sha512',
        hash: 'a9fc830f38b680ef537fd92db75e1d6e345374f977efa523b145ccc7ec98570756f6ca32378d1bad6a84c9542f24ef43a63c6ec956e5dda9ca731b60b001a6e6',
      },
    } as Record<Arch, CliAsset>,
  },
}

export type Manifest = typeof PROTON_MANIFEST

/** Gallery entry. `setup: 'proton'` keeps it out of the gallery's generic form: it is set up by talking (tools/proton.ts). */
export const PROTON_CATALOG_ENTRY: CatalogEntry & { setup: 'proton' } = {
  id: 'proton',
  name: 'Proton',
  vendor: 'Proton AG',
  category: 'Correo',
  description: 'Tu correo, calendario, Drive y Pass de Proton, con las apps oficiales de Proton.',
  transport: 'stdio',
  auth: 'none',
  command: 'faro:proton',
  args: [],
  fields: [],
  official: false,
  docs: 'https://proton.me/mail/bridge',
  note: 'Faro instala y verifica las apps oficiales de Proton por ti. El correo y el calendario necesitan un plan de pago de Proton.',
  featured: true,
  setup: 'proton',
}

const DOWNLOAD_HOSTS = /^(proton\.me|github\.com|[a-z0-9-]+\.githubusercontent\.com)$/
const SIGN_IN_HOSTS = /(^|\.)proton\.me$/
const APPS_DIR = '/Applications'
const IMAP_PORT = 1143
const SMTP_PORT = 1025

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────────────────────────────────

export function digest(data: Buffer, algo: 'sha256' | 'sha512'): string {
  return createHash(algo).update(data).digest('hex')
}

export function verifyDigest(data: Buffer, algo: 'sha256' | 'sha512', expected: string): boolean {
  const want = expected.trim().toLowerCase()
  return /^[a-f0-9]+$/.test(want) && want.length === (algo === 'sha256' ? 64 : 128) && digest(data, algo) === want
}

export function cliAsset(component: 'pass' | 'drive', arch: string, manifest: Manifest = PROTON_MANIFEST): CliAsset {
  const a = manifest[component].assets[(arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : '') as Arch]
  if (!a) throw new UserError(say('protonSetup.nameNoEstaDisponibleParaEste', { name: manifest[component].name }))
  return a
}

export interface SpctlResult {
  accepted: boolean
  source: string | null
  origin: string | null
  team: string | null
}

/** `spctl -a -t exec -vv <app>` prints "<path>: accepted", "source=Notarized Developer ID", "origin=… (TEAMID)". */
export function parseSpctl(output: string): SpctlResult {
  const origin = output.match(/^origin=(.*)$/m)?.[1]?.trim() ?? null
  return {
    accepted: /:\s*accepted\s*$/m.test(output),
    source: output.match(/^source=(.*)$/m)?.[1]?.trim() ?? null,
    origin,
    team: origin?.match(/\(([A-Z0-9]{10})\)\s*$/)?.[1] ?? null,
  }
}

export interface CodesignInfo {
  identifier: string | null
  team: string | null
  authority: string | null
}

/** `codesign -dv --verbose=4 <path>` (stderr): Identifier=…, Authority=…, TeamIdentifier=… ("not set" if ad-hoc). */
export function parseCodesign(output: string): CodesignInfo {
  const team = output.match(/^TeamIdentifier=(.*)$/m)?.[1]?.trim() ?? null
  return {
    identifier: output.match(/^Identifier=(.*)$/m)?.[1]?.trim() ?? null,
    team: team && team !== 'not set' ? team : null,
    authority: output.match(/^Authority=(.*)$/m)?.[1]?.trim() ?? null,
  }
}

/** Reads a string value from an XML property list (Info.plist). */
export function plistString(xml: string, key: string): string | null {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return xml.match(new RegExp(`<key>\\s*${esc}\\s*</key>\\s*<string>([^<]*)</string>`))?.[1]?.trim() ?? null
}

export function versionIn(text: string): string | null {
  return text.match(/\b(\d+\.\d+\.\d+)\b/)?.[1] ?? null
}

/** A sign-in URL printed by a Proton CLI, only if it points at proton.me. */
export function signInUrlIn(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (t.startsWith('{')) {
      try {
        const u = JSON.parse(t)?.signInUrl
        if (typeof u === 'string' && safeSignIn(u)) return u
      } catch {}
    }
  }
  for (const m of text.matchAll(/https:\/\/[^\s"'<>]+/g)) if (safeSignIn(m[0])) return m[0]
  return null
}

function safeSignIn(u: string): boolean {
  try {
    const url = new URL(u)
    return url.protocol === 'https:' && SIGN_IN_HOSTS.test(url.hostname)
  } catch {
    return false
  }
}

export interface CalendarLinkInput {
  name?: string
  url: string
}

/** Proton's "full view" share links; names cannot carry the separators the connector uses. */
export function normalizeCalendarLinks(links: CalendarLinkInput[]): { name: string; url: string }[] {
  if (!Array.isArray(links)) throw new UserError(say('protonSetup.faltanLosEnlaces'))
  return links
    .map((l, i) => ({ name: String(l?.name ?? '').replace(/[|,\s]+/g, ' ').trim().slice(0, 60) || `Calendario ${i + 1}`, url: String(l?.url ?? '').trim() }))
    .filter((l) => l.url)
    .map((l) => {
      let u: URL
      try {
        u = new URL(l.url)
      } catch {
        throw new UserError(say('protonSetup.nameEsoNoEsUnEnlace', { name: l.name }))
      }
      if (u.protocol !== 'https:' || u.hostname !== 'calendar.proton.me' || /[,\s|]/.test(l.url)) throw new UserError(say('protonSetup.nameUsaElEnlaceQueEmpiezaPor', { name: l.name }))
      return l
    })
    .slice(0, 10)
}

// ── Installer ─────────────────────────────────────────────────────────────────────────────────────────────

export interface InstallState {
  component: Component
  phase: 'download' | 'verify' | 'ready' | 'copy' | 'done' | 'error'
  progress: number | null
  message: string
  version?: string
  signer?: string
  /** phase 'ready': this copy came out of the installer whose hash was just compared with the pinned one. */
  hashChecked?: boolean
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

export interface InstallerDeps {
  /** Faro's folder for Proton's CLIs (inside the data dir). */
  dir: string
  appsDir?: string
  arch?: string
  manifest?: Manifest
  fetch?: Fetch
  exec?: Exec
  publish?: (state: InstallState) => void
}

export class ProtonInstaller {
  readonly dir: string
  readonly appsDir: string
  private arch: string
  private manifest: Manifest
  private fetch: Fetch
  private exec: Exec
  private publish: (s: InstallState) => void
  private states = new Map<Component, InstallState>()
  private running = new Map<Component, Promise<InstallState>>()

  constructor(d: InstallerDeps) {
    this.dir = d.dir
    this.appsDir = d.appsDir ?? APPS_DIR
    this.arch = d.arch ?? process.arch
    this.manifest = d.manifest ?? PROTON_MANIFEST
    this.fetch = d.fetch ?? ((url, init) => fetch(url, init))
    this.exec = d.exec ?? defaultExec
    this.publish = d.publish ?? (() => undefined)
  }

  private get staging() {
    return join(this.dir, '.staging')
  }

  bridgeApp() {
    return join(this.appsDir, this.manifest.bridge.app)
  }

  stagedBridge() {
    return join(this.staging, this.manifest.bridge.app)
  }

  cliPath(component: 'pass' | 'drive') {
    return join(this.dir, this.manifest[component].file)
  }

  state(component: Component): InstallState | null {
    return this.states.get(component) ?? null
  }

  private set(component: Component, patch: Partial<InstallState> & { phase: InstallState['phase']; message: string }) {
    const s: InstallState = { component, progress: null, ...this.states.get(component), ...patch }
    if (patch.phase !== 'download') s.progress = patch.progress ?? null
    this.states.set(component, s)
    this.publish(s)
    return s
  }

  /** Starts (or joins) an install. Bridge stops at "ready" and waits for confirmBridge(). */
  install(component: Component): Promise<InstallState> {
    let p = this.running.get(component)
    if (!p) {
      const work = component === 'bridge' ? this.prepareBridge() : this.installCli(component)
      p = work
        .catch((e: any) => this.set(component, { phase: 'error', message: e instanceof UserError ? e.message : `No se pudo instalar: ${String(e?.message ?? e).slice(0, 200)}` }))
        .finally(() => this.running.delete(component))
      this.running.set(component, p)
    }
    return p
  }

  private async download(component: Component, url: string, maxBytes: number): Promise<Buffer> {
    if (!url.startsWith('https://')) throw new UserError(say('protonSetup.soloDescargoPorHttps'))
    this.set(component, { phase: 'download', progress: 0, message: 'Descargando…' })
    let res: Response
    try {
      res = await this.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60_000) })
    } catch {
      throw new UserError(say('protonSetup.noPudeDescargarRevisaTu'))
    }
    if (!res.ok || !res.body) throw new UserError(say('protonSetup.laDescargaFalloStatus', { status: res.status }))
    if (res.url) {
      const host = new URL(res.url).hostname
      if (!DOWNLOAD_HOSTS.test(host)) throw new UserError(say('protonSetup.laDescargaVinoDeHostQueNoEs', { host }))
    }
    const total = Number(res.headers.get('content-length')) || 0
    const chunks: Buffer[] = []
    let size = 0
    let shown = 0
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length
      if (size > maxBytes) throw new UserError(say('protonSetup.laDescargaEsMasGrandeDeLo'))
      chunks.push(Buffer.from(chunk))
      const progress = total ? Math.min(size / total, 1) : null
      if (progress !== null && progress - shown >= 0.02) {
        shown = progress
        this.set(component, { phase: 'download', progress, message: 'Descargando…' })
      }
    }
    return Buffer.concat(chunks)
  }

  /** Inspects a code signature. Rejects anything signed by someone other than Proton. */
  private async signature(path: string): Promise<CodesignInfo> {
    const r = await this.exec('/usr/bin/codesign', ['-dv', '--verbose=4', path], { timeout: 30_000 })
    const info = parseCodesign(`${r.stderr}\n${r.stdout}`)
    if (info.team && info.team !== this.manifest.teamId) throw new UserError(say('protonSetup.elProgramaEstaFirmadoPorOtro', { team: info.team }))
    return info
  }

  private async installCli(component: 'pass' | 'drive'): Promise<InstallState> {
    const spec = this.manifest[component]
    const asset = cliAsset(component, this.arch, this.manifest)
    const data = await this.download(component, asset.url, spec.maxBytes)
    this.set(component, { phase: 'verify', message: 'Comprobando la huella publicada por Proton…' })
    if (!verifyDigest(data, asset.algo, asset.hash)) throw new UserError(say('protonSetup.laDescargaDeNameNoCoincide', { name: spec.name }))
    this.privateStaging(false)
    const staged = join(this.staging, spec.file)
    rmSync(staged, { force: true })
    writeFileSync(staged, data, { mode: 0o755 })
    chmodSync(staged, 0o755)
    try {
      const sig = await this.signature(staged)
      this.set(component, { phase: 'verify', message: 'Probando que arranca…' })
      const r = await this.exec(staged, spec.versionArgs, { timeout: 30_000, env: baseEnv() })
      if (r.code !== 0) throw new UserError(say('protonSetup.nameNoArrancoEnEstaMac', { name: spec.name, failure: failure(r) }))
      mkdirSync(this.dir, { recursive: true })
      const target = this.cliPath(component)
      renameSync(staged, target)
      const version = versionIn(r.stdout) ?? spec.version
      log.info(`proton: installed ${spec.name} ${version}`)
      return this.set(component, { phase: 'done', message: `${spec.name} ${version} instalado y verificado`, version, signer: sig.team ? `Proton (${sig.team})` : undefined })
    } finally {
      rmSync(staged, { force: true })
    }
  }

  /**
   * The folder downloads are prepared in, made private: a real folder of this user that nobody else can enter. One
   * that is a link, someone else's or open to others is thrown away first, with whatever was left in it.
   */
  private privateStaging(fresh: boolean) {
    if (fresh || !this.stagingIsPrivate()) rmSync(this.staging, { recursive: true, force: true })
    mkdirSync(this.staging, { recursive: true, mode: 0o700 })
    chmodSync(this.staging, 0o700)
  }

  private stagingIsPrivate(): boolean {
    try {
      const st = lstatSync(this.staging)
      return st.isDirectory() && (st.mode & 0o077) === 0 && (typeof process.getuid !== 'function' || st.uid === process.getuid())
    } catch {
      return false
    }
  }

  /**
   * Whether this bundle is Proton Mail Bridge as Proton shipped it: the seal holds, Apple notarized it, Proton's
   * Team ID signed it and it says it is Bridge (its identifier). `version`: it must also be the pinned release — a
   * copy about to be installed; the installed app updates itself afterwards, so it is not asked of that one.
   */
  private async verifyApp(app: string, o: { version: boolean } = { version: true }): Promise<{ version: string | null; signer: string }> {
    // A link in the bundle's place would have every check below run on something else than what is copied.
    if (!lstatSync(app).isDirectory()) throw new UserError(say('protonSetup.elInstaladorNoTraeLaApp'))
    const strict = await this.exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { timeout: 120_000 })
    if (strict.code !== 0) throw new UserError(say('protonSetup.laFirmaDeNameNoEsValida', { name: this.manifest.bridge.name, failure: failure(strict) }))
    const gk = parseSpctl((await this.exec('/usr/sbin/spctl', ['-a', '-t', 'exec', '-vv', app], { timeout: 60_000 })).stderr)
    if (!gk.accepted || !/notarized developer id/i.test(gk.source ?? '')) throw new UserError(say('protonSetup.appleNoReconoceEstaCopiaDe', { name: this.manifest.bridge.name }))
    if (gk.team !== this.manifest.teamId) throw new UserError(say('protonSetup.nameEstaFirmadoPorVNoPor', { name: this.manifest.bridge.name, v: gk.origin ?? 'otro desarrollador' }))
    const sig = await this.signature(app)
    if (sig.team !== this.manifest.teamId) throw new UserError(say('protonSetup.laFirmaNoEsDeProtonNoLo'))
    // Signed by Proton is not enough: another app of Proton's, or an old release with known holes, is not this one.
    if (sig.identifier !== this.manifest.bridge.bundleId) throw new UserError(say('protonSetup.noEsNameSinoOtraApp', { name: this.manifest.bridge.name }))
    const version = await this.appVersion(app)
    if (o.version && version !== this.manifest.bridge.version) throw new UserError(say('protonSetup.noEsLaVersionEsperada', { name: this.manifest.bridge.name, version: this.manifest.bridge.version }))
    return { version, signer: gk.origin ?? `Proton (${sig.team})` }
  }

  /** The Bridge in Applications still verifies as Proton's (whatever release it has updated itself to). */
  async installedBridgeVerifies(): Promise<boolean> {
    try {
      await this.verifyApp(this.bridgeApp(), { version: false })
      return true
    } catch {
      return false
    }
  }

  async appVersion(app: string): Promise<string | null> {
    const r = await this.exec('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist')], { timeout: 10_000 })
    return r.code === 0 ? r.stdout.trim() || null : null
  }

  private async prepareBridge(): Promise<InstallState> {
    const b = this.manifest.bridge
    if (existsSync(this.bridgeApp())) return this.set('bridge', { phase: 'done', message: `${b.name} ya está en Aplicaciones`, version: (await this.appVersion(this.bridgeApp())) ?? undefined })
    const data = await this.download('bridge', b.url, b.maxBytes)
    this.set('bridge', { phase: 'verify', message: 'Comprobando la huella del instalador…' })
    if (!verifyDigest(data, 'sha256', b.sha256)) throw new UserError(say('protonSetup.elInstaladorDeNameNoCoincide', { name: b.name }))
    this.privateStaging(true)
    const dmg = join(this.staging, 'Bridge-Installer.dmg')
    const mount = join(this.staging, 'mnt')
    writeFileSync(dmg, data)
    mkdirSync(mount)
    try {
      const attach = await this.exec('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg], { timeout: 180_000 })
      if (attach.code !== 0) throw new UserError(say('protonSetup.noPudeAbrirElInstalador', { failure: failure(attach) }))
      try {
        const inside = join(mount, b.app)
        if (!existsSync(inside)) throw new UserError(say('protonSetup.elInstaladorNoTraeLaApp'))
        this.set('bridge', { phase: 'verify', message: 'Comprobando la firma de Proton y la notarización de Apple…' })
        await this.verifyApp(inside)
        const copy = await this.exec('/usr/bin/ditto', [inside, this.stagedBridge()], { timeout: 180_000 })
        if (copy.code !== 0) throw new UserError(say('protonSetup.noPudePrepararLaAppFailure', { failure: failure(copy) }))
      } finally {
        await this.exec('/usr/bin/hdiutil', ['detach', mount, '-quiet'], { timeout: 60_000 })
      }
    } finally {
      rmSync(dmg, { force: true })
    }
    return this.ready(await this.verifyApp(this.stagedBridge()), true)
  }

  private ready(verified: { version: string | null; signer: string }, hashChecked: boolean): InstallState {
    return this.set('bridge', { phase: 'ready', message: `Verificado: firmado por ${verified.signer} y notarizado por Apple. Falta tu permiso para copiarlo a Aplicaciones.`, version: verified.version ?? this.manifest.bridge.version, signer: verified.signer, hashChecked })
  }

  /**
   * After a restart the verified copy is still in staging and nothing remembers it (she may say yes hours later):
   * it is checked again and is «ready» again, instead of being downloaded twice. The installer it came from is
   * gone, so its hash cannot be compared again: the copy must be, by itself, Proton's Bridge of the pinned release
   * (verifyApp), in a staging folder nobody else could write to, and it is never described as hash-checked. A copy
   * that no longer verifies is thrown away.
   */
  async recoverStaged(): Promise<InstallState | null> {
    if (this.states.has('bridge') || this.running.has('bridge') || !existsSync(this.stagedBridge()) || existsSync(this.bridgeApp())) return this.state('bridge')
    try {
      if (!this.stagingIsPrivate()) throw new Error('the staging folder is not private')
      return this.ready(await this.verifyApp(this.stagedBridge()), false)
    } catch {
      rmSync(this.staging, { recursive: true, force: true })
      return null
    }
  }

  /**
   * The person said yes to copying it to Applications. What lands there under Bridge's name is what was verified,
   * not what was in staging a moment before: the staged app is copied into a private folder inside Applications
   * (out of reach of whatever could still write to staging), the whole verification runs on that copy, and only
   * then is it moved to its name. A copy that fails is removed and never had the name.
   */
  async confirmBridge(): Promise<InstallState> {
    const b = this.manifest.bridge
    const staged = this.stagedBridge()
    if (this.state('bridge')?.phase !== 'ready' || !existsSync(staged)) throw new UserError(say('protonSetup.primeroDescargaYVerifica'))
    if (existsSync(this.bridgeApp())) throw new UserError(say('protonSetup.yaHayUnNameEnAplicacionesNo', { name: b.name }))
    let landing: string | undefined
    try {
      if (!this.stagingIsPrivate()) throw new UserError(say('protonSetup.primeroDescargaYVerifica'))
      await this.verifyApp(staged)
      this.set('bridge', { phase: 'copy', message: 'Copiando a Aplicaciones…' })
      try {
        landing = mkdtempSync(join(this.appsDir, '.faro-bridge-'))
      } catch (e: any) {
        throw new UserError(say('protonSetup.noPudeCopiarloAAplicaciones', { failure: String(e?.code ?? e?.message ?? e) }))
      }
      const copy = join(landing, b.app)
      const r = await this.exec('/usr/bin/ditto', [staged, copy], { timeout: 180_000 })
      if (r.code !== 0) throw new UserError(say('protonSetup.noPudeCopiarloAAplicaciones', { failure: failure(r) }))
      try {
        await this.verifyApp(copy)
      } catch {
        throw new UserError(say('protonSetup.laCopiaEnAplicacionesNoPaso'))
      }
      if (existsSync(this.bridgeApp())) throw new UserError(say('protonSetup.yaHayUnNameEnAplicacionesNo', { name: b.name }))
      renameSync(copy, this.bridgeApp())
      rmSync(staged, { recursive: true, force: true })
      log.info(`proton: installed ${b.name}`)
      return this.set('bridge', { phase: 'done', message: `${b.name} instalado en Aplicaciones` })
    } catch (e: any) {
      this.set('bridge', { phase: 'error', message: e instanceof UserError ? e.message : String(e?.message ?? e) })
      throw e
    } finally {
      if (landing) rmSync(landing, { recursive: true, force: true })
    }
  }
}

// ── Setup service ─────────────────────────────────────────────────────────────────────────────────────────

interface SetupSettings {
  products: Product[]
  email?: string
  driveSignedIn?: boolean
  driveFolder?: string
  passVaults?: string[]
}

interface BridgeSecret {
  user: string
  pass: string
  email: string
  imapPort: number
  smtpPort: number
}

/** The agent token lives this long (`--expiration 1y`). */
const PASS_TOKEN_DAYS = 365
/** She is told this long before it runs out. */
const PASS_WARN_DAYS = 14
const passExpired = (p: Pick<PassSecret, 'expiresAt'>, at = Date.now()) => !!p.expiresAt && Date.parse(p.expiresAt) <= at

export interface PassSecret {
  token: string
  agent: string
  bin: string
  /**
   * SHA-256 of that pass-cli when Pass was connected (or when Faro last installed it, or Proton's signature vouched for
   * an update of it): the token goes to no other file. Absent in connections made before Faro kept it.
   */
  digest?: string
  /** When the token runs out (it is made for a year): after it, Pass has to be connected again. Absent in earlier connections. */
  expiresAt?: string
  /** pass-cli session folder used by Faro's vault (separate from the connector's). */
  vaultSession: string
  vaults: string[]
}

interface SignIn {
  url: string | null
  error?: string
  done: boolean
}

export type Spawner = (file: string, args: string[], env: NodeJS.ProcessEnv) => { stdout: NodeJS.ReadableStream | null; stderr: NodeJS.ReadableStream | null; on(event: 'exit', cb: (code: number | null) => void): unknown; on(event: 'error', cb: (e: Error) => void): unknown; kill(): unknown }

export interface SetupOptions {
  exec?: Exec
  spawn?: Spawner
  fetch?: Fetch
  appsDir?: string
  arch?: string
  manifest?: Manifest
  /** Where Bridge listens when nothing saved says otherwise (a test's stand-in for Bridge is not on its ports). */
  ports?: { imap: number; smtp: number }
}

/** Mail through the connector: it answers, or one fixed word for why not (never Bridge's own text). */
export type MailCheck = { ok: true; account: string | null; detail: string } | { ok: false; problem: ProtonKeyProblem; /** problem 'certificate': the one Bridge presents now. */ fingerprint?: string }

/** Bridge presents another certificate than the pinned one, and she has not said yes to this one. */
export class CertificateChanged extends UserError {
  readonly fingerprint: string
  constructor(fingerprint: string) {
    super(say('protonSetup.elCertificadoDeBridgeCambio'), 409)
    this.fingerprint = fingerprint
  }
}

// Pass-linked logins in Faro's vault are marked with PASS_BRAND (see vault.ts).

export class ProtonSetup {
  readonly installer: ProtonInstaller
  private app: App
  private exec: Exec
  private spawn: Spawner
  private dir: string
  private ports: { imap: number; smtp: number }
  private teamId: string
  private signIns = new Map<'drive' | 'pass', SignIn>()
  /** The hash Proton publishes for the pass-cli Faro installs on this Mac. */
  private passPinned: string | null
  /** pass-cli contents (by digest) codesign already answered for: signed by Proton's Team ID or not. */
  private passSignatures = new Map<string, Promise<boolean | null>>()

  constructor(app: App, opts: SetupOptions = {}) {
    this.app = app
    this.exec = opts.exec ?? defaultExec
    this.spawn = opts.spawn ?? ((file, args, env) => nodeSpawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }))
    this.dir = join(app.options.dataDir, 'proton')
    this.ports = opts.ports ?? { imap: IMAP_PORT, smtp: SMTP_PORT }
    this.teamId = (opts.manifest ?? PROTON_MANIFEST).teamId
    this.passPinned = (() => {
      try {
        const a = cliAsset('pass', opts.arch ?? process.arch, opts.manifest ?? PROTON_MANIFEST)
        return a.algo === 'sha256' ? a.hash.toLowerCase() : null
      } catch {
        return null
      }
    })()
    this.installer = new ProtonInstaller({
      dir: join(app.options.dataDir, 'runtimes', 'proton'),
      appsDir: opts.appsDir,
      arch: opts.arch,
      manifest: opts.manifest,
      fetch: opts.fetch,
      exec: opts.exec,
      publish: (state) => bus.publish({ type: 'proton.setup', ...state } as any),
    })
  }

  private settings(): SetupSettings {
    return { products: [], ...this.app.db.setting<Partial<SetupSettings>>('proton.setup', {}) } as SetupSettings
  }

  private save(patch: Partial<SetupSettings>) {
    this.app.db.setSetting('proton.setup', { ...this.settings(), ...patch })
  }

  private async secret<T>(name: string): Promise<T | null> {
    return parseJson<T | null>(await this.app.secrets.get(name), null)
  }

  private session(name: 'pass-owner' | 'pass-connector' | 'pass-vault') {
    return join(this.dir, name)
  }

  driveFolder() {
    return this.settings().driveFolder || join(homedir(), 'Downloads', 'Proton Drive')
  }

  /** A Faro-installed CLI, or one the person installed with Homebrew. */
  cli(component: 'pass' | 'drive'): { path: string; source: 'faro' | 'homebrew' } | null {
    const own = this.installer.cliPath(component)
    if (existsSync(own)) return { path: own, source: 'faro' }
    const file = PROTON_MANIFEST[component].file
    for (const d of ['/opt/homebrew/bin', '/usr/local/bin']) if (existsSync(join(d, file))) return { path: join(d, file), source: 'homebrew' }
    return null
  }

  private versions = new Map<string, { mtime: number; version: string | null }>()

  /** Versions are read once per installed file (status is polled while the sheet is open). */
  private async cached(path: string, read: () => Promise<string | null>): Promise<string | null> {
    let mtime: number
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      return null
    }
    const hit = this.versions.get(path)
    if (hit && hit.mtime === mtime) return hit.version
    const version = await read().catch(() => null)
    this.versions.set(path, { mtime, version })
    return version
  }

  private async cliVersion(component: 'pass' | 'drive'): Promise<string | null> {
    const c = this.cli(component)
    if (!c) return null
    return this.cached(c.path, async () => {
      const r = await this.exec(c.path, PROTON_MANIFEST[component].versionArgs, { timeout: 15_000, env: baseEnv() })
      return r.code === 0 ? versionIn(r.stdout) : null
    })
  }

  vpnApp(): string | null {
    return [join(this.installer.appsDir, 'ProtonVPN.app'), join(this.installer.appsDir, 'Proton VPN.app')].find((p) => existsSync(p)) ?? null
  }

  async status() {
    const s = this.settings()
    const bridgeApp = this.installer.bridgeApp()
    const bridge = await this.secret<BridgeSecret>('proton:bridge')
    const [cert, calendars, pass, passVersion, driveVersion, bridgeVersion, listening] = await Promise.all([
      this.secret<CertPin>('proton:bridge-cert'),
      this.secret<{ name: string; url: string }[]>('proton:calendar'),
      this.secret<PassSecret>('proton:pass'),
      this.cliVersion('pass'),
      this.cliVersion('drive'),
      this.cached(join(bridgeApp, 'Contents', 'Info.plist'), () => this.installer.appVersion(bridgeApp)),
      portOpen(bridge?.imapPort ?? this.ports.imap),
    ])
    const server = this.app.mcp.servers().find((x) => x.catalogId === 'proton')
    const sign = (k: 'drive' | 'pass') => {
      const v = this.signIns.get(k)
      return v ? { url: v.url, error: v.error ?? null, waiting: !v.done } : null
    }
    return {
      products: s.products,
      manifest: { bridge: PROTON_MANIFEST.bridge.version, pass: PROTON_MANIFEST.pass.version, drive: PROTON_MANIFEST.drive.version },
      bridge: { installed: existsSync(bridgeApp), version: bridgeVersion, listening, install: this.installer.state('bridge') },
      passCli: { installed: !!this.cli('pass'), source: this.cli('pass')?.source ?? null, version: passVersion, install: this.installer.state('pass') },
      driveCli: { installed: !!this.cli('drive'), source: this.cli('drive')?.source ?? null, version: driveVersion, install: this.installer.state('drive') },
      vpn: { installed: !!this.vpnApp() },
      mail: { configured: !!bridge, email: bridge?.email ?? s.email ?? null, pinned: !!cert, fingerprint: cert?.sha256 ?? null, imapPort: bridge?.imapPort ?? this.ports.imap, smtpPort: bridge?.smtpPort ?? this.ports.smtp },
      calendar: { names: (calendars ?? []).map((c) => c.name) },
      drive: { signedIn: !!s.driveSignedIn, folder: this.driveFolder(), signIn: sign('drive') },
      // Connected, but no pass-cli here Faro may hand the token to: Pass works again once she reconnects it.
      pass: { connected: !!pass, needsReconnect: !!pass?.token && (passExpired(pass) || !(await this.passTrust(pass))), expiresAt: pass?.expiresAt ?? null, vaults: pass?.vaults ?? [], ownerSignedIn: this.signIns.get('pass')?.done === true && !this.signIns.get('pass')?.error, signIn: sign('pass') },
      connector: server ? { id: server.id, enabled: server.enabled, connected: server.connected, toolCount: server.toolCount, error: server.error } : null,
    }
  }

  setProducts(products: unknown) {
    const list = (Array.isArray(products) ? products : []).filter((p): p is Product => p === 'mail' || p === 'drive' || p === 'pass')
    if (!list.length) throw new UserError(say('protonSetup.eligeAlMenosUnaCosaPara'))
    this.save({ products: [...new Set(list)] })
    return { products: this.settings().products }
  }

  install(component: string) {
    if (component !== 'bridge' && component !== 'pass' && component !== 'drive') throw new UserError(say('protonSetup.noSeInstalarEso'), 404)
    if (process.platform !== 'darwin') throw new UserError(say('protonSetup.laInstalacionDeLasAppsDe'))
    void this.installer
      .install(component)
      .then((s) => (component === 'pass' && s.phase === 'done' ? this.passTrust() : undefined))
      .catch(() => undefined)
    return { started: true, state: this.installer.state(component) }
  }

  confirmBridge() {
    return this.installer.confirmBridge()
  }

  async open(what: string) {
    const target = what === 'bridge' ? this.installer.bridgeApp() : what === 'vpn' ? this.vpnApp() : null
    if (!target || !existsSync(target)) throw new UserError(say('protonSetup.esaAppNoEstaInstalada'), 404)
    const r = await this.exec('/usr/bin/open', [target], { timeout: 15_000 })
    if (r.code !== 0) throw new UserError(say('protonSetup.noPudeAbrirlaFailure', { failure: failure(r) }))
    return { opened: true }
  }

  // ── Mail and calendar ──

  /**
   * Whether what listens on these ports is Proton Mail Bridge, and not whatever was started there while Bridge was
   * closed: the app in Applications still verifies as Proton's Bridge, and every process listening on them runs
   * from inside that bundle and is, to the system, code signed by Proton's Team ID (codesign's check of a running
   * process). Before her password is asked for, sent or a certificate pinned.
   */
  async bridgeListens(...ports: number[]): Promise<boolean> {
    const app = this.installer.bridgeApp()
    if (!existsSync(app) || !(await this.installer.installedBridgeVerifies())) return false
    const pids = new Set<string>()
    for (const port of ports) {
      const listed = await this.exec('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'p'], { timeout: 10_000 })
      const found = listed.stdout.split('\n').filter((l) => /^p\d+$/.test(l)).map((l) => l.slice(1))
      if (listed.code !== 0 || !found.length) return false
      for (const pid of found) pids.add(pid)
    }
    const bundle = realPath(app)
    for (const pid of pids) {
      // The program a process runs, as the system maps it (its first «txt» file), not as it was called.
      const mapped = await this.exec('/usr/sbin/lsof', ['-a', '-p', pid, '-d', 'txt', '-F', 'n'], { timeout: 10_000 })
      const program = mapped.stdout.split('\n').find((l) => l.startsWith('n/'))?.slice(1) ?? ''
      if (mapped.code !== 0 || !program || !within(realPath(program), bundle) || realPath(program) === bundle) return false
      const signed = await this.exec('/usr/bin/codesign', ['--verify', '-R', `=anchor apple generic and certificate leaf[subject.OU] = "${this.teamId}"`, pid], { timeout: 30_000 })
      if (signed.code !== 0) return false
    }
    return true
  }

  /**
   * Reads Bridge's certificate over STARTTLS (no password sent) and pins it; refuses silent changes. `trust`: the
   * fingerprint of a new certificate she said yes to — that one may replace the pinned one, and no other.
   */
  async pinBridge(imapPort: number, smtpPort: number, trust?: string): Promise<CertPin> {
    let imap: CertPin
    let smtp: CertPin
    try {
      imap = await probeStartTls('127.0.0.1', imapPort, 'imap')
      smtp = await probeStartTls('127.0.0.1', smtpPort, 'smtp')
    } catch (e: any) {
      throw new UserError(e?.code === 'ECONNREFUSED' ? 'Proton Mail Bridge no está abierto (o usa otros puertos). Ábrelo, inicia sesión y vuelve a intentarlo.' : `No pude hablar con Bridge: ${e?.message ?? e}`)
    }
    if (normalizeFingerprint(imap.sha256) !== normalizeFingerprint(smtp.sha256)) throw new UserError(say('protonSetup.elCorreoEntranteYElSaliente'))
    const saved = await this.secret<CertPin>('proton:bridge-cert')
    if (saved && normalizeFingerprint(saved.sha256) !== normalizeFingerprint(imap.sha256) && (!trust || normalizeFingerprint(trust) !== normalizeFingerprint(imap.sha256))) {
      throw new CertificateChanged(imap.sha256)
    }
    await this.app.secrets.set('proton:bridge-cert', JSON.stringify(imap))
    return imap
  }

  async saveMail(body: { email?: string; password?: string; imapPort?: number; smtpPort?: number; trustCertificate?: string }) {
    const email = String(body.email ?? '').trim().toLowerCase()
    const password = String(body.password ?? '').trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError(say('protonSetup.escribeTuDireccionDeProton'))
    if (password.length < 8) throw new UserError(say('protonSetup.pegaLaContrasenaQueTeMuestra'))
    const port = (v: unknown, d: number) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536 ? Number(v) : d)
    const imapPort = port(body.imapPort, this.ports.imap)
    const smtpPort = port(body.smtpPort, this.ports.smtp)
    if (!(await this.bridgeListens(imapPort, smtpPort))) throw new UserError(say('protonSetup.noEsBridgeQuienResponde'), 409)
    const pin = await this.pinBridge(imapPort, smtpPort, typeof body.trustCertificate === 'string' ? body.trustCertificate : undefined)
    const secret: BridgeSecret = { user: email, pass: password, email, imapPort, smtpPort }
    await this.app.secrets.set('proton:bridge', JSON.stringify(secret))
    this.save({ email })
    return { email, fingerprint: pin.sha256 }
  }

  /**
   * Bridge's own «copy» button is how she brings the password to the form, and it leaves it on the Mac's clipboard,
   * where a command in the agents' terminal could read it. Once it is saved, the clipboard is emptied if it still
   * holds exactly that password; anything she copied since is hers and stays. Never logged, and a clipboard that
   * cannot be read is left as it is.
   */
  async forgetCopied(password: string): Promise<boolean> {
    if (process.platform !== 'darwin' || !password) return false
    const held = await this.exec('/usr/bin/pbpaste', [], { timeout: 5000 })
    if (held.code !== 0 || held.stdout.trim() !== password) return false
    return (await this.exec('/usr/bin/pbcopy', [], { timeout: 5000, input: '' })).code === 0
  }

  /** Installs the connector and reads the inbox count through it. */
  async checkMail(): Promise<MailCheck> {
    let result: Awaited<ReturnType<ProtonSetup['test']>>
    try {
      result = await this.test()
    } catch {
      return { ok: false, problem: 'failed' }
    }
    const mail = result.checks.mail
    if (mail?.ok) return { ok: true, account: result.account, detail: mail.detail }
    // The connector's own sentences (mcp/proton/src/mail.ts), read as a kind: its text is never passed on.
    const why = mail?.detail ?? ''
    return { ok: false, problem: /no está abierto/.test(why) ? 'closed' : /rechazó la contraseña/.test(why) ? 'wrong' : /certificado/i.test(why) ? 'certificate' : 'failed' }
  }

  /**
   * The whole mail step of the conversation's private form: pins Bridge, keeps its password, switches mail on in
   * the connector and reads the inbox through it. A password Bridge does not take is not kept: what was there before
   * (nothing, or the one that worked) comes back.
   */
  async connectMail(body: { email: string; password: string; trustCertificate?: string }): Promise<MailCheck> {
    const before = { settings: this.settings(), bridge: await this.app.secrets.get('proton:bridge') }
    const saved = parseJson<BridgeSecret | null>(before.bridge, null)
    const imapPort = saved?.imapPort ?? this.ports.imap
    if (!(await portOpen(imapPort))) return { ok: false, problem: 'closed' }
    try {
      await this.saveMail({ ...body, imapPort, smtpPort: saved?.smtpPort ?? this.ports.smtp })
    } catch (e) {
      if (e instanceof CertificateChanged) return { ok: false, problem: 'certificate', fingerprint: e.fingerprint }
      // Something else answering on Bridge's port is, for her, Bridge not being open.
      return { ok: false, problem: (await portOpen(imapPort)) && (await this.bridgeListens(imapPort)) ? 'failed' : 'closed' }
    }
    this.save({ products: [...new Set<Product>([...before.settings.products, 'mail'])] })
    const check = await this.checkMail()
    if (check.ok) return check
    if (before.bridge) await this.app.secrets.set('proton:bridge', before.bridge)
    else await this.app.secrets.delete('proton:bridge')
    this.save({ products: before.settings.products, email: before.settings.email })
    if (before.settings.products.length) await this.apply().catch(() => undefined)
    else for (const s of this.app.mcp.servers().filter((x) => x.catalogId === 'proton')) await this.app.mcp.remove(s.id)
    return check
  }

  async saveCalendars(links: CalendarLinkInput[]) {
    const list = normalizeCalendarLinks(links)
    const checked: { name: string; events: number }[] = []
    for (const l of list) {
      let res: Response
      try {
        res = await fetch(l.url, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      } catch {
        throw new UserError(say('protonSetup.nameNoPudeAbrirElEnlace', { name: l.name }))
      }
      const text = res.ok ? await res.text() : ''
      if (!text.includes('BEGIN:VCALENDAR')) throw new UserError(say('protonSetup.nameProtonNoDevolvioUn', { name: l.name, status: res.status }))
      checked.push({ name: l.name, events: (text.match(/BEGIN:VEVENT/g) ?? []).length })
    }
    if (list.length) await this.app.secrets.set('proton:calendar', JSON.stringify(list))
    else await this.app.secrets.delete('proton:calendar')
    return { calendars: checked }
  }

  // ── Browser sign-ins for the CLIs (the Proton password is typed on proton.me, never in Faro) ──

  private startSignIn(kind: 'drive' | 'pass', file: string, args: string[], env: NodeJS.ProcessEnv, onDone: () => void | Promise<void>): Promise<{ url: string | null }> {
    const prev = this.signIns.get(kind)
    if (prev && !prev.done && prev.url) return Promise.resolve({ url: prev.url })
    const state: SignIn = { url: null, done: false }
    this.signIns.set(kind, state)
    const child = this.spawn(file, args, env)
    let output = ''
    const timer = setTimeout(() => child.kill(), 10 * 60_000)
    return new Promise((resolve) => {
      let answered = false
      // A CLI that prints no link within a minute is stuck; the person can retry.
      const patience = setTimeout(() => answer(), 60_000)
      const answer = () => {
        clearTimeout(patience)
        if (!answered) {
          answered = true
          resolve({ url: state.url })
        }
      }
      const read = (chunk: Buffer | string) => {
        output = (output + chunk.toString()).slice(-20_000)
        if (/extra password/i.test(output) && !state.error) {
          state.error = 'Tu Proton Pass tiene una contraseña extra. Faro aún no puede usarla; desactívala o usa otra cuenta.'
          child.kill()
        }
        if (!state.url) {
          state.url = signInUrlIn(output)
          if (state.url) {
            bus.publish({ type: 'proton.setup', component: kind, phase: 'sign-in', url: state.url } as any)
            answer()
          }
        }
      }
      child.stdout?.on('data', read)
      child.stderr?.on('data', read)
      child.on('error', (e) => {
        clearTimeout(timer)
        state.done = true
        state.error = `No pude abrir ${kind === 'drive' ? 'proton-drive' : 'pass-cli'}: ${e.message}`
        bus.publish({ type: 'proton.setup', component: kind, phase: 'error', message: state.error } as any)
        answer()
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        state.done = true
        if (code === 0 && !state.error) {
          Promise.resolve(onDone())
            .catch((e) => (state.error = String(e?.message ?? e)))
            .finally(() => bus.publish({ type: 'proton.setup', component: kind, phase: state.error ? 'error' : 'signed-in', message: state.error } as any))
        } else {
          const why = failure({ code: code ?? 124, stdout: '', stderr: output })
          state.error ??= `El inicio de sesión no terminó${/^código \d+$/.test(why) ? '' : ` (${why})`}. Inténtalo otra vez.`
          bus.publish({ type: 'proton.setup', component: kind, phase: 'error', message: state.error } as any)
        }
        answer()
      })
    })
  }

  async driveLogin() {
    const c = this.cli('drive')
    if (!c) throw new UserError(say('protonSetup.primeroInstalaProtonDrive'))
    const r = await this.startSignIn('drive', c.path, ['auth', 'login', '--json'], baseEnv(), () => this.save({ driveSignedIn: true }))
    const st = this.signIns.get('drive')
    if (!r.url && st?.error) throw new UserError(st.error)
    return r
  }

  setDriveFolder(folder: string) {
    const f = String(folder ?? '').trim().replace(/^~(?=\/|$)/, homedir())
    if (!f.startsWith('/') || f.split('/').includes('..')) throw new UserError(say('protonSetup.escribeUnaCarpetaCompletaPor'))
    if (f === homedir() || /^\/(System|Library|Applications|usr|bin|etc|private)(\/|$)/.test(f) || f.includes('/Library/')) throw new UserError(say('protonSetup.eligeUnaCarpetaTuyaComo'))
    this.save({ driveFolder: f })
    return { folder: f }
  }

  async passLogin() {
    const c = this.cli('pass')
    if (!c) throw new UserError(say('protonSetup.primeroInstalaProtonPass'))
    const dir = this.session('pass-owner')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const r = await this.startSignIn('pass', c.path, ['login'], baseEnv({ PROTON_PASS_SESSION_DIR: dir }), () => undefined)
    const st = this.signIns.get('pass')
    if (!r.url && st?.error) throw new UserError(st.error)
    return r
  }

  private owner(): PassCli {
    const c = this.cli('pass')
    if (!c) throw new UserError(say('protonSetup.primeroInstalaProtonPass'))
    if (!existsSync(this.session('pass-owner'))) throw new UserError(say('protonSetup.primeroIniciaSesionEnProton'))
    return new PassCli({ bin: c.path, sessionDir: this.session('pass-owner'), exec: this.exec })
  }

  /** Vaults the person can share with Faro (read with their own, temporary session). */
  async passVaults(): Promise<PassVault[]> {
    return this.owner().vaults('Faro te muestra tus bóvedas para que elijas cuáles compartir')
  }

  /**
   * Creates Faro's own agent token (viewer on the chosen vaults, one year), keeps it in the Keychain and
   * signs the person's session out, so Faro never holds more than read access to what was chosen.
   */
  async createPassAgent(vaults: unknown) {
    const chosen = (Array.isArray(vaults) ? vaults : []).map((v) => String(v).trim()).filter(Boolean).slice(0, 20)
    if (!chosen.length) throw new UserError(say('protonSetup.eligeAlMenosUnaBoveda'))
    const owner = this.owner()
    const c = this.cli('pass')!
    const name = `faro-${hostname().toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'mac'}`
    const previous = await this.secret<PassSecret>('proton:pass')
    if (previous?.agent) await owner.run(['agent', 'delete', previous.agent], 'Faro reemplaza su acceso anterior').catch(() => undefined)
    const out = await owner.run(['agent', 'create', name, '--expiration', '1y', ...chosen.flatMap((v) => ['--vault', v])], 'Faro crea su acceso de solo lectura')
    const token = parseAgentToken(out)
    const digest = passCliSha256(c.path) ?? undefined
    const secret: PassSecret = { token, agent: name, bin: c.path, digest, expiresAt: new Date(Date.now() + PASS_TOKEN_DAYS * 86_400_000).toISOString(), vaultSession: this.session('pass-vault'), vaults: chosen }
    await this.app.secrets.set('proton:pass', JSON.stringify(secret))
    this.save({ passVaults: chosen })
    await owner.run(['logout'], 'Faro cierra la sesión de configuración').catch(() => undefined)
    rmSync(this.session('pass-owner'), { recursive: true, force: true })
    this.signIns.delete('pass')
    const agent = new PassCli({ bin: c.path, token, digest, sessionDir: this.session('pass-vault'), exec: this.exec })
    const seen = await agent.vaults('Faro comprueba su acceso')
    return { agent: name, vaults: seen.map((v) => v.name) }
  }

  private async agent(session: 'pass-connector' | 'pass-vault' = 'pass-vault'): Promise<PassCli> {
    const p = await this.secret<PassSecret>('proton:pass')
    if (!p?.token) throw new UserError(say('protonSetup.protonPassNoEstaConectado'))
    const digest = await this.passTrust(p)
    if (!digest) throw new UserError(say('protonSetup.passCliCambio'), 409)
    return new PassCli({ bin: p.bin, token: p.token, digest, sessionDir: this.session(session), exec: this.exec })
  }

  /**
   * The digest of the pass-cli the token may go to, or null; Faro's vault decides with this too (app.ts). The file Pass
   * was connected with (trustedPassDigest), Faro's own copy as Proton publishes it, or, when it changed since (a `brew
   * upgrade`), the new one if Proton's Team ID signed it. A connection from before Faro kept the digest trusts the file
   * there now, as it did then. Whatever is accepted is remembered with the token.
   */
  async passTrust(p?: Partial<PassSecret> | null): Promise<string | null> {
    p ??= await this.secret<PassSecret>('proton:pass')
    if (!p?.token || !p.bin) return null
    let digest = trustedPassDigest(p.bin, p.digest, { path: this.installer.cliPath('pass'), hash: this.passPinned })
    if (!digest && !p.digest) digest = passCliSha256(p.bin)
    if (!digest) digest = await this.passSignedByProton(p.bin)
    if (digest && digest !== p.digest) {
      const current = await this.secret<PassSecret>('proton:pass')
      if (current?.token === p.token) await this.app.secrets.set('proton:pass', JSON.stringify({ ...current, digest }))
    }
    return digest
  }

  /**
   * The digest of the pass-cli at `bin` if Proton's Team ID signed exactly those bytes, else null. codesign only takes a
   * path, so it checks a private copy made from the same open file the digest comes from, and the answer counts only if
   * that copy was not touched meanwhile. One answer per content (status asks often).
   */
  private async passSignedByProton(bin: string): Promise<string | null> {
    const seen = passCliSha256(bin)
    if (!seen) return null
    let answer = this.passSignatures.get(seen)
    if (!answer) {
      answer = this.codesignedCopy(bin, seen)
      this.passSignatures.set(seen, answer)
      // No answer (codesign missing or too slow, the file changed while copied): asked again next time.
      void answer.then((v) => v === null && this.passSignatures.delete(seen))
    }
    return (await answer) ? seen : null
  }

  private async codesignedCopy(bin: string, expected: string): Promise<boolean | null> {
    let dir: string | null = null
    let copy: ReturnType<typeof sealedCopy> = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'faro-pass-cli-'))
      copy = sealedCopy(bin, join(dir, 'pass-cli'), PASS_CLI_MAX_BYTES)
      if (!copy || copy.digest !== expected) return null
      const r = await this.exec('/usr/bin/codesign', ['--verify', '-R', `=anchor apple generic and certificate leaf[subject.OU] = "${this.teamId}"`, join(dir, 'pass-cli')], { timeout: 60_000 })
      if (!copy.intact()) return null
      if (r.code === 0) return true
      return r.code === 124 || r.code === 127 ? null : false
    } catch {
      return null
    } finally {
      copy?.close()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }

  /** Login items Faro may use for fill_login (metadata only), marked when already linked to Faro's vault. */
  async passItems(query: string) {
    const items = (await (await this.agent()).items({ query, limit: 50, reason: `Faro busca${query ? ` «${query.slice(0, 80)}»` : ''} inicios de sesión para su cofre` })).filter((i) => i.type === 'login' && i.ref)
    const linked = await this.app.vault.passReferences()
    return items.map((i) => ({ ...i, linked: !!i.ref && linked.has(i.ref) }))
  }

  /** Links a Pass login to Faro's vault: Faro keeps the reference; the password stays in Pass. */
  async linkPassLogin(body: { ref?: string; domain?: string }) {
    const m = String(body.ref ?? '').match(/^pass:\/\/([A-Za-z0-9_=-]+)\/([A-Za-z0-9_=-]+)$/)
    if (!m) throw new UserError(say('protonSetup.referenciaDeProtonPass'))
    const item = (await (await this.agent()).items({ limit: 200, reason: 'Faro enlaza un inicio de sesión a su cofre' })).find((i: PassItem) => i.ref === body.ref)
    if (!item) throw new UserError(say('protonSetup.eseElementoYaNoEstaEnLas'), 404)
    const rawUrl = item.urls[0]?.trim()
    let itemHost: string | undefined
    if (rawUrl) {
      try {
        itemHost = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`).hostname
      } catch {
        itemHost = undefined
      }
    }
    const domain = normalizeDomain(body.domain) ?? normalizeDomain(itemHost)
    if (!domain) throw new UserError(say('protonSetup.eseElementoNoTieneUnSitioWeb'))
    if (!item.username) throw new UserError(say('protonSetup.eseElementoNoTieneUsuario'))
    return this.app.vault.addPassLogin({ label: item.title, domain, username: item.username, shareId: m[1]!, itemId: m[2]! })
  }

  // ── Connector ──

  /**
   * Configuration for the bundled connector, from the Keychain and the products the person chose. It goes on the
   * connector's stdin, never in its environment (ConfiguredStdio in mcp.ts).
   */
  async connectorEnv(): Promise<Record<string, string>> {
    const s = this.settings()
    const env: Record<string, string> = {}
    if (s.products.includes('mail')) {
      const b = await this.secret<BridgeSecret>('proton:bridge')
      const cert = await this.secret<CertPin>('proton:bridge-cert')
      if (b) {
        Object.assign(env, { PROTON_BRIDGE_USER: b.user, PROTON_BRIDGE_PASS: b.pass, PROTON_EMAIL: b.email, PROTON_IMAP_PORT: String(b.imapPort), PROTON_SMTP_PORT: String(b.smtpPort) })
        if (cert) Object.assign(env, { PROTON_BRIDGE_CERT_PEM: cert.pem, PROTON_BRIDGE_CERT_SHA256: cert.sha256 })
      }
      const cal = await this.secret<{ name: string; url: string }[]>('proton:calendar')
      if (cal?.length) env.PROTON_CALENDAR_ICS = cal.map((c) => `${c.name}|${c.url}`).join('\n')
    }
    if (s.products.includes('pass')) {
      const p = await this.secret<PassSecret>('proton:pass')
      const digest = p?.token && existsSync(p.bin) ? await this.passTrust(p) : null
      if (p?.token && digest) Object.assign(env, { PROTON_PASS_CLI: p.bin, PROTON_PASS_CLI_SHA256: digest, PROTON_PASS_TOKEN: p.token, PROTON_PASS_SESSION_DIR: this.session('pass-connector') })
      else if (p?.token) log.warn('proton: pass-cli is not the file Pass was connected with; the connector gets no Pass access')
    }
    if (s.products.includes('drive')) {
      const d = this.cli('drive')
      if (d && s.driveSignedIn) Object.assign(env, { PROTON_DRIVE_CLI: d.path, PROTON_DRIVE_DOWNLOADS: this.driveFolder(), PROTON_DRIVE_UPLOAD_DIRS: [this.driveFolder(), '~/Documents', '~/Desktop', '~/Downloads'].join('\n') })
    }
    return env
  }

  /** (Re)installs the connector with the current configuration. */
  async apply() {
    for (const s of this.app.mcp.servers().filter((x) => x.catalogId === 'proton')) await this.app.mcp.remove(s.id)
    return this.app.mcp.add({ name: PROTON_CATALOG_ENTRY.name, transport: 'stdio', command: PROTON_CATALOG_ENTRY.command, args: [], env: await this.connectorEnv(), catalogId: PROTON_CATALOG_ENTRY.id })
  }

  private async callTool(name: string, args: Record<string, unknown> = {}) {
    const tool = this.app.mcp.tools().find((t) => t.name === name && t.bundledProton)
    if (!tool) return null
    return this.app.mcp.call(tool, args)
  }

  /** Step 5: installs the connector and checks each product through it. */
  async test() {
    const s = this.settings()
    const checks: Record<string, { ok: boolean; detail: string }> = {}
    let account: string | null = null
    const server = await this.apply()
    if (!server?.connected) return { account, checks: { connector: { ok: false, detail: server?.error ?? 'El conector no arrancó' } }, connector: server ?? null }
    if (s.products.includes('mail')) {
      const r = await this.callTool('proton_mail_status')
      if (!r) checks.mail = { ok: false, detail: 'Falta la contraseña de Bridge' }
      else if (r.text.startsWith('Error')) checks.mail = { ok: false, detail: r.text.replace(/^Error del servidor MCP: /, '') }
      else {
        const j = parseJson<{ account?: string; unread?: number }>(r.text, {})
        account = j.account ?? null
        checks.mail = { ok: true, detail: `${j.unread ?? 0} sin leer en tu bandeja de entrada` }
      }
      const cal = await this.callTool('proton_calendar_events', {})
      if (cal) checks.calendar = cal.text.startsWith('Error') ? { ok: false, detail: cal.text.replace(/^Error del servidor MCP: /, '') } : { ok: true, detail: `${parseJson<unknown[]>(cal.text, []).length} eventos en las próximas dos semanas` }
    }
    if (s.products.includes('drive')) {
      const d = this.cli('drive')
      if (!d || !s.driveSignedIn) checks.drive = { ok: false, detail: 'Falta iniciar sesión en Drive' }
      else
        checks.drive = await new DriveCli({ bin: d.path, downloads: this.driveFolder(), uploadDirs: [], exec: this.exec })
          .list('/my-files')
          .then((n) => ({ ok: true, detail: `${n.length} elementos en Mis archivos` }))
          .catch((e) => ({ ok: false, detail: String(e.message) }))
    }
    if (s.products.includes('pass')) {
      checks.pass = await this.agent()
        .then((a) => a.vaults('Faro comprueba la conexión'))
        .then((v) => ({ ok: true, detail: `${v.length} bóveda${v.length === 1 ? '' : 's'} compartida${v.length === 1 ? '' : 's'} con Faro` }))
        .catch((e) => ({ ok: false, detail: String(e.message) }))
    }
    return { account, checks, connector: this.app.mcp.servers().find((x) => x.catalogId === 'proton') ?? null }
  }

  /** Disconnects everything: Keychain entries, the connector, CLI sessions and Pass-linked vault logins. */
  async disconnect() {
    for (const s of this.app.mcp.servers().filter((x) => x.catalogId === 'proton')) await this.app.mcp.remove(s.id)
    const pass = await this.secret<PassSecret>('proton:pass')
    if (pass?.bin && existsSync(pass.bin))
      for (const dir of ['pass-connector', 'pass-vault', 'pass-owner'] as const) await this.exec(pass.bin, ['logout'], { env: baseEnv({ PROTON_PASS_SESSION_DIR: this.session(dir) }), timeout: 30_000 })
    const drive = this.cli('drive')
    if (drive) await this.exec(drive.path, ['auth', 'logout'], { env: baseEnv(), timeout: 30_000 })
    for (const name of ['proton:bridge', 'proton:bridge-cert', 'proton:calendar', 'proton:pass']) await this.app.secrets.delete(name)
    for (const item of this.app.vault.list().filter((v) => v.brand === PASS_BRAND)) await this.app.vault.remove(item.id)
    rmSync(this.dir, { recursive: true, force: true })
    this.signIns.clear()
    this.save({ email: undefined, driveSignedIn: false, passVaults: [] })
    // Nothing of a setup in progress outlives it: the form waiting in a chat leaves, and so does a question to her.
    const form = keyPayload(this.app)
    if (form && keyView(form).status === 'pending') writeKey(this.app, { request: { ...form.request, status: 'cancelled', updatedAt: now() } })
    clearProtonOffer(this.app)
    return { ok: true, note: pass?.agent ? `Si quieres, borra también el acceso «${pass.agent}» en Proton Pass (pass-cli agent delete).` : undefined }
  }
}

/** Is something listening on 127.0.0.1:<port>? (Bridge open and signed in.) */
export function portOpen(port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    const done = (v: boolean) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(timeoutMs, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

// ── Wiring: one instance per app, routes registered from api/http.ts ─────────────────────────────────────────

const instances = new WeakMap<App, ProtonSetup>()

/** `opts`: where the app's one setup looks for Applications, downloads and system tools (a test points them at fakes). */
const LOOKED_PASS = new WeakMap<App, number>()

/**
 * Faro's token for Proton Pass runs out after a year, and nothing else says so until a login fails: she is told a
 * couple of weeks before, and again once it has run out (a receipt each, so each is said once). Checked at most
 * once an hour (the Keychain is read).
 */
export async function passExpiryNotice(app: App, at = Date.now()): Promise<void> {
  if (at - (LOOKED_PASS.get(app) ?? 0) < 3_600_000) return
  LOOKED_PASS.set(app, at)
  const p = parseJson<PassSecret | null>(await app.secrets.get('proton:pass'), null)
  if (!p?.token || !p.expiresAt) return
  const left = Date.parse(p.expiresAt) - at
  if (!Number.isFinite(left) || left > PASS_WARN_DAYS * 86_400_000) return
  const expired = left <= 0
  app.notifications.send({
    agentId: null,
    kind: 'connector',
    urgency: 'normal',
    title: say(expired ? 'protonSetup.passExpired' : 'protonSetup.passExpiresSoon'),
    body: say('notices.conectorRuta'),
    idempotencyKey: `proton-pass:${p.agent}:${p.expiresAt}:${expired ? 'expired' : 'soon'}`,
  })
}

export function protonSetup(app: App, opts?: SetupOptions): ProtonSetup {
  let s = instances.get(app)
  if (!s) instances.set(app, (s = new ProtonSetup(app, opts)))
  return s
}

// ── Set up by talking: what Faro asked her, and the private form for Bridge's password ───────────────────────

/**
 * A question Faro put before her and whose yes it waits for: installing Bridge, or trusting a certificate of Bridge
 * that changed. The question is a message written by Faro's code, never by the model (ToolResult.question), and
 * `messageId`/`seq` are that message: only the very next thing she writes in that conversation answers it
 * (tools/proton.ts). One at a time; unanswered for a day, it is asked again.
 */
export interface ProtonOffer {
  what: 'bridge' | 'certificate'
  conversationId: string
  messageId: string
  seq: number
  at: string
  /** what 'certificate': the fingerprint she was asked about. Her yes is to that certificate and to no other. */
  fingerprint?: string
}

const OFFER = 'proton.connect.offer'
const OFFER_KEEP_MS = 24 * 3600_000

export function protonOffer(app: App): ProtonOffer | null {
  const offer = app.db.setting<ProtonOffer | null>(OFFER, null)
  return offer && typeof offer.messageId === 'string' && Date.now() - Date.parse(offer.at) < OFFER_KEEP_MS ? offer : null
}

export function putProtonOffer(app: App, asked: Omit<ProtonOffer, 'at'>): ProtonOffer {
  const offer: ProtonOffer = { ...asked, at: now() }
  app.db.setSetting(OFFER, offer)
  return offer
}

export function clearProtonOffer(app: App) {
  app.db.setSetting(OFFER, null)
}

/** The form's request and what only the server knows of it. The password is never here. */
interface KeyPayload {
  request: ProtonKeyRequest
  /** Her message behind the turn that opened it: the conversation goes on from it once she saves. */
  humanMessageId?: string
  /** The fingerprint of the new certificate she said yes to: this save may replace the pinned one with it, once. */
  trustCertificate?: string
  /**
   * A save found Bridge presenting this certificate instead of the pinned one. The conversation was told, so trying
   * again in the form does not tell it twice; whether to trust it is asked of her there (protonCertificateChange).
   */
  changedCertificate?: string
}

const KEY = 'proton.key.request'
const KEY_KEEP_MS = 12 * 3600_000
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** What the model reads when she saved (or could not): fixed sentences, written here, with no word of hers. */
const KEY_NOTES = {
  saved: (detail: string) =>
    `[Tu persona pegó la contraseña de Bridge en el formulario privado: quedó guardada en el Llavero (tú no la ves) y el correo de Proton ya está conectado y comprobado: ${detail}. Díselo en una frase. Las herramientas de correo de Proton (proton_mail_…) son tuyas desde ahora.]`,
  certificate:
    '[Tu persona pegó la contraseña de Bridge, pero Bridge presenta un certificado distinto del que Faro guardó la vez anterior: no se guardó nada. Pasa cuando se reinstala o se restablece Proton Mail Bridge. Llama a proton_connect con paso=clave: Faro le pregunta a tu persona, con sus propias palabras, si confía en el certificado nuevo, y sin su sí a esa pregunta no se guarda nada.]',
}

function keyPayload(app: App): KeyPayload | null {
  return app.db.setting<KeyPayload | null>(KEY, null)
}

function keyView(p: KeyPayload): ProtonKeyRequest {
  return p.request.status === 'pending' && Date.parse(p.request.expiresAt) <= Date.now() ? { ...p.request, status: 'expired' } : p.request
}

function writeKey(app: App, p: KeyPayload) {
  app.db.setSetting(KEY, p)
  bus.publish({ type: 'proton.key.updated', request: keyView(p) })
}

/** The form waiting in a conversation, if there is one. */
export function protonKeyRequest(app: App, conversationId: string): ProtonKeyRequest | null {
  const p = keyPayload(app)
  return p && p.request.conversationId === conversationId && keyView(p).status === 'pending' ? p.request : null
}

/**
 * The certificate a save in this conversation's form found in place of the pinned one, while she has not said yes
 * to it: its fingerprint, for the question only she answers (tools/proton.ts).
 */
export function protonCertificateChange(app: App, conversationId: string): string | null {
  const p = keyPayload(app)
  if (!p || p.request.conversationId !== conversationId || keyView(p).status !== 'pending' || !p.changedCertificate) return null
  return p.trustCertificate === p.changedCertificate ? null : p.changedCertificate
}

/**
 * Opens the private form in a conversation (the tool calls it: nothing secret comes in). One form at a time: the
 * one already open there is kept, with its time renewed; one left open in another conversation closes.
 * `trustCertificate`: the fingerprint she just said yes to, and only that one.
 */
export function openProtonKey(app: App, input: { conversationId: string; humanMessageId?: string; email?: string; trustCertificate?: string }): ProtonKeyRequest {
  const prior = keyPayload(app)
  const expiresAt = new Date(Date.now() + KEY_KEEP_MS).toISOString()
  const ts = now()
  if (prior && keyView(prior).status === 'pending') {
    if (prior.request.conversationId === input.conversationId) {
      const next: KeyPayload = {
        request: { ...prior.request, ...(prior.request.email || !input.email ? {} : { email: input.email }), updatedAt: ts, expiresAt },
        humanMessageId: input.humanMessageId ?? prior.humanMessageId,
        ...(input.trustCertificate ?? prior.trustCertificate ? { trustCertificate: input.trustCertificate ?? prior.trustCertificate } : {}),
        ...(prior.changedCertificate ? { changedCertificate: prior.changedCertificate } : {}),
      }
      writeKey(app, next)
      return next.request
    }
    writeKey(app, { ...prior, request: { ...prior.request, status: 'cancelled', updatedAt: ts } })
  }
  const request: ProtonKeyRequest = { id: id('pkr'), conversationId: input.conversationId, status: 'pending', ...(input.email ? { email: input.email } : {}), token: randomUUID(), createdAt: ts, updatedAt: ts, expiresAt }
  writeKey(app, { request, humanMessageId: input.humanMessageId, ...(input.trustCertificate ? { trustCertificate: input.trustCertificate } : {}) })
  return request
}

function usableKey(app: App, requestId: string, token: unknown): KeyPayload {
  const p = keyPayload(app)
  if (!p || p.request.id !== requestId) throw new UserError(say('protonSetup.claveYaNo'), 404)
  if (p.request.token !== token || keyView(p).status !== 'pending') throw new UserError(say('protonSetup.claveYaNo'), 409)
  return p
}

/** The conversation hears how the form ended, in a turn of its own, as the continuation of what she asked. */
function tellConversation(app: App, p: KeyPayload, note: string, key: string) {
  try {
    app.runtime.resume(p.request.conversationId, note, 'proton-key', false, false, p.humanMessageId, key)
  } catch (e: any) {
    // The conversation is gone: what was saved stays saved, and `proton_connect` reads it the next time.
    log.warn('proton: the conversation could not be told how the form ended:', e?.message ?? e)
  }
}

const keySaves = new WeakMap<App, Map<string, Promise<{ saved: true; request: ProtonKeyRequest } | { saved: false; problem: ProtonKeyProblem }>>>()

/**
 * Her answer to the form: the password goes from this body to the Keychain (connectMail) and nowhere else: not to
 * the request, an event, the log or the conversation. The answer is «saved» or one fixed word for why not.
 */
export async function saveProtonKey(app: App, requestId: string, body: unknown) {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const p = usableKey(app, requestId, b.token)
  const flights = keySaves.get(app) ?? new Map()
  keySaves.set(app, flights)
  // A second tap while the first is being checked gets the first one's answer: one save, one turn.
  const running = flights.get(requestId)
  if (running) return running
  const work = (async () => {
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : ''
    const password = typeof b.password === 'string' ? b.password.trim() : ''
    if (!ADDRESS.test(email) || email.length > 254 || password.length < 8 || password.length > 1000 || email.includes(password)) throw new UserError(say('protonSetup.claveFaltanDatos'), 422)
    const outcome = await protonSetup(app).connectMail({ email, password, trustCertificate: p.trustCertificate })
    if (!outcome.ok) {
      if (outcome.problem === 'certificate' && outcome.fingerprint && p.changedCertificate !== outcome.fingerprint) {
        // Only she can say the new certificate is Bridge's: the question is hers, in the conversation, about this
        // very certificate. A yes she gave to another one before is spent.
        const { trustCertificate: _spent, ...rest } = p
        app.db.setSetting(KEY, { ...rest, changedCertificate: outcome.fingerprint })
        if (protonOffer(app)?.what === 'certificate') clearProtonOffer(app)
        tellConversation(app, p, KEY_NOTES.certificate, `proton-key:${requestId}:certificate:${normalizeFingerprint(outcome.fingerprint).slice(0, 16)}`)
      }
      return { saved: false as const, problem: outcome.problem }
    }
    if (protonOffer(app)?.what === 'certificate') clearProtonOffer(app)
    await protonSetup(app).forgetCopied(password).catch(() => false)
    const request: ProtonKeyRequest = { ...p.request, status: 'saved', email, updatedAt: now() }
    writeKey(app, { request })
    log.info('proton: mail connected from the conversation form')
    tellConversation(app, p, KEY_NOTES.saved(outcome.detail), `proton-key:${requestId}`)
    return { saved: true as const, request }
  })().finally(() => flights.delete(requestId))
  flights.set(requestId, work)
  return work
}

/** «Ahora no»: the form leaves; nothing was kept. */
export function cancelProtonKey(app: App, requestId: string, body: unknown): ProtonKeyRequest {
  const p = usableKey(app, requestId, (body as { token?: unknown } | null)?.token)
  const next: KeyPayload = { ...p, request: { ...p.request, status: 'cancelled', updatedAt: now() } }
  writeKey(app, next)
  return next.request
}

export interface ProtonRoute {
  method: string
  path: string
  handler: (ctx: { params: Record<string, string>; query: URLSearchParams; body: any; prove: () => void; who?: { kind: string } }) => unknown
  desktopOnly?: boolean
}

export function protonRoutes(app: App): ProtonRoute[] {
  const P = '/api/connectors/proton'
  const s = () => protonSetup(app)
  return [
    // The sign-in links (Pass, Drive) go only to the Mac: whoever opens one first binds the connection to their account.
    { method: 'GET', path: `${P}/status`, handler: async ({ who }) => {
      const st: any = await s().status()
      if (who?.kind === 'desktop') return st
      return { ...st, drive: { ...st.drive, signIn: st.drive.signIn && { ...st.drive.signIn, url: null } }, pass: { ...st.pass, signIn: st.pass.signIn && { ...st.pass.signIn, url: null } } }
    } },
    // Her own choice of products, from the Mac or from her paired phone: no Face ID or Mac-only step (her rule of 11 Nov).
    { method: 'PUT', path: `${P}/products`, handler: ({ body }) => s().setProducts(body.products) },
    { method: 'POST', path: `${P}/install/:component`, handler: ({ params }) => s().install(params.component!), desktopOnly: true },
    { method: 'POST', path: `${P}/install/bridge/confirm`, handler: () => s().confirmBridge(), desktopOnly: true },
    { method: 'POST', path: `${P}/open/:app`, handler: ({ params }) => s().open(params.app!), desktopOnly: true },
    { method: 'PUT', path: `${P}/mail`, handler: ({ body }) => s().saveMail(body), desktopOnly: true },
    { method: 'PUT', path: `${P}/calendar`, handler: ({ body }) => s().saveCalendars(body.links), desktopOnly: true },
    { method: 'POST', path: `${P}/drive/login`, handler: () => s().driveLogin(), desktopOnly: true },
    { method: 'PUT', path: `${P}/drive/folder`, handler: ({ body }) => s().setDriveFolder(body.folder), desktopOnly: true },
    { method: 'POST', path: `${P}/pass/login`, handler: () => s().passLogin(), desktopOnly: true },
    { method: 'GET', path: `${P}/pass/vaults`, handler: () => s().passVaults(), desktopOnly: true },
    { method: 'POST', path: `${P}/pass/agent`, handler: ({ body }) => s().createPassAgent(body.vaults), desktopOnly: true },
    { method: 'GET', path: `${P}/pass/items`, handler: ({ query }) => s().passItems(query.get('q') ?? '') },
    { method: 'POST', path: `${P}/pass/link`, handler: ({ body }) => s().linkPassLogin(body), desktopOnly: true },
    { method: 'POST', path: `${P}/test`, handler: () => s().test(), desktopOnly: true },
    { method: 'DELETE', path: P, handler: () => s().disconnect(), desktopOnly: true },
    // The private form of a conversation (tools/proton.ts opens it). Sent from a phone, the password is something
    // Faro can then use: her proof, as for the Cofre (api/http.ts, prove()); the Mac app passes.
    { method: 'GET', path: `${P}/key-request`, handler: ({ query }) => ({ request: protonKeyRequest(app, query.get('conversation') ?? '') }) },
    {
      method: 'POST',
      path: `${P}/key-request/:id/save`,
      handler: ({ params, body, prove }) => {
        prove()
        return saveProtonKey(app, params.id!, proofBody(body))
      },
    },
    { method: 'POST', path: `${P}/key-request/:id/cancel`, handler: ({ params, body }) => cancelProtonKey(app, params.id!, body) },
  ]
}
