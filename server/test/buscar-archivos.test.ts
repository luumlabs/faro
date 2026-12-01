import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * Finding her files (tools/find-files.ts mac_find_files): Spotlight, asked for words, a kind and the last days, over
 * her home folder; never what an agent may not hand on (Faro's data, keys, mail, another agent's work), her Library
 * (but iCloud Drive) or hidden folders; newest first, and what comes back is outside content.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { spotlight, spotlightQuery } = await import('../src/tools/find-files.ts')
const { photosLibrary } = await import('../src/tools/photos.ts')
const { permissionHint } = await import('../src/tools/apple.ts')
const { ToolError } = await import('../src/tools/types.ts')

const cleanup: (() => void)[] = []
const run = spotlight.run
const home = spotlight.home
const searchPhotos = photosLibrary.search
// No test asks the real Photos: each says what it would find.
photosLibrary.search = async () => []
after(() => {
  cleanup.forEach((f) => f())
  Object.assign(spotlight, { run, home })
  photosLibrary.search = searchPhotos
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-buscar-'))
  const before = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(dir, 'Trabajo')
  const app = new App({ dataDir: join(dir, 'datos') })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const c = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: c.id, runId: 'r', signal: new AbortController().signal, depth: 0, tainted: false }
  const work = join(dir, 'Trabajo', agent.id)
  mkdirSync(work, { recursive: true })
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
    if (before === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = before
  })
  const tool = (name: string) => toolsFor(app, agent).find((t) => t.name === name)!
  return { app, agent, ctx, tool, work, dir }
}

test('Spotlight is asked for words, a kind and the last days, with nothing a word could slip into the query', () => {
  const q = spotlightQuery('playa "x" || *', 'video', 7)!
  assert.match(q, /kMDItemFSName == "\*playa\*"cd/)
  assert.match(q, /kMDItemContentType == "com\.apple\.quicktime-movie"/)
  assert.match(q, /\$time\.today\(-7\)/)
  assert.ok(!q.includes('"x"'), 'a quote never ends the string early')
  assert.equal(spotlightQuery('', 'any'), undefined)
  assert.match(spotlightQuery('', 'photo')!, /public\.heic/)
  // Only the kinds Faro can show or hand on, by name: never a whole family where code hides (TypeScript is filed as
  // a kind of movie, every script as text).
  assert.match(spotlightQuery('', 'video')!, /kMDItemContentType == "public\.mpeg-4"/)
  for (const kind of ['video', 'photo', 'audio', 'document'] as const) assert.doesNotMatch(spotlightQuery('', kind)!, /public\.movie|public\.text"|public\.image|ContentTypeTree/, kind)
})

test('mac_find_files lists her files newest first, never in the folders an agent may not hand on, as outside content', async () => {
  const { agent, ctx, tool, dir, work } = setup()
  const homeDir = dir
  spotlight.home = () => homeDir
  const at = (path: string, days: number, bytes: Buffer = Buffer.alloc(10)) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, bytes)
    const t = Date.now() / 1000 - days * 86_400
    utimesSync(path, t, t)
    return path
  }
  const asked: string[] = []
  const paths = [
    at(join(homeDir, 'Movies', 'playa.mov'), 1, Buffer.alloc(2_400_000)),
    at(join(homeDir, 'Documents', 'acta playa.pdf'), 5),
    at(join(homeDir, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'nube.mp4'), 2),
    at(join(work, 'mio.mp4'), 3),
    at(join(homeDir, '.ssh', 'playa.mov'), 0),
    at(join(homeDir, 'Library', 'Mail', 'V10', 'playa.mp4'), 0),
    at(join(homeDir, 'Library', 'Caches', 'playa.mp4'), 0),
    at(join(homeDir, 'Fotos', '.oculta', 'playa.jpg'), 0),
    at(join(homeDir, 'proyecto', 'node_modules', 'video-fixture', 'playa.mp4'), 0),
    at(join(homeDir, 'datos', 'media', 'fil_abc'), 0),
    at(join(homeDir, 'Trabajo', 'agt_otro', 'suyo.mp4'), 0),
    join(homeDir, 'Movies'),
    join(homeDir, 'no-esta.mov'),
    '/etc/hosts',
  ]
  symlinkSync(join(homeDir, '.ssh', 'playa.mov'), join(homeDir, 'Movies', 'enlace.mov'))
  paths.push(join(homeDir, 'Movies', 'enlace.mov'))
  spotlight.run = async (where, query) => {
    asked.push(`${where}|${query}`)
    return paths
  }
  const find = tool('mac_find_files')
  assert.equal(find.group, 'mac')
  const r = await find.run({ query: 'playa', kind: 'video' }, ctx)
  assert.equal(r.tainted, true)
  const lines = r.content.split('\n')
  assert.deepEqual(lines.slice(0, 4).map((l: string) => l.split(' · ')[0]), ['~/Movies/playa.mov', '~/Library/Mobile Documents/com~apple~CloudDocs/nube.mp4', `~/Trabajo/${agent.id}/mio.mp4`, '~/Documents/acta playa.pdf'])
  assert.match(lines[0]!, /^~\/Movies\/playa\.mov · video · 2\.4 MB · \d{4}-\d{2}-\d{2}$/)
  assert.match(lines[3]!, / · documento PDF · /)
  assert.match(lines[4]!, /show_chart con \{"type":"files"/)
  assert.equal(lines.length, 5)
  assert.ok(!r.content.includes('.ssh') && !r.content.includes('Mail') && !r.content.includes('agt_otro') && !r.content.includes('datos') && !r.content.includes('node_modules'))
  assert.ok(asked[0]!.includes('public.mpeg-4'))
  // Nothing to look for is said, not guessed.
  await assert.rejects(() => find.run({}, ctx), /Dime qué buscar/)
  spotlight.run = async () => []
  assert.match((await find.run({ query: 'nada' }, ctx)).content, /No encontré archivos así/)
  spotlight.run = async () => {
    throw new Error('mds is not running')
  }
  await assert.rejects(() => find.run({ query: 'x' }, ctx), /Spotlight no respondió/)
})

