import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative } from 'node:path'

export interface PassPackageIdentity { id: string; version: string }
export interface PassWorkingCopy { directory: string; digest: string; dispose(): Promise<void> }

const invalid = () => new Error('PASS_PACKAGE_INVALID')
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const inside = (parent: string, path: string) => { const rel = relative(parent, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) }

async function file(path: string): Promise<Buffer> {
  // Never dereference a file link, including one substituted after the directory scan.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw invalid()
    const bytes = await handle.readFile(), after = await handle.stat()
    if (before.size !== bytes.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw invalid()
    return bytes
  } finally { await handle.close() }
}

function identity(bytes: Buffer, expected: PassPackageIdentity) {
  const manifest = JSON.parse(bytes.toString('utf8'))
  if (typeof manifest.key !== 'string' || manifest.version !== expected.version) throw invalid()
  const id = hash(Buffer.from(manifest.key, 'base64')).slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)))
  if (id !== expected.id) throw invalid()
}

/** Only this dedicated child directory is managed here. Chromium's session storage is never touched. */
async function privateDirectory(path: string) {
  try { await mkdir(path, { mode: 0o700 }) } catch (e: any) { if (e.code !== 'EEXIST') throw e }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077 || (process.getuid && info.uid !== process.getuid())) throw invalid()
}

/** Faro's runtimes folder in the data folder (the server makes it too): a real folder of Faro's own, never a link. */
async function ownDirectory(path: string) {
  try { await mkdir(path, { mode: 0o755 }) } catch (e: any) { if (e.code !== 'EEXIST') throw e }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) throw invalid()
}

/**
 * Where the working copies live: <data>/runtimes, which every box closes to writes (server/src/tools/seatbelt.ts
 * faroClosed().readOnly: «read and run, never changed»), the terminal's in «Automático» included. Chromium reads an
 * unpacked extension's files from disk each time a page of it loads, and nothing checks them again after this: in a
 * folder a box could write, code put there would run inside Pass with her vault open.
 */
export const passWorkingRoot = (profile: string) => join(profile, 'runtimes', 'proton-pass-extension')
const liveCopies = new Set<string>()

/** Restart cleanup owns only this private cache, never Chromium profiles or copies still in use. */
export async function sweepPassPackages(userData: string): Promise<void> {
  const profile = await realpath(userData), root = passWorkingRoot(profile)
  try {
    const rootInfo = await lstat(root)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || rootInfo.mode & 0o077 || (process.getuid && rootInfo.uid !== process.getuid()) || await realpath(root) !== root) return
    for (const name of await readdir(root)) {
      const directory = join(root, name)
      if (liveCopies.has(directory)) continue
      const owned = await lstat(directory)
      const currentRoot = await lstat(root), current = await lstat(directory)
      if (liveCopies.has(directory) || await realpath(root) !== root || currentRoot.dev !== rootInfo.dev || currentRoot.ino !== rootInfo.ino) continue
      if (current.dev !== owned.dev || current.ino !== owned.ino) continue
      if (current.isSymbolicLink()) await unlink(directory)
      else if (current.isDirectory()) await rm(directory, { recursive: true, force: true })
    }
  } catch (e: any) { if (e.code !== 'ENOENT') throw e }
}

async function tree(root: string, destination?: string) {
  const entries: (string | number)[][] = []
  async function visit(dir: string, prefix: string) {
    const info = await lstat(dir)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dir) !== dir) throw invalid()
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name), rel = prefix ? `${prefix}/${name}` : name, stat = await lstat(path)
      if (stat.isSymbolicLink()) throw invalid()
      if (stat.isDirectory()) {
        entries.push([rel, 'directory'])
        if (destination) await mkdir(join(destination, rel), { mode: 0o700 })
        await visit(path, rel)
      } else {
        if (!stat.isFile()) throw invalid()
        const bytes = await file(path)
        entries.push([rel, bytes.length, hash(bytes)])
        if (destination) {
          const output = await open(join(destination, rel), 'wx', 0o600)
          try { await output.writeFile(bytes) } finally { await output.close() }
        }
      }
    }
  }
  await visit(root, '')
  return hash(JSON.stringify(entries))
}

/** Chromium may remove _metadata from unpacked extensions. Give every load its own verified disposable
 * assets, never a signed bundle or a shared mutable cache. The manifest key and caller's Session stay intact. */
export async function preparePassPackage(source: string, userData: string, expected: PassPackageIdentity): Promise<PassWorkingCopy> {
  if (!/^[a-p]{32}$/.test(expected.id) || !/^\d+(?:\.\d+){1,3}$/.test(expected.version)) throw invalid()
  const sourceInfo = await lstat(source), userInfo = await lstat(userData)
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink() || !userInfo.isDirectory() || userInfo.isSymbolicLink()) throw invalid()
  const signed = await realpath(source), profile = await realpath(userData)
  if (inside(signed, profile)) throw invalid()
  identity(await file(join(signed, 'manifest.json')), expected)
  const root = passWorkingRoot(profile)
  await ownDirectory(join(profile, 'runtimes')); await privateDirectory(root)
  // A fresh path prevents both stale code on upgrade and interference between sessions or concurrent loads.
  const directory = await mkdtemp(join(root, `${expected.version}-`)), owned = await lstat(directory)
  liveCopies.add(directory)
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      // Refuse an exchanged ancestor; never recurse into a profile or a link substituted for our copy.
      if (await realpath(root) !== root) return
      const current = await lstat(directory)
      if (current.isSymbolicLink()) { await unlink(directory); return }
      if (current.dev !== owned.dev || current.ino !== owned.ino) return
      await rm(directory, { recursive: true, force: true })
    } catch (e: any) { if (e.code !== 'ENOENT') throw e }
    finally { liveCopies.delete(directory) }
  }
  try {
    const digest = await tree(signed, directory)
    identity(await file(join(directory, 'manifest.json')), expected)
    if (await tree(signed) !== digest || await tree(directory) !== digest) throw invalid()
    return { directory, digest, dispose }
  } catch (error) { await dispose(); throw error }
}
