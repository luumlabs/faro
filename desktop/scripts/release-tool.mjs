// Faro for Mac release tooling (used by release-mac.sh; Node ≥ 22.18, which strips the types of update-core.ts).
//
//   node scripts/release-tool.mjs key [--init|--ensure]     the release key: create it the first time (--init/--ensure),
//                                                            check it pairs with desktop/package.json faro.updates.publicKey
//                                                            (written there when still empty), print the public key
//   node scripts/release-tool.mjs manifest --app <Faro.app> --zip <zip> --repo <owner/name> --tag <vX.Y.Z>
//                                          --notes-file <file> --out <dir>
//                                                            writes latest-mac.json and latest-mac.json.sig
//   node scripts/release-tool.mjs verify --dir <dir> [--app <Faro.app>]
//                                                            what an installed Faro will check, before uploading
//   node scripts/release-tool.mjs check-feed [--repo <owner/name>] [--expect-version <v>] [--download]
//                                                            after publishing: what an installed Faro sees, for real and
//                                                            anonymously (GitHub API → manifest → signature → the zip's
//                                                            size behind GitHub's redirect; --download: and its SHA-256).
//                                                            It asks the repos the build carries, in order, as a copy does;
//                                                            --repo and --expect-version must be what that finds
//
// manifest also takes --moved-to <owner/name>: installed copies remember it and look for releases there from then on
// (signed with the release key, like the rest of the manifest).
//
// Rotating the release key without stranding installed copies: create the new key, add its public half to
// faro.updates.publicKeys next to the current one, and publish one version still signed with the current key. Copies
// that install it trust both. Until copies that skipped it are expected to have moved on, sign every release with both:
// the new key as usual (FARO_RELEASE_KEY_FILE) and the old one with `manifest --also-sign-with <old key file>` (comma
// separated for several): latest-mac.json.sig then carries one line per key, and a copy that knows either accepts it.
// Copies built before multi-line signatures existed refuse a .sig with more than one line: this is for rotations
// planned once every copy carries a version that reads it. Then drop the old public key.
//
// The PRIVATE key never goes in the repository. Where it lives, in order: FARO_RELEASE_KEY (the PEM itself, for CI),
// FARO_RELEASE_KEY_FILE, else ~/Library/Application Support/Faro-release/update-ed25519.pem (folder 0700, file 0600).
// If it is lost, installed copies accept no more updates: a new key means installing one version by hand. Keep a
// copy somewhere safe (a password manager).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile, getRawHeader } from '@electron/asar'
import { carriedKeys, downloadVerified, fetchFromSources, feedMismatch, fileSha256, manifestMessage, MANIFEST_NAME, parseVersion, publicKeysFrom, SIGNATURE_NAME, signerOf, updateSources, validRepo, verifyManifest } from '../src/update-core.ts'
import { MANIFEST_NAME as FILES_LIST, missingFromRelease, verifyManifest as verifyFiles } from '../src/integrity.ts'

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkgFile = join(desktop, 'package.json')
const args = process.argv.slice(2)
const cmd = args[0]
const flag = (name) => args.includes(name)
const value = (name) => {
  const i = args.indexOf(name)
  return i > 0 && i + 1 < args.length ? args[i + 1] : undefined
}
const fail = (msg) => {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

const readPkg = () => JSON.parse(readFileSync(pkgFile, 'utf8'))
/** The release public keys a build carries, read exactly as the updater reads them (update-core.ts carriedKeys). */
const embeddedKeys = (pkg) => carriedKeys(pkg?.faro?.updates)
/** Where releases are published: faro.updates.repos (first), else faro.updates.repo. */
const releaseRepo = (pkg) => (Array.isArray(pkg?.faro?.updates?.repos) && pkg.faro.updates.repos[0]) || pkg?.faro?.updates?.repo || ''
function writePublicKey(publicKey) {
  const p = readPkg()
  p.faro ??= {}
  p.faro.updates ??= {}
  p.faro.updates.publicKey = publicKey
  writeFileSync(pkgFile, JSON.stringify(p, null, 2) + '\n')
}

const keyFile = () => resolve((process.env.FARO_RELEASE_KEY_FILE || join(homedir(), 'Library', 'Application Support', 'Faro-release', 'update-ed25519.pem')).replace(/^~(?=\/)/, homedir()))

function loadPrivateKey({ create, embedded = false }) {
  if (process.env.FARO_RELEASE_KEY) return { key: createPrivateKey(process.env.FARO_RELEASE_KEY), created: false, where: 'FARO_RELEASE_KEY' }
  const file = keyFile()
  if (!existsSync(file)) {
    // A build that already carries a public key has a key somewhere: a new one would pair with nothing and, with its
    // «guarda una copia», could take the place of the real backup.
    if (embedded) fail(`No está la clave de firma de versiones (${file}), y desktop/package.json ya lleva su clave pública: restaura tu copia de esa clave en esa ruta (o apunta a ella con FARO_RELEASE_KEY_FILE, o con FARO_RELEASE_KEY para el PEM). No creo una nueva: no sería la pareja de la que llevan las copias instaladas.`)
    if (!create) fail(`No está la clave de firma de versiones (${file}). Créala con: desktop/scripts/release-mac.sh --init-key`)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    chmodSync(dirname(file), 0o700)
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' })
    return { key: privateKey, created: true, where: file }
  }
  const mode = statSync(file).mode & 0o077
  if (mode) fail(`${file} lo pueden leer otros usuarios. Arréglalo con: chmod 600 "${file}"`)
  return { key: createPrivateKey(readFileSync(file, 'utf8')), created: false, where: file }
}

function publicOf(privateKey) {
  const key = privateKey.asymmetricKeyType === 'ed25519' ? privateKey : fail('La clave de firma no es Ed25519')
  return createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
}

function key() {
  const keys = embeddedKeys(readPkg())
  // A key is created only when desktop/package.json has no public key yet.
  const create = (flag('--init') || flag('--ensure')) && !keys.length
  const { key: priv, created, where } = loadPrivateKey({ create, embedded: keys.length > 0 })
  const pub = publicOf(priv)
  const embedded = keys.includes(pub) ? pub : keys[0] || ''
  if (created) {
    console.error(`✓ Clave de firma de versiones creada en ${where} (solo tú puedes leerla).`)
    console.error('  Guarda una copia en un lugar seguro: sin ella, las copias instaladas no aceptan más versiones.')
  }
  if (!embedded) {
    if (!create) fail('desktop/package.json no tiene faro.updates.publicKey. Ejecuta: desktop/scripts/release-mac.sh --init-key')
    writePublicKey(pub)
    console.error('✓ Clave pública guardada en desktop/package.json (faro.updates.publicKey). Haz commit de ese cambio.')
  } else if (embedded !== pub) {
    fail(`La clave de ${where} no es la pareja de ninguna clave pública de desktop/package.json (faro.updates.publicKey/publicKeys): las copias instaladas rechazarían esta versión.`)
  }
  console.log(pub)
}

function plist(app) {
  return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }))
}