test('at most twenty, the newest; the hint to show one only for an agent that can; finding opens nothing on the screen', async () => {
  const { app, agent, ctx, tool, dir } = setup()
  spotlight.home = () => dir
  const many = Array.from({ length: 30 }, (_, i) => {
    const path = join(dir, 'Movies', `clip-${String(i).padStart(2, '0')}.mp4`)
    mkdirSync(join(dir, 'Movies'), { recursive: true })
    writeFileSync(path, 'x')
    const t = Date.now() / 1000 - i * 3600
    utimesSync(path, t, t)
    return path
  })
  spotlight.run = async () => [...many].reverse()
  const r = await tool('mac_find_files').run({ kind: 'video', days: 30 }, ctx)
  const lines = r.content.split('\n').filter((l: string) => l.startsWith('~/'))
  assert.equal(lines.length, 20)
  assert.match(lines[0]!, /^~\/Movies\/clip-00\.mp4 · video · /)
  assert.match(lines[19]!, /^~\/Movies\/clip-19\.mp4 /)
  assert.doesNotMatch(r.content, /Hay muchos más/)
  // Spotlight does not sort: when it gave more than are read, the line says these are the newest of a part.
  spotlight.run = async () => [...many, ...Array.from({ length: 50_000 }, (_, i) => join(dir, `no-esta-${i}.mp4`))].slice(0, 50_000)
  assert.match((await tool('mac_find_files').run({ kind: 'video' }, ctx)).content, /\(Hay muchos más: estos son los más nuevos de los 50000 primeros\. Afina con palabras o con days\.\)/)
  spotlight.run = async () => [...many].reverse()
  // An agent without the visuals is not told about a piece it does not have.
  const noVisuals = { ...ctx, agent: { ...agent, tools: agent.tools.filter((g: string) => g !== 'visuals') } }
  assert.doesNotMatch((await tool('mac_find_files').run({ kind: 'video' }, noVisuals)).content, /show_chart/)
  // «screen» after finding files is not a window of the Mac: there is nothing in front of the agent.
  app.conversations.add(ctx.conversationId, { role: 'tool', content: lines.join('\n'), toolCallId: 'call_find', toolName: 'mac_find_files', source: 'tool' })
  const shown = await tool('show_chart').run({ charts: [{ type: 'gallery', images: ['screen'] }] }, ctx)
  assert.match(shown.content, /No tienes ninguna página ni app abierta en esta conversación/)
})

