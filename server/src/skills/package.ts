import { sha256 } from '../util.ts'
import { posix } from 'node:path'
import { parseSkill } from './format.ts'
import type { SkillVersion } from './store.ts'

/** Complete, deterministic package migration. Existing destination files are never overwritten. */
export function mergePackage(name: string, source: SkillVersion, destination: SkillVersion): { version: SkillVersion; paths: Record<string, string> } {
  const paths: Record<string, string> = {}
  // A generated name must not steal a source path which has not been visited yet.
  const reserved = new Set([...Object.keys(destination.files), ...Object.keys(source.files)])
  const allocate = (path: string, content: string) => {
    const [directory, filename] = path.split('/') as [string, string]
    const dot = filename.lastIndexOf('.')
    const extension = dot > 0 ? filename.slice(dot) : ''
    const stem = dot > 0 ? filename.slice(0, dot) : filename
    const hash = sha256(`${name}|${path}|${content}`).slice(0, 10)
    for (let i = 0; ; i++) {
      const tag = `-${hash}${i ? `-${i}` : ''}`
      const suffix = tag + (tag.length + extension.length < 64 ? extension : '')
      const candidate = `${directory}/${`${name}-${stem}`.slice(0, 64 - suffix.length)}${suffix}`
      if (!reserved.has(candidate)) { reserved.add(candidate); return candidate }
    }
  }
  for (const [path, content] of Object.entries(source.files)) {
    paths[path] = destination.files[path] === undefined || destination.files[path] === content ? path : allocate(path, content)
    reserved.add(paths[path]!)
  }
  const names = [...new Set([...Object.keys(paths), ...Object.keys(paths).map(path => posix.basename(path)), 'SKILL.md'])]
    .sort((a, b) => b.length - a.length).map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  // Resolve each reference in its original file before expressing it relative to the copied file. The same rule
  // covers Markdown links/definitions, code spans and plain package paths; URI paths are deliberately excluded.
  const uri = '(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)[^\\s<>"\'()\\[\\]]+'
  const links = new RegExp(`${uri}|(?<![a-zA-Z0-9_/:.@%+-])(?:\\.\\.?/)*(?:${names.join('|')})(?![a-zA-Z0-9_/-]|\\.[a-zA-Z0-9])`, 'g')
  let bodyPath = 'SKILL.md'
  const rewrite = (text: string, from: string, to: string) => text.replace(links, reference => {
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(reference)) return reference
    const relative = posix.normalize(posix.join(posix.dirname(from), reference))
    const original = relative === 'SKILL.md' || paths[relative] ? relative : reference
    const target = original === 'SKILL.md' ? bodyPath : paths[original]
    return target ? posix.relative(posix.dirname(to), target) : reference
  })
  const body = parseSkill(source.content).body.trim()
  // Individual matching lines cannot prove that a procedure is represented: headings, order and grouping carry
  // meaning. Keep the complete body as one reference unless the destination already contains that exact unit.
  const represented = destination.content.includes(body)
    && Object.entries(paths).every(([from, to]) => from === to)
  if (!represented) {
    const base = `references/${name.slice(0, 61)}.md`
    bodyPath = !reserved.has(base) ? base : allocate(base, body)
    reserved.add(bodyPath)
  }
  // A byte-identical shared file may refer to another source file that was renamed. In that case it needs its own
  // destination too. Each pass gives at least one shared file a private name, so this reaches a fixed point.
  for (;;) {
    let changed = false
    for (const [path, content] of Object.entries(source.files)) {
      const target = paths[path]!
      if (destination.files[target] !== undefined && destination.files[target] !== rewrite(content, path, target)) {
        paths[path] = allocate(path, content)
        changed = true
      }
    }
    if (bodyPath === 'SKILL.md' && Object.entries(paths).some(([from, to]) => from !== to)) {
      const base = `references/${name.slice(0, 61)}.md`
      bodyPath = !reserved.has(base) ? base : allocate(base, body)
      reserved.add(bodyPath)
      changed = true
    }
    if (!changed) break
  }
  const files = { ...destination.files }
  for (const [path, content] of Object.entries(source.files)) files[paths[path]!] = rewrite(content, path, paths[path]!)
  let content = destination.content
  // Preserve any material not already represented, with its links now rooted in the destination package. The
  // curator can distil this reference later; it never has to choose between consolidation and losing a procedure.
  if (bodyPath !== 'SKILL.md') {
    files[bodyPath] = rewrite(body, 'SKILL.md', bodyPath)
    content = `${content.trimEnd()}\n\n## Procedimientos conservados\n- ${name}: [procedimiento y detalles](${bodyPath}).\n`
  }
  return { version: { content, files }, paths }
}

/** A ledgered merge records path forwarding without another persistence store. */
export function mergeNote(into: string, paths: Record<string, string>, eventId: string): string {
  return JSON.stringify({ absorbedInto: into, files: paths, destinationEventId: eventId })
}

export function parseMergeNote(note: string): { absorbedInto?: string; files?: Record<string, string>; destinationEventId?: string } {
  try {
    const value = JSON.parse(note)
    if (!value || typeof value !== 'object') return {}
    return { absorbedInto: typeof value.absorbedInto === 'string' ? value.absorbedInto : undefined, files: value.files && typeof value.files === 'object' && Object.values(value.files).every(v => typeof v === 'string') ? value.files : undefined, destinationEventId: typeof value.destinationEventId === 'string' ? value.destinationEventId : undefined }
  } catch { return {} }
}
