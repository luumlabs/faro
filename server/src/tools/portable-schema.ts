import { objectSchema } from '../util.ts'

/*
 * A connector's tool schema as the model providers take it. MCP servers write their schemas for the validator they
 * know (draft-07, zod-to-json-schema, hand-written), and Anthropic and OpenAI check `input_schema` / `parameters`
 * against JSON Schema 2020-12 before they look at the request: one tuple `items: [...]`, one boolean
 * `exclusiveMinimum`, one `required: true` makes the whole request a 400 for every agent that has the connector, with
 * nothing in it to say which tool did it.
 *
 * `portableSchema` says the same thing in 2020-12 and drops the pieces that mean nothing there (an unresolvable
 * reference, a constraint of the wrong type, a pattern that is no regular expression). It only ever loosens or
 * renames: no tool, no property and no way of calling it goes away.
 */

const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'])
/** Keywords whose value is one schema. */
const SCHEMA = ['additionalProperties', 'additionalItems', 'items', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties', 'contentSchema']
/** Keywords whose value is a list of schemas. */
const SCHEMAS = ['allOf', 'anyOf', 'oneOf', 'prefixItems']
/** Keywords whose value maps names to schemas. */
const SCHEMA_MAP = ['properties', 'patternProperties', '$defs', 'dependentSchemas']
const COUNTS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains']
const BOUNDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']
const MAX_DEPTH = 40

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function regex(source: unknown): boolean {
  if (typeof source !== 'string') return false
  try {
    new RegExp(source, 'u')
    return true
  } catch {
    return false
  }
}

/** A number the way a sloppy server wrote it: 3 or «3». */
function numberOf(v: unknown): number | undefined {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

/** A schema in a list or under a name: an object, as providers do not all take a bare true or false there. */
function named(value: unknown, depth: number): unknown {
  return value === true ? {} : value === false ? { not: {} } : node(value, depth)
}

function node(value: unknown, depth: number): unknown {
  if (typeof value === 'boolean' && depth <= MAX_DEPTH) return value
  if (depth > MAX_DEPTH || !isObject(value)) return {}
  const s = { ...value }
  delete s.$schema
  if (typeof s.$id !== 'string') delete s.$id
  if (typeof s.$ref === 'string') s.$ref = s.$ref.replace(/^#\/definitions\//, '#/$defs/')
  else delete s.$ref

  // definitions (draft-07) is $defs; a tuple's items is prefixItems and its additionalItems is items.
  if (isObject(s.definitions)) {
    s.$defs = { ...(isObject(s.$defs) ? s.$defs : {}), ...s.definitions }
  }
  delete s.definitions
  if (Array.isArray(s.items)) {
    s.prefixItems = s.items
    if (s.additionalItems !== undefined) s.items = s.additionalItems
    else delete s.items
    delete s.additionalItems
  } else delete s.additionalItems
  if (isObject(s.dependencies)) {
    const required: Record<string, string[]> = {}
    const schemas: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(s.dependencies)) {
      if (Array.isArray(v)) required[k] = v.filter((x): x is string => typeof x === 'string')
      else schemas[k] = v
    }
    if (Object.keys(required).length && !isObject(s.dependentRequired)) s.dependentRequired = required
    if (Object.keys(schemas).length && !isObject(s.dependentSchemas)) s.dependentSchemas = schemas
  }
  delete s.dependencies

  // Draft-04 style exclusive bounds: a flag next to the bound, in 2020-12 the bound itself.
  for (const [flag, bound] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']] as const) {
    if (typeof s[flag] !== 'boolean') continue
    const limit = numberOf(s[bound])
    if (s[flag] && limit !== undefined) {
      s[flag] = limit
      delete s[bound]
    } else delete s[flag]
  }

  for (const k of COUNTS) {
    if (!(k in s)) continue
    const n = numberOf(s[k])
    if (n === undefined || !Number.isInteger(n) || n < 0) delete s[k]
    else s[k] = n
  }
  for (const k of BOUNDS) {
    if (!(k in s)) continue
    const n = numberOf(s[k])
    if (n === undefined) delete s[k]
    else s[k] = n
  }
  if ('multipleOf' in s) {
    const n = numberOf(s.multipleOf)
    if (n === undefined || n <= 0) delete s.multipleOf
    else s.multipleOf = n
  }
  if ('pattern' in s && !regex(s.pattern)) delete s.pattern
  for (const k of ['format', 'title', 'description', '$anchor', '$comment']) if (k in s && typeof s[k] !== 'string') delete s[k]
  if ('required' in s) {
    if (Array.isArray(s.required)) s.required = s.required.filter((x): x is string => typeof x === 'string')
    else delete s.required
  }
  if ('enum' in s && !Array.isArray(s.enum)) delete s.enum
  if ('type' in s) {
    const kinds = (Array.isArray(s.type) ? s.type : [s.type]).filter((t): t is string => typeof t === 'string' && TYPES.has(t))
    if (!kinds.length) delete s.type
    else s.type = Array.isArray(s.type) ? [...new Set(kinds)] : kinds[0]
  }

  for (const k of SCHEMA) if (k in s) s[k] = node(s[k], depth + 1)
  for (const k of SCHEMAS) {
    if (!(k in s)) continue
    if (Array.isArray(s[k]) && (s[k] as unknown[]).length) s[k] = (s[k] as unknown[]).map((v) => named(v, depth + 1))
    else delete s[k]
  }
  for (const k of SCHEMA_MAP) {
    if (!(k in s)) continue
    if (!isObject(s[k])) delete s[k]
    else {
      const entries = Object.entries(s[k] as Record<string, unknown>).filter(([name]) => k !== 'patternProperties' || regex(name))
      s[k] = Object.fromEntries(entries.map(([name, v]) => [name, named(v, depth + 1)]))
    }
  }
  return s
}

/** Where a `#/…` reference points in `root` (JSON Pointer), or undefined. */
function pointed(root: unknown, ref: string): unknown {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return undefined
  let at: unknown = root
  for (const raw of ref.slice(2).split('/')) {
    let key: string
    try {
      key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~')
    } catch {
      return undefined
    }
    if (!(isObject(at) || Array.isArray(at)) || !Object.hasOwn(at, key)) return undefined
    at = (at as Record<string, unknown>)[key]
  }
  return at
}

/** Drops the references that lead nowhere: another document, an anchor, a place that is not a schema. */
function resolved(value: unknown, root: unknown, depth = 0): unknown {
  if (!isObject(value) || depth > MAX_DEPTH) return value
  const s: Record<string, unknown> = { ...value }
  if (typeof s.$ref === 'string') {
    const target = pointed(root, s.$ref)
    if (!isObject(target) && typeof target !== 'boolean') delete s.$ref
  }
  for (const k of SCHEMA) if (k in s) s[k] = resolved(s[k], root, depth + 1)
  for (const k of SCHEMAS) if (Array.isArray(s[k])) s[k] = (s[k] as unknown[]).map((v) => resolved(v, root, depth + 1))
  for (const k of SCHEMA_MAP) if (isObject(s[k])) s[k] = Object.fromEntries(Object.entries(s[k] as Record<string, unknown>).map(([name, v]) => [name, resolved(v, root, depth + 1)]))
  return s
}

/** `inputSchema` of a connector's tool in the dialect the providers check, never throwing: at worst, no parameters. */
export function portableSchema(schema: unknown): Record<string, unknown> {
  try {
    const base = objectSchema(schema)
    const cleaned = node(base, 0)
    return objectSchema(resolved(cleaned, cleaned))
  } catch {
    return { type: 'object', properties: {} }
  }
}