function archs(app, executable) {
  const out = execFileSync('/usr/bin/lipo', ['-archs', join(app, 'Contents', 'MacOS', executable)], { encoding: 'utf8' }).trim()
  return out.split(/\s+/).filter(Boolean)
}

async function manifest() {
  const app = resolve(value('--app') ?? fail('falta --app'))
  const zip = resolve(value('--zip') ?? fail('falta --zip'))
  const repo = value('--repo') ?? fail('falta --repo')
  const tag = value('--tag') ?? fail('falta --tag')
  const out = resolve(value('--out') ?? fail('falta --out'))
  const notesFile = value('--notes-file')
  const movedTo = value('--moved-to')
  if (!validRepo(repo)) fail(`repositorio no válido: ${repo}`)
  if (movedTo !== undefined && !validRepo(movedTo)) fail(`--moved-to no válido: ${movedTo}`)
  const info = plist(app)
  const version = String(info.CFBundleShortVersionString)
  const build = Number(info.CFBundleVersion)
  if (!parseVersion(version)) fail(`versión no válida en la app: ${version}`)
  if (!Number.isSafeInteger(build)) fail(`número de build no válido en la app: ${info.CFBundleVersion}`)
  if (tag !== `v${version}`) fail(`la etiqueta ${tag} no es la de la app (v${version})`)
  const notes = notesFile ? readFileSync(notesFile, 'utf8').trim() : ''
  const name = basename(zip)
  // The release's signer goes in the signed manifest, so a copy built with another certificate knows it cannot
  // install this release before it downloads it (update-core.ts checkOffer).
  const team = (await signerOf(app)).team ?? fail('la app está firmada ad hoc: no hay equipo de firma que poner en el manifiesto (las copias instaladas la rechazarían)')
  const m = {
    schema: 1,
    product: 'faro-mac',
    bundleId: String(info.CFBundleIdentifier),
    version,
    build,
    notes,
    url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`,
    name,
    sha256: await fileSha256(zip),
    size: statSync(zip).size,
    minimumSystemVersion: String(info.LSMinimumSystemVersion || '11.0'),
    arch: archs(app, String(info.CFBundleExecutable)),
    publishedAt: new Date().toISOString(),
    team,
    ...(movedTo ? { movedTo } : {}),
  }
  const bytes = Buffer.from(JSON.stringify(m, null, 2) + '\n', 'utf8')
  const { key: priv } = loadPrivateKey({ create: false, embedded: embeddedKeys(readPkg()).length > 0 })
  const also = (value('--also-sign-with') ?? '').split(',').map((f) => f.trim()).filter(Boolean).map((f) => {
    if (!existsSync(f)) fail(`--also-sign-with: no existe ${f}`)
    return createPrivateKey(readFileSync(f, 'utf8'))
  })
  // One line per key: the main one first, then the others (rotation: a copy that knows either accepts the release).
  const signature = [priv, ...also].map((k) => sign(null, manifestMessage(bytes), k).toString('base64')).join('\n')
  // Check it the way the app will, with the public keys the app carries.
  verifyManifest(bytes, signature, publicKeysFrom(embeddedKeys(readPkg())))
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, MANIFEST_NAME), bytes)
  writeFileSync(join(out, SIGNATURE_NAME), signature + '\n')
  console.log(`✓ ${MANIFEST_NAME} firmado: Faro ${version} (${build}), ${(m.size / 1048576).toFixed(1)} MB, sha256 ${m.sha256.slice(0, 12)}…`)
}

async function verify() {
  const dir = resolve(value('--dir') ?? fail('falta --dir'))
  const app = value('--app') ? resolve(value('--app')) : undefined
  const bytes = readFileSync(join(dir, MANIFEST_NAME))
  const sig = readFileSync(join(dir, SIGNATURE_NAME), 'utf8')
  const keys = publicKeysFrom(embeddedKeys(readPkg()))
  const m = verifyManifest(bytes, sig, keys)
  console.log(`✓ firma del manifiesto válida (desktop/package.json)`)
  if (app) {
    // The app being published must carry the key that signs, or the version after it could not be verified.
    const inside = JSON.parse(extractFile(join(app, 'Contents', 'Resources', 'app.asar'), 'package.json').toString('utf8'))
    try {
      verifyManifest(bytes, sig, publicKeysFrom(embeddedKeys(inside)))
    } catch {
      fail('La app que vas a publicar lleva otra clave pública que desktop/package.json: las copias que la instalen no aceptarían la versión siguiente. Recompílala.')
    }
    // And all of them, with the same repos: a key or a repo the app lacks is a rotation or a move it will not follow.
    const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort())
    const repos = (pkg) => [...(Array.isArray(pkg?.faro?.updates?.repos) ? pkg.faro.updates.repos : []), pkg?.faro?.updates?.repo].filter((r) => typeof r === 'string' && r.trim())
    if (!same(embeddedKeys(inside), embeddedKeys(readPkg()))) fail('La app que vas a publicar no lleva todas las claves públicas de desktop/package.json (publicKey y publicKeys). Recompílala.')
    if (!same(repos(inside), repos(readPkg()))) fail('La app que vas a publicar no lleva los mismos repositorios de versiones que desktop/package.json. Recompílala.')
    console.log('✓ la app publicada lleva la misma clave pública')
  }
  const zip = join(dir, m.name)
  if (!existsSync(zip)) fail(`falta ${m.name}`)
  if (statSync(zip).size !== m.size) fail(`el tamaño de ${m.name} no coincide con el manifiesto`)
  if ((await fileSha256(zip)) !== m.sha256) fail(`el SHA-256 de ${m.name} no coincide con el manifiesto`)
  console.log(`✓ ${m.name}: tamaño y SHA-256 coinciden`)
  // Unzipped as the app will: one Faro.app, the signed version, a valid code signature.
  const tmp = mkdtempSync(join(tmpdir(), 'faro-release-verify-'))
  // Inside the try a failure throws (process.exit would skip the finally and leave ~600 MB in the temp folder).
  const refuse = (msg) => {
    throw new Error(msg)
  }
  try {
    execFileSync('/usr/bin/ditto', ['-x', '-k', zip, tmp])
    const apps = execFileSync('/bin/ls', [tmp], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    if (apps.length !== 1 || !apps[0].endsWith('.app')) refuse(`el zip debe traer solo Faro.app (trae: ${apps.join(', ')})`)
    const unzipped = join(tmp, apps[0])
    const info = plist(unzipped)
    if (info.CFBundleShortVersionString !== m.version || String(info.CFBundleVersion) !== String(m.build) || info.CFBundleIdentifier !== m.bundleId) refuse('la app del zip no es la versión del manifiesto')
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', unzipped], { stdio: 'pipe' })
    const req = execFileSync('/usr/bin/codesign', ['-d', '-r-', unzipped], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    if (!/anchor apple generic/.test(req)) refuse('la app del zip está firmada ad hoc: las copias instaladas la rechazarían')
    // The team the manifest announces is the one that signed the zip's app (copies of other builds are told by it).
    if (m.team !== (await signerOf(unzipped)).team) refuse(`el equipo de firma del manifiesto (${m.team ?? 'ninguno'}) no es el de la app del zip`)
    // Notarized: the ticket must have survived the zip.
    if (flag('--notarized')) {
      try {
        execFileSync('/usr/bin/xcrun', ['stapler', 'validate', unzipped], { stdio: 'pipe' })
      } catch {
        refuse('la app del zip no lleva el recibo de notarización grapado')
      }
    }
    console.log(`✓ ${apps[0]} del zip: Faro ${m.version} (${m.build}), firma de código válida`)
    // What the app checks itself when it opens: Electron, app.asar against Info.plist; main.ts, the rest of
    // Resources against the list inside app.asar (src/integrity.ts). A copy that fails either would not start.
    const asar = join(unzipped, 'Contents', 'Resources', 'app.asar')
    const header = createHash('sha256').update(getRawHeader(asar).headerString).digest('hex')
    if (info.ElectronAsarIntegrity?.['Resources/app.asar']?.hash !== header) refuse('app.asar no coincide con el hash de su Info.plist: Electron no abriría la app')
    const list = extractFile(asar, `dist/${FILES_LIST}`).toString('utf8')
    const files = await verifyFiles(join(unzipped, 'Contents', 'Resources'), list)
    if (!files.ok) refuse(`los archivos de la app del zip no son los de su ${FILES_LIST} (${files.mismatches.slice(0, 5).join(', ')}${files.mismatches.length > 5 ? '…' : ''}): no arrancaría`)
    // A part left out at build time (native/cua/prepare.sh skips Cua Driver without failing) would leave every copy
    // that updates without it.
    const missing = missingFromRelease(list)
    if (missing.length) refuse(`a la app del zip le falta ${missing.join(', ')}: las copias que se actualizaran lo perderían. Prepáralo (native/cua/prepare.sh para cua-driver) y vuelve a compilar.`)
    console.log(`✓ app.asar y los ${Object.keys(JSON.parse(list).files).length} archivos de su lista coinciden`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * What an installed Faro sees, for real: GitHub's API anonymously (no gh session, no token), the manifest and its
 * signature through their public download links, verified with the keys of desktop/package.json, and the zip behind
 * GitHub's redirect (its size; with --download, its SHA-256 too). The step nobody had walked (docs/profundidad/05 · U4).
 */
async function checkFeed() {
  const asked = value('--repo')
  if (asked !== undefined && !validRepo(asked)) fail(`repositorio no válido: ${asked}`)
  const updates = readPkg()?.faro?.updates ?? {}
  // The repos a copy carries, in order: it reads the first it can, and that answer is final (update-core.ts fetchFromSources).
  const { repos } = updateSources({ packaged: true, built: [...(Array.isArray(updates.repos) ? updates.repos : []), updates.repo] })
  const keys = publicKeysFrom(embeddedKeys(readPkg()))
  const userAgent = 'Faro-release-check'
  let feed
  try {
    feed = await fetchFromSources(repos.length ? repos : [asked ?? releaseRepo(readPkg())], { fetch: (url, init) => fetch(url, init), userAgent, keys })
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
  const repo = feed.repo
  if (!feed.manifest) fail(`${repo}: no hay ninguna versión publicada con ${MANIFEST_NAME} (las copias instaladas no ven nada nuevo)`)
  const m = feed.manifest
  const mismatch = feedMismatch({ repo: asked, found: feed, version: value('--expect-version'), carried: repos })
  if (mismatch) fail(mismatch)
  console.log(`✓ ${repo} ${feed.tag ?? ''}: manifiesto firmado de Faro ${m.version} (${m.build})${m.movedTo ? `, se muda a ${m.movedTo}` : ''}`)
  const res = await fetch(m.url, { method: 'HEAD', redirect: 'follow', headers: { 'User-Agent': userAgent } })
  if (!res.ok) fail(`el zip (${m.url}) respondió ${res.status}`)
  const size = Number(res.headers.get('content-length'))
  if (size !== m.size) fail(`el zip mide ${size} bytes y el manifiesto dice ${m.size}`)
  console.log(`✓ el zip se descarga sin sesión (${(size / 1048576).toFixed(1)} MB, tras la redirección de GitHub a ${new URL(res.url).host})`)
  if (flag('--download')) {
    const dir = mkdtempSync(join(tmpdir(), 'faro-feed-'))
    try {
      await downloadVerified({ url: m.url, dest: join(dir, m.name), size: m.size, sha256: m.sha256, fetch: (url, init) => fetch(url, init), userAgent })
      console.log('✓ descarga completa: tamaño y SHA-256 coinciden con el manifiesto')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

const commands = { key, manifest, verify, 'check-feed': checkFeed }
if (!commands[cmd]) {
  console.error('uso: release-tool.mjs key [--init] | manifest … | verify --dir <dir> [--app <Faro.app>] | check-feed [--repo owner/name] [--download]')
  process.exit(2)
}
try {
  await commands[cmd]()
} catch (e) {
  fail(e?.message ?? String(e))
}
