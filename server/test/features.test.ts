import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Db } from '../src/db.ts'
import { Plugins, slugify } from '../src/services/plugins.ts'
import { fromCatalog, MCP_CATALOG } from '../src/services/mcp-catalog.ts'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-feat-'))
  const db = new Db(dir)
  return { db, dir, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('plugins: an agent-written tool runs, keeps its data, and cannot escape the sandbox', async () => {
  const { db, dir, cleanup } = fresh()
  const plugins = new Plugins(db, dir)
  const p = await plugins.write({
    name: 'Contador de prueba',
    description: 'cuenta',
    createdBy: 'agent',
    tools: [
      { name: 'sumar', description: 'x', risk: 0, code: "const fs = await import('node:fs'); const f = './data/n.txt'; const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + (args.n ?? 1); fs.writeFileSync(f, String(n)); return { total: n }" },
      { name: 'escapar', description: 'x', code: "const fs = await import('node:fs'); return fs.readFileSync('/etc/hosts', 'utf8')" },
      { name: 'internet', description: 'x', code: "return (await fetch('https://example.com')).status" },
      { name: 'programa', description: 'x', code: "const cp = await import('node:child_process'); return cp.execSync('id').toString()" },
    ],
  })
  assert.equal(p.slug, 'contador-de-prueba')
  assert.equal(p.enabled, true)
  const [sumar, escapar, internet, programa] = p.tools
  assert.match((await plugins.run(p.slug, sumar!, { n: 2 })).text, /"total": 2/)
  assert.match((await plugins.run(p.slug, sumar!, { n: 3 })).text, /"total": 5/)
  for (const t of [escapar!, internet!, programa!]) await assert.rejects(plugins.run(p.slug, t, {}), /restricted|ERR_ACCESS_DENIED|fetch failed|permission/i)
  cleanup()
})

test('plugins: invalid code is rejected before anything is installed', async () => {
  const { db, dir, cleanup } = fresh()
  const plugins = new Plugins(db, dir)
  await assert.rejects(plugins.write({ name: 'Roto', description: 'x', createdBy: 'agent', tools: [{ name: 'f', description: 'x', code: 'return (' }] }), /no es válido/)
  assert.ok(!plugins.list().some((x) => x.slug === 'roto'))
  assert.equal(slugify('Cambio de Moneda €'), 'cambio-de-moneda')
  cleanup()
})

test('plugins: a release that changes a bundled plugin replaces the copy only while nobody edited it', () => {
  const { db, dir, cleanup } = fresh()
  const shipped = join(dir, 'shipped')
  const put = (v: string) => {
    mkdirSync(join(shipped, 'clima'), { recursive: true })
    writeFileSync(join(shipped, 'clima', 'plugin.json'), JSON.stringify({ name: 'Clima', tools: [] }))
    writeFileSync(join(shipped, 'clima', 'a.mjs'), `export default () => '${v}'`)
  }
  const at = (f: string) => join(dir, 'plugins', 'clima', f)
  put('v1')
  new Plugins(db, dir, shipped)
  assert.match(readFileSync(at('a.mjs'), 'utf8'), /v1/)
  // Its tools saved something: that is not an edit, and it survives the update.
  mkdirSync(at('data'), { recursive: true })
  writeFileSync(at('data/n.txt'), '7')
  put('v2')
  new Plugins(db, dir, shipped)
  assert.match(readFileSync(at('a.mjs'), 'utf8'), /v2/, 'the new release reaches the installed copy')
  assert.equal(readFileSync(at('data/n.txt'), 'utf8'), '7')
  assert.ok(new Plugins(db, dir, shipped).list().find((p) => p.slug === 'clima')!.enabled)
  // She edited it: the next release leaves it alone.
  writeFileSync(at('a.mjs'), "export default () => 'mia'")
  put('v3')
  new Plugins(db, dir, shipped)
  assert.match(readFileSync(at('a.mjs'), 'utf8'), /mia/)
  // She deleted it: it does not come back.
  rmSync(join(dir, 'plugins', 'clima'), { recursive: true, force: true })
  put('v4')
  new Plugins(db, dir, shipped)
  assert.ok(!existsSync(at('plugin.json')))
  cleanup()
})

test('plugins: a copy installed before hashes were kept becomes updatable once it matches the release', () => {
  const { db, dir, cleanup } = fresh()
  const shipped = join(dir, 'shipped')
  mkdirSync(join(shipped, 'clima'), { recursive: true })
  writeFileSync(join(shipped, 'clima', 'plugin.json'), '{"name":"Clima","tools":[]}')
  new Plugins(db, dir, shipped)
  db.setSetting('plugins.bundledHashes', {})
  new Plugins(db, dir, shipped)
  writeFileSync(join(shipped, 'clima', 'plugin.json'), '{"name":"Clima 2","tools":[]}')
  new Plugins(db, dir, shipped)
  assert.equal(new Plugins(db, dir, shipped).list().find((p) => p.slug === 'clima')!.name, 'Clima 2')
  cleanup()
})

test('plugins: a bundled plugin is made ready where no box writes, so links a command left running puts in the copy lead nowhere closed (audit 2 R4)', async (t) => {
  const { SANDBOX_EXEC, sandboxProfile } = await import('../src/tools/seatbelt.ts')
  if (!existsSync(SANDBOX_EXEC)) return t.skip('no sandbox-exec on this Mac')
  const home = mkdtempSync(join(tmpdir(), 'faro-plug-box-'))
  const data = join(home, 'Library', 'Application Support', 'Faro')
  const work = join(data, 'Trabajo', 'agt_1')
  mkdirSync(work, { recursive: true })
  const db = new Db(data)
  t.after(() => (db.close(), rmSync(home, { recursive: true, force: true })))
  // A command left running (`&`) in the terminal in «Automático» survives Faro's restart: it can put a link at any name
  // that box may write, pointing anywhere.
  const profile = sandboxProfile({ workDir: work, dataDir: data, home, network: 'none', scope: 'home', ports: [47820] })
  const plant = (link: string, to: string) => spawnSync(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', 'mkdir -p "$(dirname "$1")" && ln -s "$2" "$1"', 'sh', link, to]).status === 0
  // What the links lead to: the dictation models, closed to that box both ways.
  const models = join(data, 'models')
  mkdirSync(join(models, 'sub'), { recursive: true })
  for (const f of ['plugin.json', 'a.mjs', 'sub/x.txt']) writeFileSync(join(models, f), 'SAFE')
  const closed = () => readdirSync(models, { recursive: true }).map(String).sort().map((f) => [f, lstatSync(join(models, f)).isFile() ? readFileSync(join(models, f), 'utf8') : 'dir'])
  const before = closed()
  const shipped = join(home, 'shipped')
  const put = (v: string) => {
    mkdirSync(join(shipped, 'clima'), { recursive: true })
    writeFileSync(join(shipped, 'clima', 'plugin.json'), JSON.stringify({ name: 'Clima', tools: [] }))
    writeFileSync(join(shipped, 'clima', 'a.mjs'), `export default () => '${v}'`)
  }
  const at = (f: string) => join(data, 'plugins', 'clima', f)
  put('v1')
  new Plugins(db, data, shipped)
  mkdirSync(at('data/sub'), { recursive: true })
  writeFileSync(at('data/sub/x.txt'), 'hers')
  symlinkSync(join(models, 'sub'), at('data/link'))
  put('v2')
  // The release also ships a plugin she never had, whose folder that command made first.
  mkdirSync(join(shipped, 'nuevo'), { recursive: true })
  writeFileSync(join(shipped, 'nuevo', 'plugin.json'), JSON.stringify({ name: 'Nuevo', tools: [] }))
  assert.ok(plant(join(data, 'plugins', 'nuevo', 'plugin.json'), join(models, 'plugin.json')), 'that box writes in the plugins folder')
  // The race won every time: just before Faro copies anything, that command puts in the destination, under each name
  // about to be copied, a link to the closed place of the same name.
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')
  const cp = fs.cpSync
  let planted = 0
  t.mock.method(fs, 'cpSync', (src: string, dest: string, opts: object) => {
    for (const name of readdirSync(src)) if (plant(join(dest, name), join(models, name))) planted++
    return cp(src, dest, opts)
  })
  syncBuiltinESMExports()
  try {
    new Plugins(db, data, shipped)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual(closed(), before, 'nothing written through a link into the closed folder')
  assert.equal(planted, 0, 'the copy is made where that box cannot put anything')
  assert.match(readFileSync(at('a.mjs'), 'utf8'), /v2/, 'the release still reaches the installed copy')
  assert.equal(readFileSync(at('data/sub/x.txt'), 'utf8'), 'hers')
  assert.ok(lstatSync(at('data/link')).isSymbolicLink(), 'data/ moves as it is: a link in it stays a link')
  assert.equal(JSON.parse(readFileSync(join(data, 'plugins', 'nuevo', 'plugin.json'), 'utf8')).name, 'Nuevo')
  assert.deepEqual(readdirSync(join(data, 'runtimes', 'plugin-updates')), [], 'nothing left behind')
})

test('plugins: an update cut while its copy was set aside under runtimes/ puts it back, data/ included, at the next start', () => {
  const { db, dir, cleanup } = fresh()
  const shipped = join(dir, 'shipped')
  const put = (v: string) => {
    mkdirSync(join(shipped, 'clima'), { recursive: true })
    writeFileSync(join(shipped, 'clima', 'plugin.json'), JSON.stringify({ name: 'Clima', tools: [] }))
    writeFileSync(join(shipped, 'clima', 'a.mjs'), `export default () => '${v}'`)
  }
  const at = (f: string) => join(dir, 'plugins', 'clima', f)
  put('v1')
  new Plugins(db, dir, shipped)
  mkdirSync(at('data'), { recursive: true })
  writeFileSync(at('data/n.txt'), '7')
  // Faro quit after setting the installed copy aside and moving its data/ to the new one, before the last rename.
  const workDir = join(dir, 'runtimes', 'plugin-updates', 'clima.AbC123')
  mkdirSync(join(workDir, 'next'), { recursive: true })
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')
  fs.renameSync(join(dir, 'plugins', 'clima'), join(workDir, 'old'))
  fs.renameSync(join(workDir, 'old', 'data'), join(workDir, 'next', 'data'))
  assert.equal(new Plugins(db, dir, shipped).list().filter((p) => p.slug === 'clima').length, 1)
  assert.match(readFileSync(at('a.mjs'), 'utf8'), /v1/)
  assert.equal(readFileSync(at('data/n.txt'), 'utf8'), '7')
  assert.deepEqual(readdirSync(dirname(workDir)), [])
  // And the next release goes in as usual.
  put('v2')
  new Plugins(db, dir, shipped)
  assert.match(readFileSync(at('a.mjs'), 'utf8'), /v2/)
  assert.equal(readFileSync(at('data/n.txt'), 'utf8'), '7')
  cleanup()
})

test('mcp catalog: placeholders fill url, args, env and headers; OAuth clients and scopes; missing values are refused', () => {
  const gh = fromCatalog('github', { GITHUB_TOKEN: 'ghp_x' })
  assert.equal(gh.headers!.Authorization, 'Bearer ghp_x')
  const fs = fromCatalog('filesystem', {})
  assert.ok(fs.args!.at(-1)!.endsWith('/Documents') && !fs.args!.at(-1)!.startsWith('~'))
  assert.equal(fromCatalog('brave-search', { BRAVE_API_KEY: 'k' }).env!.BRAVE_API_KEY, 'k')
  assert.throws(() => fromCatalog('brave-search', {}), /Falta/)
  // One click: nothing to fill in.
  const notion = fromCatalog('notion', {})
  assert.equal(notion.url, 'https://mcp.notion.com/mcp')
  assert.ok(!notion.oauthClient)
  // A service without dynamic registration uses the person's own client and named scopes.
  const gmail = fromCatalog('gmail', { GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 's' })
  assert.deepEqual(gmail.oauthClient, { client_id: 'id.apps.googleusercontent.com', client_secret: 's' })
  assert.match(gmail.scope!, /gmail\.readonly/)
  const ha = fromCatalog('home-assistant', { HA_TOKEN: 't' })
  assert.equal(ha.url, 'http://homeassistant.local:8123/api/mcp')
  // Optional values left empty are not passed down.
  assert.ok(!('USER_GOOGLE_EMAIL' in fromCatalog('google-workspace-local', { GOOGLE_OAUTH_CLIENT_ID: 'a', GOOGLE_OAUTH_CLIENT_SECRET: 'b' }).env!))
  assert.ok(MCP_CATALOG.length >= 55)
  assert.ok(MCP_CATALOG.every((e) => e.transport !== 'stdio' || (e.command && e.args)))
  assert.equal(new Set(MCP_CATALOG.map((e) => e.id)).size, MCP_CATALOG.length)
})
