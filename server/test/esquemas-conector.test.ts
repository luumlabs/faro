import { test } from 'node:test'
import assert from 'node:assert/strict'
import { portableSchema } from '../src/tools/portable-schema.ts'

// Audit 3, B013: a connector's schema is sent to the model providers in the dialect they check (JSON Schema 2020-12).
// The same text, said the way 2020-12 says it; nothing a tool could be called with goes away.

const object = (properties: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({ type: 'object', properties, ...rest })

test('a tuple, draft-04 exclusive bounds and `dependencies` are said the 2020-12 way', () => {
  const out: any = portableSchema(object({
    pair: { type: 'array', items: [{ type: 'string' }, { type: 'number' }], additionalItems: { type: 'boolean' } },
    open: { type: 'array', items: [{ type: 'string' }], additionalItems: false },
    low: { type: 'number', minimum: 1, exclusiveMinimum: true },
    high: { type: 'number', maximum: 9, exclusiveMaximum: false },
    plain: { type: 'number', exclusiveMinimum: 2 },
  }, { dependencies: { a: ['b'], c: { required: ['d'] } }, $schema: 'http://json-schema.org/draft-07/schema#' }))
  assert.deepEqual(out.properties.pair, { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: { type: 'boolean' } })
  assert.deepEqual(out.properties.open, { type: 'array', prefixItems: [{ type: 'string' }], items: false })
  assert.deepEqual(out.properties.low, { type: 'number', exclusiveMinimum: 1 })
  assert.deepEqual(out.properties.high, { type: 'number', maximum: 9 })
  assert.deepEqual(out.properties.plain, { type: 'number', exclusiveMinimum: 2 })
  assert.deepEqual(out.dependentRequired, { a: ['b'] })
  assert.deepEqual(out.dependentSchemas, { c: { required: ['d'] } })
  assert.ok(!('dependencies' in out) && !('$schema' in out))
})

test('`definitions` and its references become `$defs`, and a reference that leads nowhere is dropped', () => {
  const out: any = portableSchema(object({
    a: { $ref: '#/definitions/name' },
    gone: { $ref: '#/definitions/missing', description: 'kept' },
    elsewhere: { $ref: 'https://example.test/other.json' },
    anchor: { $ref: '#foo' },
    onString: { $ref: '#/definitions/name/type' },
    loop: { $ref: '#' },
  }, { definitions: { name: { type: 'string' } } }))
  assert.deepEqual(out.$defs, { name: { type: 'string' } })
  assert.ok(!('definitions' in out))
  assert.equal(out.properties.a.$ref, '#/$defs/name')
  assert.deepEqual(out.properties.gone, { description: 'kept' })
  assert.deepEqual([out.properties.elsewhere, out.properties.anchor, out.properties.onString], [{}, {}, {}])
  assert.equal(out.properties.loop.$ref, '#')
})

test('constraints of the wrong kind are dropped, numbers written as text are read, and what is valid is untouched', () => {
  const out: any = portableSchema(object({
    text: { type: 'string', minLength: '3', maxLength: -1, pattern: '[a-', format: 7, description: { x: 1 } },
    kinds: { type: ['string', 'nope', 'null'] },
    nothing: { type: 'nope' },
    list: { enum: 'x' },
    fine: { type: 'string', pattern: '^[a-z]+$', minLength: 1, maxLength: 5, enum: ['a', 'b'], default: 'a', description: 'ok' },
    any: true,
    never: false,
    patterns: { type: 'object', patternProperties: { '[a-': { type: 'string' }, '^x_': { type: 'string' } } },
    multiple: { type: 'number', multipleOf: 0 },
  }, { required: true }))
  assert.deepEqual(out.properties.text, { type: 'string', minLength: 3 })
  assert.deepEqual(out.properties.kinds, { type: ['string', 'null'] })
  assert.deepEqual(out.properties.nothing, {})
  assert.deepEqual(out.properties.list, {})
  assert.deepEqual(out.properties.fine, { type: 'string', pattern: '^[a-z]+$', minLength: 1, maxLength: 5, enum: ['a', 'b'], default: 'a', description: 'ok' })
  assert.deepEqual([out.properties.any, out.properties.never], [{}, { not: {} }])
  assert.deepEqual(out.properties.patterns, { type: 'object', patternProperties: { '^x_': { type: 'string' } } })
  assert.deepEqual(out.properties.multiple, { type: 'number' })
  assert.ok(!('required' in out))
})

test('a property or a value named like a keyword is not taken for one', () => {
  const out: any = portableSchema(object({
    required: { type: 'boolean', default: true },
    enum: { type: 'string', enum: ['definitions', '$ref'] },
    items: { type: 'array', items: { type: 'string' } },
    properties: { type: 'string' },
  }, { required: ['required', 'enum'] }))
  assert.deepEqual(Object.keys(out.properties), ['required', 'enum', 'items', 'properties'])
  assert.deepEqual(out.properties.enum, { type: 'string', enum: ['definitions', '$ref'] })
  assert.deepEqual(out.required, ['required', 'enum'])
})

test('anything that is not an object schema still ends as one, and a very deep schema is cut instead of thrown', () => {
  for (const bad of [undefined, null, 'x', [], { type: 'string' }]) assert.deepEqual(portableSchema(bad), { type: 'object', properties: {} })
  let deep: any = { type: 'string' }
  for (let i = 0; i < 200; i++) deep = { type: 'object', properties: { n: deep } }
  const out = portableSchema(deep)
  assert.equal(out.type, 'object')
  assert.ok(JSON.stringify(out).length < 20_000)
})

test('a schema that is already 2020-12 comes out the same', () => {
  const schema = object({
    q: { type: 'string', description: 'search', minLength: 1 },
    n: { type: 'integer', minimum: 0, maximum: 10, exclusiveMaximum: 11 },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 5 },
    pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false },
    choice: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    ref: { $ref: '#/$defs/id' },
  }, { required: ['q'], additionalProperties: false, $defs: { id: { type: 'string', format: 'uuid' } } })
  assert.deepEqual(portableSchema(schema), schema)
})
