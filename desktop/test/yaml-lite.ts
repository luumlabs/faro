/*
 * The subset of YAML the CI workflow uses (maps, lists, `|` blocks, `[a, b]`, comments): there is no YAML package to
 * install offline, and the workflow cannot run while the repository is private, so the tests read it with this.
 */

export type Yaml = string | Yaml[] | { [key: string]: Yaml }
interface Line {
  indent: number
  text: string
  at: number
}

/** The subset of YAML the workflow uses. Throws on what a real parser refuses here: tabs, a repeated key, a lost indent. */
export function parseYaml(source: string): Yaml {
  const raw = source.split('\n')
  const lines: Line[] = []
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i]!
    if (/\t/.test(row.match(/^\s*/)![0])) throw new Error(`line ${i + 1}: a tab in the indentation`)
    if (!row.trim() || row.trim().startsWith('#')) continue
    const indent = row.length - row.trimStart().length
    const text = row.trim()
    lines.push({ indent, text, at: i + 1 })
    // A block scalar (`run: |`): what follows, deeper than its key, is text, comments and blank lines included.
    if (/(^|:\s|-\s)[|>][+-]?$/.test(text)) {
      const body: string[] = []
      let j = i + 1
      while (j < raw.length && (!raw[j]!.trim() || raw[j]!.length - raw[j]!.trimStart().length > indent)) body.push(raw[j++]!)
      const inner = Math.min(...body.filter((b) => b.trim()).map((b) => b.length - b.trimStart().length), Infinity)
      lines.push({ indent: indent + 1, text: `\0${body.map((b) => b.slice(Number.isFinite(inner) ? inner : 0)).join('\n').trimEnd()}`, at: i + 2 })
      i = j - 1
    }
  }
  let pos = 0
  const scalar = (v: string): Yaml => {
    v = v.trim()
    if (v.startsWith('[') && v.endsWith(']')) return v.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean)
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
    // A trailing comment on a plain scalar (` # …`).
    return v.replace(/\s+#.*$/, '')
  }
  const node = (indent: number): Yaml => {
    const first = lines[pos]
    if (!first || first.indent !== indent) throw new Error(`line ${first?.at ?? 'end'}: expected an indent of ${indent}`)
    return first.text.startsWith('- ') || first.text === '-' ? sequence(indent) : mapping(indent)
  }
  const sequence = (indent: number): Yaml => {
    const out: Yaml[] = []
    while (pos < lines.length && lines[pos]!.indent === indent && (lines[pos]!.text.startsWith('- ') || lines[pos]!.text === '-')) {
      const rest = lines[pos]!.text.slice(1).trim()
      // `- key: value` opens a map whose keys line up after the dash.
      if (/^[\w-]+:(\s|$)/.test(rest)) {
        lines[pos] = { ...lines[pos]!, indent: indent + 2, text: rest }
        out.push(mapping(indent + 2))
      } else {
        pos++
        out.push(scalar(rest))
      }
    }
    return out
  }
  const mapping = (indent: number): Yaml => {
    const out: { [key: string]: Yaml } = {}
    while (pos < lines.length && lines[pos]!.indent === indent && !lines[pos]!.text.startsWith('- ')) {
      const { text, at } = lines[pos]!
      const m = /^([^\s:#][^:]*?):(?:\s+(.*))?$/.exec(text)
      if (!m) throw new Error(`line ${at}: not a «key: value» line: ${text}`)
      const key = m[1]!.replace(/^["']|["']$/g, '')
      if (key in out) throw new Error(`line ${at}: the key «${key}» is repeated`)
      pos++
      const value = m[2]
      if (value === undefined || value === '') {
        const next = lines[pos]
        if (next && next.indent > indent) out[key] = node(next.indent)
        else if (next && next.indent === indent && next.text.startsWith('- ')) out[key] = sequence(indent)
        else out[key] = ''
      } else if (/^[|>][+-]?$/.test(value)) {
        out[key] = lines[pos]!.text.slice(1)
        pos++
      } else {
        out[key] = scalar(value)
      }
    }
    return out
  }
  const root = node(lines[0]!.indent)
  if (pos < lines.length) throw new Error(`line ${lines[pos]!.at}: unexpected indentation`)
  return root
}
