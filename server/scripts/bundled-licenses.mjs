// What a bundle holds inside itself. @actual-app/api's dist/index.js is one file that inlines other packages
// (HyperFormula, date-fns, chevrotain…): its source map names every file it was made from. Their code travels in the
// app, so their license texts must too (scripts/licenses.mjs reads the folder this writes with --copied).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const LICENSE_FILE = /^(un)?licen[cs]e|^copying|^notice|^patents|^copyright/i
const NOT_TEXT = /\.(go|[cm]?js|ts|json|py|c|h|cc|swift|sh|ya?ml|map)$/i

/** The npm packages a source map says went into its bundle (Actual's own core and crdt, which sit in the map as the
 *  loot-core and crdt sources of its monorepo, among them), without the package the bundle belongs to. */
export function bundledPackages(map, own) {
  const names = new Set()
  for (const source of map.sources ?? []) {
    const at = source.lastIndexOf('node_modules/')
    if (at >= 0) {
      const rest = source.slice(at + 'node_modules/'.length).split('/')
      names.add(rest[0].startsWith('@') ? rest.slice(0, 2).join('/') : rest[0])
    } else if (/^(\.\.\/)+loot-core\//.test(source)) names.add('@actual-app/core')
    else if (/^(\.\.\/)+crdt\//.test(source)) names.add('@actual-app/crdt')
  }
  names.delete(own)
  return [...names].sort()
}

/**
 * Writes `<outDir>/<name>/` (package.json and the license files, or the README when there is none: it may hold the
 * license section) for every package inlined in the bundle. `find(name)` is the installed folder of a package.
 * Throws when the map is missing or names a package that is not installed: its notice could not be carried.
 */
export function keepBundledLicenses({ mapFile, find, outDir, own = '@actual-app/api' }) {
  if (!existsSync(mapFile)) throw new Error(`${mapFile} is missing: what is bundled inside ${own}'s dist cannot be listed for the licenses`)
  const names = bundledPackages(JSON.parse(readFileSync(mapFile, 'utf8')), own)
  for (const name of names) {
    const dir = find(name)
    if (!dir) throw new Error(`${name} is bundled inside ${own} but is not installed (npm ci): its license cannot be carried`)
    const dest = join(outDir, name)
    mkdirSync(dest, { recursive: true })
    cpSync(join(dir, 'package.json'), join(dest, 'package.json'))
    const files = readdirSync(dir).filter((f) => LICENSE_FILE.test(f) && !NOT_TEXT.test(f) && statSync(join(dir, f)).isFile())
    for (const f of files.length ? files : readdirSync(dir).filter((f) => /^readme(\.md|\.markdown)?$/i.test(f))) cpSync(join(dir, f), join(dest, f))
  }
  return names
}
