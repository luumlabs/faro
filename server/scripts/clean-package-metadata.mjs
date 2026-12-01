// Run on staged runtime packages after extracting their licenses. npm does not
// need contributor contact records to resolve modules or execute package scripts.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const fields = ['author', 'authors', 'contributors', 'maintainers', '_npmUser', '_maintainers']

function pointsToGitHub(value) {
  const url = typeof value === 'string' ? value : value?.url
  return typeof url === 'string' && /(?:^github:|(?:^|[\/@])github\.com[:/]|^https?:\/\/[^/]+\.github\.io(?:\/|$))/i.test(url)
}

export function stripContacts(manifest) {
  let changed = false
  for (const field of fields) {
    if (!Object.hasOwn(manifest, field)) continue
    delete manifest[field]
    changed = true
  }
  if (manifest.bugs && typeof manifest.bugs === 'object' && Object.hasOwn(manifest.bugs, 'email')) {
    delete manifest.bugs.email
    changed = true
  }
  // These links are optional publication metadata. Module names, versions,
  // dependency resolution and license notices use their original values.
  for (const field of ['repository', 'homepage', 'bugs', 'funding']) {
    const value = manifest[field]
    if (field === 'funding' && Array.isArray(value)) {
      const kept = value.filter(link => !pointsToGitHub(link))
      if (kept.length === value.length) continue
      if (kept.length) manifest[field] = kept
      else delete manifest[field]
    } else {
      const shorthand = field === 'repository' && typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value)
      if (!pointsToGitHub(value) && !shorthand) continue
      delete manifest[field]
    }
    changed = true
  }
  return changed
}

async function clean(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await clean(path)
    } else if (entry.isFile() && entry.name === 'package.json') {
      const manifest = JSON.parse(await readFile(path, 'utf8'))
      if (stripContacts(manifest)) {
        await writeFile(path, JSON.stringify(manifest, null, 2) + '\n')
      }
    }
  }
}

if (import.meta.main) {
  if (process.argv.length < 3) throw new Error('Pass at least one staged package directory.')
  for (const directory of process.argv.slice(2)) await clean(directory)
}