test('a natural request finds her file: little words and the kind are not words to look for, and with none in common each word counts alone', async () => {
  const q = spotlightQuery('el video de la playa', 'video')!
  assert.match(q, /"\*playa\*"cd/)
  for (const w of ['el', 'video', 'de', 'la']) assert.doesNotMatch(q, new RegExp(`"\\*${w}\\*"cd`), w)
  assert.equal(spotlightQuery('el video de la', 'video'), spotlightQuery('', 'video'))
  assert.match(spotlightQuery('mis fotos del verano', 'photo')!, /"\*verano\*"cd/)
  assert.doesNotMatch(spotlightQuery('mis fotos del verano', 'photo')!, /"\*fotos\*"cd/)

  const { ctx, tool, dir } = setup()
  spotlight.home = () => dir
  mkdirSync(join(dir, 'Movies'), { recursive: true })
  writeFileSync(join(dir, 'Movies', 'playa.mov'), 'x')
  const asked: string[] = []
  spotlight.run = async (_where, query) => {
    asked.push(query)
    return asked.length === 1 ? [] : [join(dir, 'Movies', 'playa.mov')]
  }
  const r = await tool('mac_find_files').run({ query: 'video playa verano', kind: 'video' }, ctx)
  assert.match(r.content, /^~\/Movies\/playa\.mov · video · /)
  // Every word first; with nothing that has them all, any of them.
  assert.equal(asked.length, 2)
  assert.match(asked[0]!, /"\*playa\*"cd[^&]*\) && \(kMDItemFSName == "\*verano\*"cd/)
  assert.match(asked[1]!, /"\*playa\*"cd[^&]*\) \|\| \(kMDItemFSName == "\*verano\*"cd/)
})

test('without a kind, what can be shown in her chat is looked for, never a folder of code', () => {
  const q = spotlightQuery('factura', 'any')!
  for (const type of ['com\\.adobe\\.pdf', 'public\\.mpeg-4"', 'public\\.heic', 'public\\.mp3', 'com\\.apple\\.iwork\\.keynote\\.sffkey']) assert.match(q, new RegExp(type))
  assert.doesNotMatch(q, /public\.movie|public\.text"|public\.source-code|public\.mpeg-2-transport-stream/)
})

test('her Photos library is searched too for photos and videos, newest first with her files, each named as show_chart takes it', async () => {
  const { ctx, tool, dir } = setup()
  spotlight.home = () => dir
  mkdirSync(join(dir, 'Movies'), { recursive: true })
  writeFileSync(join(dir, 'Movies', 'playa.mov'), 'x')
  const t = Date.now() / 1000 - 86_400
  utimesSync(join(dir, 'Movies', 'playa.mov'), t, t)
  spotlight.run = async () => [join(dir, 'Movies', 'playa.mov')]
  const asked: unknown[] = []
  photosLibrary.search = async (words, o) => {
    asked.push({ words, ...o })
    return [
      { id: 'A1B2-C3D4/L0/001', filename: 'IMG_0001.MOV', title: 'La playa', date: new Date().toISOString(), size: 12_000_000 },
      { id: 'E5F6/L0/001', filename: 'IMG_0002.HEIC', title: '', date: new Date().toISOString(), size: 2_000_000 },
      { id: 'G7/L0/001', filename: 'IMG_0003.MOV', title: '', date: new Date(Date.now() - 3 * 86_400_000).toISOString(), size: 0 },
    ]
  }
  const find = tool('mac_find_files')
  const r = await find.run({ query: 'el video de la playa', kind: 'video' }, ctx)
  const lines = r.content.split('\n')
  assert.match(lines[0]!, /^fotos:A1B2-C3D4\/L0\/001 · video · 12\.0 MB · \d{4}-\d{2}-\d{2} · «La playa»$/)
  assert.match(lines[1]!, /^~\/Movies\/playa\.mov · video · /)
  assert.match(lines[2]!, /^fotos:G7\/L0\/001 · video · \d{4}-\d{2}-\d{2}$/)
  assert.ok(!r.content.includes('IMG_0002'), 'a photo is not a video')
  assert.deepEqual(asked, [{ words: 'playa', kind: 'video', days: undefined }])
  assert.equal(r.tainted, true)
  // Documents and sounds are not kept in Photos: it is not asked.
  await find.run({ query: 'playa', kind: 'document' }, ctx)
  await find.run({ query: 'playa', kind: 'audio' }, ctx)
  assert.equal(asked.length, 1)
  // Only a kind and some days: the newest of those days.
  await find.run({ kind: 'photo', days: 7 }, ctx)
  assert.deepEqual(asked[1], { words: '', kind: 'photo', days: 7 })
  // Photos said no (Automation): her files still come, with what to switch on.
  photosLibrary.search = async () => {
    throw new ToolError(permissionHint('Photos'))
  }
  const refused = await find.run({ query: 'playa', kind: 'video' }, ctx)
  assert.match(refused.content, /^~\/Movies\/playa\.mov · video/)
  assert.match(refused.content, /\(Fotos: Faro no tiene permiso para usar Fotos\. Actívalo en Ajustes del Sistema › Privacidad y seguridad › Automatización › Faro › Fotos/)
  // Nothing in either: said, with the reason Photos gave.
  spotlight.run = async () => []
  assert.match((await find.run({ query: 'playa', kind: 'video' }, ctx)).content, /No encontré archivos así[\s\S]*\(Fotos: Faro no tiene permiso/)
})
