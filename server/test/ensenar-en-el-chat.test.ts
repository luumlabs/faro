import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

/*
 * What an agent shows her of its own work, through the visuals it already had (tools/visual-media.ts):
 *   - «screen» in a gallery or a slide: a picture, taken at that moment, of the page of its browser or of the window
 *     of the app it is using on the Mac — under the rules every such picture has, and for her, never for the model;
 *   - `files`: a document or a picture of its own as a card she can open, save or share — only a file it could
 *     already hand on, of a kind her apps take, checked by its bytes, and served to her apps alone.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { Auth } = await import('../src/api/auth.ts')
const { createApi } = await import('../src/api/http.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { readBoard, readDeck, SCREEN } = await import('../src/tools/visual-schema.ts')
const { MacEngine, setMacEngine, computerTools } = await import('../src/tools/computer.ts')

const FAKE = resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')
const ADMIN = 'a'.repeat(32)
const cleanup: (() => void)[] = []
after(() => {
  cleanup.forEach((f) => f())
  setMacEngine(undefined)
})

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
function pngChunk(type: string, data: Buffer): Buffer {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(named))
  return Buffer.concat([length, named, sum])
}
/** A whole PNG, with a comment a cleaner leaves out. */
function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.alloc(height * (1 + width * 3), 0x90)
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('tEXt', Buffer.from('Comment\0hecho en casa de Lupe', 'latin1')), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))])
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')

/** A server with one agent, its work folder inside the test's own, and a page it «has open» (a browser step in the conversation). */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-ensenar-'))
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
  const used = (toolName: string) => app.conversations.add(c.id, { role: 'tool', content: 'hecho', toolCallId: `call_${toolName}`, toolName, source: 'tool' })
  /** What the desktop answers to «screenshot», and how many times it was asked. */
  const shots: string[] = []
  const page = (answer: () => { mime: string; data: string; url: string }) => {
    ;(app.bridge as any).call = async (op: string, p: any) => {
      assert.equal(op, 'screenshot')
      shots.push(p.sessionKey)
      return answer()
    }
  }
  const media = () => readdirSync(join(dir, 'datos', 'media')).filter((n) => !n.includes('.')).sort()
  return { app, agent, ctx, tool, used, page, shots, work, dir, media }
}

