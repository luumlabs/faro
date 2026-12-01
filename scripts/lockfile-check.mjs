#!/usr/bin/env node
/*
 * Whether the installed node_modules are the ones package-lock.json names: every package at its path, with that name
 * and version (a platform-specific optional one may be missing on a different platform). node_modules is gitignored, so no diff ever
 * shows it; a version to publish (desktop/scripts/release-mac.sh) refuses one installed for another branch or left
 * behind by an older install. It reads only package.json files and changes nothing.
 *
 *   node scripts/lockfile-check.mjs [<root>]    exit 0: they match; 1: what differs, on stderr
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** What differs between the lockfile under `root` and what is installed there (empty: nothing). */
export function lockfileDifferences(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  if (!lock.packages || typeof lock.packages !== 'object') return ['package-lock.json has no "packages" (lockfileVersion 2 or later is needed)']
  const out = []
  for (const [path, entry] of Object.entries(lock.packages)) {
    // The root and the workspaces themselves are this repository's own code; a link points at one of them.
    if (!path.includes('node_modules/') || entry.link) continue
    const file = join(root, path, 'package.json')
    if (!existsSync(file)) {
      // Optional platform packages carry native code too. Their absence is expected only on another platform;
      // requiring an explicit os/cpu also preserves npm's best-effort treatment of general optional dependencies.
      const matches = (values, current) => !values || (!values.includes(`!${current}`) && (values.every((v) => v.startsWith('!')) || values.includes(current)))
      const hostOptional = entry.optional && (entry.os || entry.cpu) && matches(entry.os, process.platform) && matches(entry.cpu, process.arch)
      if (!entry.optional || hostOptional) out.push(`${path}: not installed (the lockfile has ${entry.version})`)
      continue
    }
    let got
    try {
      got = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      out.push(`${path}: its package.json cannot be read`)
      continue
    }
    const name = entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    if (got.name !== name) out.push(`${path}: is ${got.name ?? '(no name)'}, the lockfile has ${name}`)
    else if (entry.version && got.version !== entry.version) out.push(`${path}: is ${got.version}, the lockfile has ${entry.version}`)
  }
  return out
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = resolve(process.argv[2] ?? '.')
  const diff = lockfileDifferences(root)
  if (diff.length) {
    for (const d of diff.slice(0, 40)) console.error(`lockfile: ${d}`)
    if (diff.length > 40) console.error(`lockfile: … and ${diff.length - 40} more`)
    process.exit(1)
  }
  console.log('lockfile: node_modules is what package-lock.json names')
}
