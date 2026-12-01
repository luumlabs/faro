import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createTools } from '../src/tools/create.ts'
import type { Tool, ToolContext } from '../src/tools/types.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* Los plugins que trae Faro se actualizan si ella no los tocó, conservando data/; uno editado o borrado se respeta. */

process.env.FARO_SECRETS = 'file'
const { Db } = await import('../src/db.ts')
const { Plugins } = await import('../src/services/plugins.ts')

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-plug-'))
  const bundled = join(dir, 'incluidos')
  const write = (v: string) => {
    mkdirSync(join(bundled, 'clima'), { recursive: true })
    writeFileSync(join(bundled, 'clima', 'plugin.json'), JSON.stringify({ name: 'Clima', tools: [] }))
    writeFileSync(join(bundled, 'clima', 'pronostico.mjs'), `export default () => '${v}'`)
  }
  const db = new Db(join(dir, 'datos'))
  return { dir, bundled, write, db, open: () => new Plugins(db, join(dir, 'datos'), bundled) }
}
const code = (dir: string) => readFileSync(join(dir, 'datos', 'plugins', 'clima', 'pronostico.mjs'), 'utf8')

test('plugins incluidos: una versión nueva reemplaza la que ella no tocó y conserva data/', () => {
  const t = setup()
  t.write('v1')
  const p = t.open()
  assert.match(code(t.dir), /v1/)
  mkdirSync(join(p.dir, 'clima', 'data'), { recursive: true })
  writeFileSync(join(p.dir, 'clima', 'data', 'cache.json'), '{"a":1}')
  t.write('v2')
  t.open()
  assert.match(code(t.dir), /v2/)
  assert.equal(readFileSync(join(p.dir, 'clima', 'data', 'cache.json'), 'utf8'), '{"a":1}')
  assert.equal(p.list().filter((x) => x.slug === 'clima').length, 1)
  rmSync(t.dir, { recursive: true, force: true })
})

test('plugins incluidos: uno que ella editó o borró no se toca', () => {
  const t = setup()
  t.write('v1')
  const p = t.open()
  writeFileSync(join(p.dir, 'clima', 'pronostico.mjs'), "export default () => 'mío'")
  t.write('v2')
  t.open()
  assert.match(code(t.dir), /mío/)
  p.remove('clima')
  t.open()
  assert.equal(existsSync(join(p.dir, 'clima')), false)
  rmSync(t.dir, { recursive: true, force: true })
})

test('plugins incluidos: una actualización cortada entre sus dos renombrados no lo pierde, vuelve a su sitio al arrancar', () => {
  const t = setup()
  t.write('v1')
  const p = t.open()
  mkdirSync(join(p.dir, 'clima', 'data'), { recursive: true })
  writeFileSync(join(p.dir, 'clima', 'data', 'cache.json'), '{"a":1}')
  // Faro se cortó justo después de apartar la copia instalada.
  renameSync(join(p.dir, 'clima'), join(t.dir, 'datos', '.plugin-old-clima'))
  t.open()
  assert.match(code(t.dir), /v1/)
  assert.equal(readFileSync(join(p.dir, 'clima', 'data', 'cache.json'), 'utf8'), '{"a":1}')
  assert.equal(existsSync(join(t.dir, 'datos', '.plugin-old-clima')), false)
  assert.equal(p.list().filter((x) => x.slug === 'clima').length, 1)
  // Y la siguiente versión se instala como siempre.
  t.write('v2')
  t.open()
  assert.match(code(t.dir), /v2/)
  rmSync(t.dir, { recursive: true, force: true })
})

test('plugins incluidos: uno que ella borró se ofrece y «Recuperar» lo reinstala por la vía segura, con su estado y sin lo viejo (A203)', () => {
  const t = setup()
  t.write('v1')
  const p = t.open()
  assert.deepEqual(p.recoverable(), [], 'nothing deleted yet')
  p.remove('clima')
  assert.deepEqual(p.recoverable().map((r) => [r.slug, r.name]), [['clima', 'Clima']])
  // A restart keeps offering it (it stays deleted until she asks).
  const again = t.open()
  assert.equal(existsSync(join(again.dir, 'clima')), false)
  assert.equal(again.recoverable().length, 1)
  // Unknown or never-shipped names are refused.
  assert.throws(() => again.restoreBundled('otro'), /no encontrado/)
  const back = again.restoreBundled('clima')
  assert.equal(back.slug, 'clima')
  assert.equal(back.enabled, true)
  assert.match(code(t.dir), /v1/)
  assert.deepEqual(again.recoverable(), [])
  // Made ready under runtimes/ and renamed: no leftover work folder, and a later update still replaces it (its hash is the baseline).
  assert.deepEqual(readdirSync(join(t.dir, 'datos', 'runtimes', 'plugin-updates')), [])
  t.write('v2')
  t.open()
  assert.match(code(t.dir), /v2/)
  assert.throws(() => again.restoreBundled('clima'), /no encontrado/, 'one that is installed is not restored over')
  rmSync(t.dir, { recursive: true, force: true })
})

test('plugin_list reports active and inactive plugins without changing whether their tools can run', async t => {
  const fixture = setup()
  t.after(() => { fixture.db.close(); rmSync(fixture.dir, { recursive: true, force: true }) })
  const registered: readonly Tool[] = createTools
  const tool = registered.find(tool => tool.name === 'plugin_list')!
  function context(plugins: InstanceType<typeof Plugins>) { return { app: { plugins } } as ToolContext }
  assert.match((await tool.run({}, context(fixture.open()))).content, /No hay plugins/)
  fixture.write('v1')
  const plugins = fixture.open()
  assert.match((await tool.run({}, context(plugins))).content, /● Clima \(clima\)/)
  plugins.setEnabled('clima', false)
  assert.match((await tool.run({}, context(plugins))).content, /○ Clima \(clima\)/)
  assert.equal(plugins.list()[0]!.enabled, false)
})