const listen = (server: Server): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)))
async function api(app: InstanceType<typeof App>) {
  const handle = createApi(app, new Auth(app.db, { admin: ADMIN, strong: 's'.repeat(32), bridge: 'b'.repeat(32) }), { get: () => null, set() {} })
  const server = createServer((req, res) => void handle(req, res))
  const port = await listen(server)
  cleanup.push(() => server.close())
  return (path: string, token: string | undefined = ADMIN) => fetch(`http://127.0.0.1:${port}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
}

const board = (r: { visual?: any }) => (r.visual?.kind === 'board' ? r.visual.charts : [])

// ── «screen» ──────────────────────────────────────────────────────────────────────────────────────────────

test('«screen» is read as what the agent has in front of it, in a gallery and on a slide, in her words too', () => {
  for (const word of ['screen', 'Screen', 'pantalla', 'captura', 'screenshot']) {
    const r = readBoard({ charts: [{ type: 'gallery', images: [{ image: word, caption: 'Pagado' }] }] })
    assert.deepEqual(r.issues, [], word)
    const chart = r.value!.charts[0]!
    assert.deepEqual(chart.type === 'gallery' && chart.images, [{ image: SCREEN, caption: 'Pagado' }])
  }
  const deck = readDeck({ title: 'Prueba', slides: [{ layout: 'image', image: 'screen', caption: 'Así quedó' }] })
  assert.equal((deck.value!.deck.slides[0] as { image: string }).image, SCREEN)
})

test('a gallery with «screen» shows her the page as it is now: one picture, kept with the conversation, and nothing of it for the model', async () => {
  const { app, ctx, tool, used, page, shots } = setup()
  const picture = png(64, 48)
  page(() => ({ mime: 'image/png', data: picture.toString('base64'), url: 'https://music.apple.com/account/billing' }))
  used('browser_click')
  const r = await tool('show_chart').run({ charts: [{ type: 'gallery', images: [{ image: 'screen', caption: 'Apple Music: pagado' }, { image: 'screen' }] }] }, ctx)
  const chart = board(r)[0]
  assert.equal(chart.type, 'gallery')
  assert.equal(chart.images.length, 2)
  assert.match(chart.images[0].image, /^img_[a-z0-9]+$/)
  assert.equal(chart.images[0].caption, 'Apple Music: pagado')
  // Asked of the desktop once, for this conversation's window, however many pieces name it.
  assert.deepEqual(shots, [ctx.conversationId])
  assert.equal(chart.images[1].image, chart.images[0].image)
  const kept = app.conversations.readImage(chart.images[0].image)!
  assert.equal(kept.mime, 'image/png')
  assert.ok(kept.data.subarray(0, 8).equals(PNG_SIGNATURE))
  assert.ok(!kept.data.includes('hecho en casa de Lupe'))
  // For her: the model gets the line, not the picture nor where it was taken.
  assert.equal(r.images, undefined)
  assert.equal(r.attachments, undefined)
  assert.match(r.content, /Mostré a tu persona una galería de 2 imágenes/)
  assert.ok(!r.content.includes('music.apple.com'))
  // A slide takes it the same way.
  const deck = await tool('show_slides').run({ title: 'Hecho', slides: [{ layout: 'image', image: 'screen', caption: 'El recibo' }] }, ctx)
  assert.match(deck.visual?.kind === 'deck' ? (deck.visual.deck.slides[0] as { image: string }).image : '', /^img_[a-z0-9]+$/)
})

test('«screen» keeps every rule a picture of the page has, and says why not in a sentence', async () => {
  const { ctx, tool, used, page, media } = setup()
  const show = () => tool('show_chart').run({ charts: [{ type: 'gallery', images: [{ image: 'screen', caption: 'Mira' }] }] }, ctx)
  // Nothing was used in this conversation: there is nothing in front of it.
  assert.match((await show()).content, /No se mostró nada\.\nNo enseñé la captura de lo que tienes delante: No tienes ninguna página ni app abierta en esta conversación\./)
  used('browser_open')
  // The desktop refuses a page that holds what the Cofre wrote (agent-browser.ts picture()).
  ;(ctx.app.bridge as any).call = async () => {
    throw new Error('No hago capturas de una página con datos del cofre; usa browser_snapshot')
  }
  const cofre = await show()
  assert.equal(cofre.visual, undefined)
  assert.match(cofre.content, /No enseñé la captura de lo que tienes delante: No hago capturas de una página con datos del cofre/)
  // A password manager's page, were the desktop to picture it, stops at the server as it does for browser_screenshot.
  page(() => ({ mime: 'image/jpeg', data: 'AAAA', url: 'https://pass.proton.me/u/0/vault' }))
  const vault = await show()
  assert.equal(vault.visual, undefined)
  assert.match(vault.content, /No enseñé la captura de lo que tienes delante: No hago capturas aquí: es la página de un gestor de contraseñas/)
  assert.deepEqual(media(), [])
  // The picture that is missing leaves the rest of the board as it is.
  const mixed = await tool('show_chart').run({ charts: [{ type: 'steps', items: [{ title: 'Pagar', status: 'done' }] }, { type: 'gallery', images: ['screen'] }] }, ctx)
  assert.deepEqual(board(mixed).map((c: any) => c.type), ['steps'])
  assert.match(mixed.content, /No enseñé la captura/)
  // An agent whose browser she switched off pictures nothing with it.
  ctx.app.db.setSetting('capabilities.disabled', ['browser'])
  page(() => assert.fail('the browser is off'))
  assert.match((await show()).content, /No tienes ninguna página ni app abierta/)
})

test('«screen» after a step on the Mac is the window of the app the conversation is using, under the Mac’s own rules', async () => {
  const { app, ctx, tool, used } = setup()
  class Spy extends MacEngine {
    calls: { cmd: string; args: any }[] = []
    constructor() {
      super(() => process.execPath, () => ({ MACCTL_SECURE_TYPING: '1' }), [FAKE])
    }
    override call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
      this.calls.push({ cmd, args })
      return super.call<T>(cmd, args, timeoutMs)
    }
  }
  const engine = new Spy()
  setMacEngine(engine)
  cleanup.push(() => engine.stop())
  const mac = (name: string) => computerTools.find((t) => t.name === name)!
  const show = () => tool('show_chart').run({ charts: [{ type: 'gallery', images: [{ image: 'screen', caption: 'La cuenta' }] }] }, ctx)

  await mac('mac_ui').run({ app: 'Calculadora' }, ctx)
  used('mac_ui')
  const r = await show()
  const id = board(r)[0].images[0].image
  assert.equal(app.conversations.readImage(id)!.mime, 'image/png')
  assert.equal(r.images, undefined)
  // The picture is of that app's window, not of the screen.
  const asked = engine.calls.filter((c) => c.args.screenshot === true).at(-1)!
  assert.deepEqual([asked.cmd, asked.args.app], ['state', 'Calculadora'])
  assert.ok(!existsSync(asked.args.out), 'the file the helper wrote is read and removed')

  // A password manager's page in her browser: no picture of it, and the file the helper wrote is deleted unread.
  await mac('mac_ui').run({ app: 'Chrome Pass' }, ctx)
  const vault = await show()
  assert.equal(vault.visual, undefined)
  assert.match(vault.content, /No enseñé la captura de lo que tienes delante: No hago capturas de esta ventana: muestra un gestor de contraseñas/)
  assert.ok(!existsSync(engine.calls.filter((c) => c.args.screenshot === true).at(-1)!.args.out))
})

// ── `files` ───────────────────────────────────────────────────────────────────────────────────────────────

test('`files` hands her a document of the agent’s as a card: its name, type and size, the bytes kept for her apps alone', async () => {
  const { app, ctx, tool, work, media } = setup()
  writeFileSync(join(work, 'recibo-2026-11.pdf'), PDF)
  writeFileSync(join(work, 'grafica.png'), png(40, 30))
  const r = await tool('show_chart').run({ charts: [{ type: 'files', title: 'Tu recibo', items: [{ path: 'recibo-2026-11.pdf', name: 'Recibo de Apple Music' }, join(work, 'grafica.png')] }] }, ctx)
  const chart = board(r)[0]
  assert.equal(chart.type, 'files')
  assert.equal(chart.title, 'Tu recibo')
  const [doc, picture] = chart.items
  // The name the agent gave, with the file's own extension; never where it was on the Mac.
  assert.deepEqual({ ...doc, file: 'x' }, { name: 'Recibo de Apple Music.pdf', mime: 'application/pdf', size: PDF.length, file: 'x' })
  assert.match(doc.file, /^fil_[a-z0-9]+$/)
  assert.ok(!JSON.stringify(r.visual).includes('Trabajo'))
  // A picture is rebuilt like one from the web (its comment is gone) and joins the conversation's pictures.
  assert.equal(picture.name, 'grafica.png')
  assert.match(picture.image, /^img_[a-z0-9]+$/)
  const kept = app.conversations.readImage(picture.image)!
  assert.equal(kept.mime, 'image/png')
  assert.ok(!kept.data.includes('hecho en casa de Lupe'))
  assert.equal(picture.size, kept.data.length)
  assert.match(r.content, /Mostré a tu persona 2 archivos \(«Recibo de Apple Music\.pdf», «grafica\.png»\)/)

  // Served to her apps only once a tool's message shows it, as bytes no page would render.
  const get = await api(app)
  assert.equal((await get(`/api/files/${doc.file}`)).status, 404)
  app.conversations.add(ctx.conversationId, { role: 'tool', content: r.content, toolCallId: 'c1', toolName: 'show_chart', source: 'tool', meta: { visual: r.visual } })
  const served = await get(`/api/files/${doc.file}`)
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('content-type'), 'application/octet-stream')
  assert.equal(served.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PDF)
  assert.equal((await get(`/api/files/${doc.file}`, '')).status, 401)
  assert.equal((await get('/api/files/fil_noexiste')).status, 404)
  assert.equal((await get('/api/files/..%2f..%2ffaro.db')).status, 404)
  // A document she attached herself stays a label: nothing serves it.
  const hers = app.conversations.saveFile(PDF, { name: 'contrato.pdf', mime: 'application/pdf', kind: 'pdf', read: 'ok' }, 'texto')
  app.conversations.add(ctx.conversationId, { role: 'user', content: 'mira esto', files: [hers] })
  assert.equal((await get(`/api/files/${hers.id}`)).status, 404)
  // Deleting the conversation takes what it showed with it.
  assert.ok(media().includes(doc.file) && media().includes(picture.image))
  app.conversations.delete(ctx.conversationId)
  assert.deepEqual(media(), [])
})

test('`files` hands on only what the agent could already hand on, of a kind and a size her apps take, by its bytes', async () => {
  const { ctx, tool, work, dir, media } = setup()
  const show = (path: string) => tool('show_chart').run({ charts: [{ type: 'files', items: [{ path }] }] }, ctx)
  const refused = async (path: string, why: RegExp) => {
    const r = await show(path)
    assert.equal(r.visual, undefined, path)
    assert.match(r.content, /^No se mostró nada\.\nNo adjunté un archivo: /, path)
    assert.match(r.content, why, path)
  }
  await refused('no-esta.pdf', /No encuentro el archivo «no-esta\.pdf»/)
  // Faro's own data, another agent's work folder and the secret folders are closed, also through a link.
  writeFileSync(join(dir, 'datos', 'secreto.txt'), 'la clave')
  await refused(join(dir, 'datos', 'secreto.txt'), /«secreto\.txt» está en una carpeta privada/)
  await refused(join(dir, 'datos', 'faro.db'), /está en una carpeta privada/)
  mkdirSync(join(dir, 'Trabajo', 'agt_otro'), { recursive: true })
  writeFileSync(join(dir, 'Trabajo', 'agt_otro', 'suyo.txt'), 'de otro agente')
  await refused(join(dir, 'Trabajo', 'agt_otro', 'suyo.txt'), /está en una carpeta privada/)
  symlinkSync(join(dir, 'datos', 'secreto.txt'), join(work, 'enlace.txt'))
  await refused('enlace.txt', /«secreto\.txt» está en una carpeta privada/)
  // A second name of a file is not a file of its own.
  linkSync(join(dir, 'datos', 'secreto.txt'), join(work, 'otro-nombre.txt'))
  await refused('otro-nombre.txt', /No pude leer «otro-nombre\.txt»/)
  // A program, a script, a compressed file and a saved page are never handed on; nor a file that is not what its name says.
  for (const name of ['instalar.sh', 'app.dmg', 'todo.zip', 'pagina.html']) {
    writeFileSync(join(work, name), 'echo hola')
    await refused(name, /no es un documento, una imagen, un video ni un audio que pueda enseñar/)
  }
  writeFileSync(join(work, 'falso.pdf'), 'MZ\x90\x00 esto es un programa')
  await refused('falso.pdf', /su contenido no es lo que dice su nombre/)
  writeFileSync(join(work, 'falsa.png'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  await refused('falsa.png', /no es una imagen entera de ese tipo/)
  writeFileSync(join(work, 'otra.jpg'), png(8, 8))
  await refused('otra.jpg', /no es una imagen entera de ese tipo/)
  writeFileSync(join(work, 'vacio.txt'), '')
  await refused('vacio.txt', /No pude leer «vacio\.txt»/)
  // As long as 100 MB and one byte, without writing them (a sparse file).
  writeFileSync(join(work, 'enorme.txt'), 'a')
  truncateSync(join(work, 'enorme.txt'), 100_000_001)
  await refused('enorme.txt', /«enorme\.txt» pesa más de 100 MB/)
  assert.deepEqual(media(), [])
  // What can be shown goes; what cannot is said, each in its sentence.
  writeFileSync(join(work, 'notas.md'), '# Notas\n')
  const some = await tool('show_chart').run({ charts: [{ type: 'files', items: ['notas.md', 'instalar.sh', 'no-esta.pdf'] }] }, ctx)
  assert.deepEqual(board(some)[0].items.map((f: any) => [f.name, f.mime]), [['notas.md', 'text/markdown']])
  assert.match(some.content, /Mostré a tu persona el archivo «notas\.md»/)
  assert.match(some.content, /No adjunté 2 archivos: «instalar\.sh» no es un documento.* No encuentro el archivo «no-esta\.pdf»\./)
  // The shape: a path each, at most five.
  for (const bad of [{ type: 'files', items: [] }, { type: 'files', items: [{ name: 'sin ruta' }] }]) assert.equal(readBoard({ charts: [bad] }).value, undefined, JSON.stringify(bad))
  // More than five are not refused: the first five are handed on, and the model is told how many there were.
  const six = readBoard({ charts: [{ type: 'files', items: Array.from({ length: 6 }, (_, i) => `a${i}.txt`) }] })
  assert.deepEqual((six.value!.charts[0] as { items: { path: string }[] }).items.map((i) => i.path), ['a0.txt', 'a1.txt', 'a2.txt', 'a3.txt', 'a4.txt'])
  assert.ok(six.issues.some((i) => i.severity === 'fixed' && /6 archivos/.test(i.message)))
})
