// The hash of an unpacked Proton Pass extension: every file's path and SHA-256, in path order. vendor-pass.mjs pins
// the hash of the audited tree, so a folder changed after it was unpacked is never signed into the app.
// faro-source.json and LICENSE are Faro's own additions to the folder and are left out.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const OURS = new Set(['faro-source.json', 'LICENSE'])

export function treeHash(dir) {
  const lines = []
  const walk = (rel) => {
    for (const entry of readdirSync(join(dir, rel)).sort()) {
      const path = rel ? `${rel}/${entry}` : entry
      if (!rel && OURS.has(entry)) continue
      const stat = lstatSync(join(dir, path))
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) lines.push(`${path}\0${createHash('sha256').update(readFileSync(join(dir, path))).digest('hex')}\n`)
      else throw new Error(`${path} is neither a file nor a folder`)
    }
  }
  walk('')
  return createHash('sha256').update(lines.join('')).digest('hex')
}
