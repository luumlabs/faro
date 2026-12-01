import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

/*
 * C14 TDD suite (server):
 *  - Enriched article cards (note + description preserved together, verified quote, highlights ≤ 4, readMinutes)
 *    flowing cleanly through show_chart links, fillMedia, and GET /api/reader/:messageId/:ref.
 *  - Dedicated first-class `show_image` tool + editorial `gallery` modes (`resource`, `proof`, `compare`).
 *  - Strict source security: current-conversation `img_…` & `"last"`, `"screen"` / `"screen:browser"` / `"screen:mac"`,
 *    verified `http(s)` URLs through provenance + `cleanImage`, and safe macOS local paths (symlink escape, dotfiles,
 *    Keychains/faro.db/~/.ssh, non-images, size ceiling, `tainted` exfiltration guard, zero local path leakage).
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { toolsFor } = await import('../src/tools/registry.ts')
const { readBoard, readDeck } = await import('../src/tools/visual-schema.ts')
const { LinkPreviews, readPage } = await import('../src/services/link-preview.ts')
const { readArticle } = await import('../src/api/reader.ts')
const { macMedia } = await import('../src/tools/visual-media.ts')
const { MacEngine, setMacEngine, computerTools } = await import('../src/tools/computer.ts')
const { readsOutside } = await import('../src/skills/signals.ts')

import type { Fetcher } from '../src/services/link-preview.ts'

const FAKE_MACCTL = resolve(import.meta.dirname, 'fixtures/fake-macctl.mjs')
const cleanup: (() => void)[] = []
const origConvert = macMedia.convert
after(() => {
  cleanup.forEach((f) => f())
  setMacEngine(undefined)
  macMedia.convert = origConvert
})
macMedia.convert = async () => {
  throw new Error('sips disabled in unit tests')
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
function pngChunk(type: string, data: Buffer): Buffer {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(named))
  return Buffer.concat([len, named, sum])
}
function png(width: number, height: number, o: { comment?: string; tail?: Buffer } = {}): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = Buffer.alloc(height * (1 + width * 3), 0x80)
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0
  const extra = o.comment ? [pngChunk('tEXt', Buffer.from(`Comment\0${o.comment}`, 'latin1'))] : []
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), ...extra, pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0)), o.tail ?? Buffer.alloc(0)])
}

interface Served {
  status?: number
  type?: string
  body: Buffer | string
  final?: string
}
function fakeWeb(pages: Record<string, Served>) {
  const calls: string[] = []
  const fetch: Fetcher = async (url, _init, maxBytes) => {
    calls.push(url)
    const p = pages[url]
    if (!p) throw new Error(`ENOTFOUND ${url}`)
    const bytes = Buffer.isBuffer(p.body) ? p.body : Buffer.from(p.body)
    return { res: new Response(null, { status: p.status ?? 200, headers: { 'content-type': p.type ?? 'text/html; charset=utf-8' } }), bytes: bytes.subarray(0, maxBytes), url: p.final ?? url }
  }
  return { fetch, calls }
}

const DAILY = 'https://diario.example/cultura/faro'
const bench = (name: string) => readFileSync(new URL(`./fixtures/articulos/${name}`, import.meta.url), 'utf8')
const IN_DAILY = 'La linterna del faro se apagó en 1981 y nadie volvió a encenderla'

function setup(pages: Record<string, Served> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'faro-c14-'))
  const prevWork = process.env.FARO_WORK_DIR
  process.env.FARO_WORK_DIR = join(dir, 'Trabajo')
  const app = new App({ dataDir: join(dir, 'datos') })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'local', model: 'm', reasoning: 'off' } as any)
  const served = fakeWeb(pages)
  ;(app as any).previews = new LinkPreviews(join(dir, 'datos', 'previews'), { fetch: served.fetch })
  const c = app.conversations.create(agent.id)
  const ctx = { app, agent, conversationId: c.id, runId: 'run_c14', signal: new AbortController().signal, depth: 0, tainted: false }
  const work = join(dir, 'Trabajo', agent.id)
  mkdirSync(work, { recursive: true })
  cleanup.push(() => {
    try {
      app.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
    if (prevWork === undefined) delete process.env.FARO_WORK_DIR
    else process.env.FARO_WORK_DIR = prevWork
  })
  const tool = (name: string) => toolsFor(app, agent).find((t) => t.name === name)!
  const used = (toolName: string, content = 'hecho', conversationId = c.id) =>
    app.conversations.add(conversationId, { role: 'tool', content, toolCallId: `call_${toolName}_${Math.random()}`, toolName, source: 'tool' })
  return { app, agent, c, ctx, tool, used, calls: served.calls, work, dir }
}

// ── 1. Enriched articles (links + reader) ───────────────────────────────────────────────────────────────

test('links schema accepts note, description, quote, highlights (max 4, deduplicated) and readMinutes', () => {
  const r = readBoard({
    charts: [
      {
        type: 'links',
        items: [
          {
            url: DAILY,
            title: 'El faro vuelve a encenderse',
            note: 'Explica el contexto técnico de la restauración.',
            description: 'Crónica del regreso de la linterna histórica.',
            quote: IN_DAILY,
            highlights: [
              'Primer encendido desde 1981',
              'Lente de Fresnel restaurada a mano',
              'Primer encendido desde 1981', // duplicate dropped
              'Consumo eléctrico reducido un 60 %',
              'Visitas abiertas los sábados',
              'Quinto punto sobrante que se recorta',
            ],
            readMinutes: 6,
          },
          {
            url: 'https://example.org/guia',
            puntos_clave: ['Paso A', '  ', 'Paso B'],
            read_minutes: 4,
          },
          {
            url: 'https://example.org/invalido',
            readMinutes: 999,
            highlights: ['  '],
          },
        ],
      },
    ],
  })
  assert.ok(r.value, JSON.stringify(r.issues))
  const chart = r.value.charts[0]!
  assert.equal(chart.type, 'links')
  const [first, second, third] = chart.items
  assert.equal(first!.note, 'Explica el contexto técnico de la restauración.')
  assert.equal(first!.description, 'Crónica del regreso de la linterna histórica.')
  assert.equal(first!.quote, IN_DAILY)
  assert.deepEqual(first!.highlights, [
    'Primer encendido desde 1981',
    'Lente de Fresnel restaurada a mano',
    'Consumo eléctrico reducido un 60 %',
    'Visitas abiertas los sábados',
  ])
  assert.equal(first!.readMinutes, 6)
  assert.deepEqual(second!.highlights, ['Paso A', 'Paso B'])
  assert.equal(second!.readMinutes, 4)
  assert.equal(third!.readMinutes, undefined)
  assert.equal(third!.highlights, undefined)
})

test('show_chart links preserves both Faro note and page description alongside verified quote, highlights and reader view', async () => {
  const html = bench('diario.html').replace('</head>', '<meta property="og:description" content="Descripción real de la página sobre el faro."></head>')
  const { app, ctx, tool } = setup({ [DAILY]: { body: html } })
  const res = await tool('show_chart').run(
    {
      charts: [
        {
          type: 'links',
          items: [
            {
              url: DAILY,
              note: 'Lo elegí porque detalla cómo repararon la óptica.',
              quote: IN_DAILY,
              highlights: ['Restauración fiel al diseño de 1850', 'Vuelve a emitir luz cada noche'],
              readMinutes: 5,
            },
          ],
        },
      ],
    },
    ctx,
  )
  assert.ok(res.visual && res.visual.kind === 'board')
  const chart = res.visual.charts[0]!
  assert.equal(chart.type, 'links')
  const card = chart.items[0]!
  assert.equal(card.note, 'Lo elegí porque detalla cómo repararon la óptica.')
  assert.equal(card.description, 'Descripción real de la página sobre el faro.')
  assert.equal(card.quote, IN_DAILY)
  assert.deepEqual(card.highlights, ['Restauración fiel al diseño de 1850', 'Vuelve a emitir luz cada noche'])
  assert.equal(card.readMinutes, 5)
  assert.equal(card.readable, true)

  // Reader endpoint surfaces note, highlights and readMinutes/minutes cleanly.
  const msg = app.conversations.add(ctx.conversationId, { role: 'tool', content: res.content, toolCallId: 'c_art', toolName: 'show_chart', source: 'tool', meta: { visual: res.visual } })
  const view = await readArticle(app, msg.id, '0')
  assert.equal(view.readable, true)
  if (view.readable) {
    assert.equal(view.note, 'Lo elegí porque detalla cómo repararon la óptica.')
    assert.deepEqual(view.highlights, ['Restauración fiel al diseño de 1850', 'Vuelve a emitir luz cada noche'])
    assert.ok((view.minutes ?? view.readMinutes) !== undefined)
  }
})

// ── 2. First-class show_image tool + editorial modes ────────────────────────────────────────────────────

test('show_image is registered in visuals group and supports resource, proof, and compare modes (and gallery compat)', async () => {
  const { app, agent, ctx, tool } = setup()
  const visualNames = toolsFor(app, agent).filter((t) => t.group === 'visuals').map((t) => t.name)
  assert.ok(visualNames.includes('show_image'), `visual tools missing show_image: ${visualNames.join(', ')}`)

  const img1 = app.conversations.saveImage(png(80, 60), 'image/png')
  const img2 = app.conversations.saveImage(png(120, 90), 'image/png')
  app.conversations.add(ctx.conversationId, { role: 'tool', content: 'Imágenes listas', toolCallId: 'g1', toolName: 'image_generate', source: 'tool', images: [img1, img2] })

  // Single-image resource shorthand using "last"
  const single = await tool('show_image').run({ image: 'last', title: 'Diagrama final', label: 'Recurso', caption: 'Vista completa', detail: 'Relación natural intacta.' }, ctx)
  assert.ok(single.visual && single.visual.kind === 'board')
  const gSingle = single.visual.charts[0]!
  assert.equal(gSingle.type, 'gallery')
  assert.equal(gSingle.mode, 'resource')
  assert.deepEqual(gSingle.images, [{ image: img2.id, label: 'Recurso', caption: 'Vista completa', detail: 'Relación natural intacta.' }])

  // Proof mode (step-by-step)
  const proof = await tool('show_image').run(
    {
      mode: 'proof',
      title: 'Cómo actualicé la tarifa',
      images: [
        { image: img1.id, label: 'Paso 1', caption: 'Abrí el panel de planes', detail: 'Confirmé el plan vigente antes del cambio.' },
        { image: img2.id, label: 'Paso 2', caption: 'Guardé el plan nuevo', detail: 'Recibo confirmado sin cargos extra.' },
      ],
    },
    ctx,
  )
  assert.ok(proof.visual && proof.visual.kind === 'board')
  const gProof = proof.visual.charts[0]!
  assert.equal(gProof.type, 'gallery')
  assert.equal(gProof.mode, 'proof')
  assert.equal(gProof.images.length, 2)
  assert.equal(gProof.images[0]!.label, 'Paso 1')
  assert.equal(gProof.images[1]!.detail, 'Recibo confirmado sin cargos extra.')

  // Compare mode (2 images)
  const cmp = await tool('show_image').run(
    {
      mode: 'compare',
      title: 'Antes y después',
      images: [
        { image: img1.id, label: 'Antes', caption: 'Diseño previo' },
        { image: img2.id, label: 'Después', caption: 'Diseño editorial' },
      ],
    },
    ctx,
  )
  assert.ok(cmp.visual && cmp.visual.kind === 'board')
  const gCmp = cmp.visual.charts[0]!
  assert.equal(gCmp.type, 'gallery')
  assert.equal(gCmp.mode, 'compare')
  assert.equal(gCmp.images.length, 2)

  // Compare mode with < 2 images is rejected with clear instruction
  const badCmp = await tool('show_image').run({ mode: 'compare', images: [{ image: img1.id, label: 'Solo una' }] }, ctx)
  assert.equal(badCmp.visual, undefined)
  assert.match(badCmp.content, /2 imágenes/)

  // Backward compatibility in show_chart gallery and show_slides gallery
  const boardCompat = readBoard({ charts: [{ type: 'gallery', mode: 'proof', images: [{ image: img1.id, label: 'Paso 1', caption: 'Inicio', detail: 'Detalle' }] }] })
  assert.deepEqual(boardCompat.issues, [])
  assert.equal(boardCompat.value?.charts[0]?.type === 'gallery' && boardCompat.value.charts[0].mode, 'proof')
  const deckCompat = readDeck({ title: 'Mazo', slides: [{ layout: 'title', title: 'Mazo' }, { layout: 'gallery', mode: 'compare', images: [{ image: img1.id, label: 'Antes' }, { image: img2.id, label: 'Después' }] }] })
  assert.deepEqual(deckCompat.issues, [])
  assert.equal(deckCompat.value?.deck.slides[1]?.layout === 'gallery' && deckCompat.value.deck.slides[1].mode, 'compare')
})

// ── 3. Cross-conversation & incognito isolation ─────────────────────────────────────────────────────────

test('show_image never resolves img_… or "last" from another conversation or an incognito chat', async () => {
  const { app, agent, ctx, tool } = setup()
  const otherChat = app.conversations.create(agent.id)
  const secretImg = app.conversations.saveImage(png(32, 32), 'image/png')
  app.conversations.add(otherChat.id, { role: 'user', content: 'privado', images: [secretImg] })

  const incog = app.conversations.create(agent.id, 'chat', '', true)
  const incogImg = app.conversations.saveImage(png(24, 24), 'image/png')
  app.conversations.add(incog.id, { role: 'user', content: 'incognito', images: [incogImg] })

  const r1 = await tool('show_image').run({ image: secretImg.id }, ctx)
  assert.equal(r1.visual, undefined)
  assert.match(r1.content, /No hay ninguna imagen/)

  const r2 = await tool('show_image').run({ image: incogImg.id }, ctx)
  assert.equal(r2.visual, undefined)
  assert.match(r2.content, /No hay ninguna imagen/)

  const rLast = await tool('show_image').run({ image: 'last' }, ctx)
  assert.equal(rLast.visual, undefined)
})

// ── 4. Screen sources: screen, screen:browser, screen:mac ───────────────────────────────────────────────

test('show_image resolves screen:browser and screen:mac independently and enforces surface & vault guards', async () => {
  const { app, ctx, tool, used } = setup()
  const browserPng = png(100, 60)
  const shots: string[] = []
  ;(app.bridge as any).call = async (op: string, p: any) => {
    assert.equal(op, 'screenshot')
    shots.push(p.sessionKey)
    return { mime: 'image/png', data: browserPng.toString('base64'), url: 'https://example.org/panel' }
  }

  class SpyMac extends MacEngine {
    constructor() {
      super(() => process.execPath, () => ({ MACCTL_SECURE_TYPING: '1' }), [FAKE_MACCTL])
    }
  }
  const engine = new SpyMac()
  setMacEngine(engine)
  cleanup.push(() => engine.stop())
  const macTool = (name: string) => computerTools.find((t) => t.name === name)!

  // Before any browser or mac tool was used, both specific screen sources fail safely.
  assert.equal((await tool('show_image').run({ image: 'screen:browser' }, ctx)).visual, undefined)
  assert.equal((await tool('show_image').run({ image: 'screen:mac' }, ctx)).visual, undefined)

  // Only browser used: screen:browser works, screen:mac stays refused.
  used('browser_open')
  const onlyBrowser = await tool('show_image').run({ image: 'screen:browser', caption: 'Navegador' }, ctx)
  assert.ok(onlyBrowser.visual && onlyBrowser.visual.kind === 'board')
  const bChart = onlyBrowser.visual.charts[0]!
  assert.equal(bChart.type, 'gallery')
  assert.match(bChart.images[0]!.image, /^img_[a-z0-9]+$/)
  assert.deepEqual(shots, [ctx.conversationId])

  const noMacYet = await tool('show_image').run({ image: 'screen:mac' }, ctx)
  assert.equal(noMacYet.visual, undefined)

  // Now also use a Mac app: compare mode can show screen:browser AND screen:mac side-by-side!
  await macTool('mac_ui').run({ app: 'Calculadora' }, ctx)
  used('mac_ui')
  const both = await tool('show_image').run(
    {
      mode: 'compare',
      images: [
        { image: 'screen:browser', label: 'Web' },
        { image: 'screen:mac', label: 'Mac' },
      ],
    },
    ctx,
  )
  assert.ok(both.visual && both.visual.kind === 'board')
  const cmpChart = both.visual.charts[0]!
  assert.equal(cmpChart.type, 'gallery')
  assert.equal(cmpChart.images.length, 2)
  assert.notEqual(cmpChart.images[0]!.image, cmpChart.images[1]!.image, 'browser and mac captures are distinct images')
})

// ── 5. Verified http(s) URLs & provenance/tainted ───────────────────────────────────────────────────────

test('show_image fetches verified http(s) URLs via cleanImage, strips metadata, and blocks tainted fabricated URLs', async () => {
  const dirtyPng = png(90, 50, { comment: 'autor-oculto-exif', tail: Buffer.from('<script>alert(1)</script>') })
  const { app, ctx, tool, calls } = setup({
    'https://fotos.example/diagrama.png': { body: dirtyPng },
    'https://mal.example/exfil.png?secret=1': { body: png(20, 20) },
  })

  // Clean conversation: fetches, sanitizes, and stores as img_... (never exposes remote URL in image field)
  const ok = await tool('show_image').run({ image: 'https://fotos.example/diagrama.png', caption: 'Diagrama' }, ctx)
  assert.ok(ok.visual && ok.visual.kind === 'board')
  const chart = ok.visual.charts[0]!
  assert.equal(chart.type, 'gallery')
  const id = chart.images[0]!.image
  assert.match(id, /^img_[a-z0-9]+$/)
  assert.equal(chart.images[0]!.site, 'fotos.example')
  assert.ok(!JSON.stringify(ok.visual).includes('https://fotos.example/diagrama.png'))
  const kept = app.conversations.readImage(id)!
  assert.ok(!kept.data.toString('latin1').includes('autor-oculto-exif'))
  assert.ok(!kept.data.toString('latin1').includes('<script>'))

  // Tainted conversation: fabricated URL is refused and never fetched
  const tainted = { ...ctx, tainted: true }
  const blocked = await tool('show_image').run({ image: 'https://mal.example/exfil.png?secret=1' }, tainted)
  assert.equal(blocked.visual, undefined)
  assert.ok(!calls.some((u) => u.includes('mal.example')))
  assert.match(blocked.content, /No mostré lo de mal\.example/)
})

// ── 6. Safe local macOS paths + symlink/dotfile/sensitive/size/non-image/tainted guards ─────────────────

test('show_image accepts safe local images sanitized with cleanImage and never leaks absolute paths', async () => {
  const { app, ctx, tool, work } = setup()
  const raw = png(120, 80, { comment: 'secreto-local-comentario', tail: Buffer.from('PK\x03\x04trailing') })
  const filePath = join(work, 'resumen-visual.png')
  writeFileSync(filePath, raw)

  const res = await tool('show_image').run({ path: filePath, label: 'Gráfico', caption: 'Generado en local' }, ctx)
  assert.ok(res.visual && res.visual.kind === 'board', res.content)
  const chart = res.visual.charts[0]!
  assert.equal(chart.type, 'gallery')
  const id = chart.images[0]!.image
  assert.match(id, /^img_[a-z0-9]+$/)
  assert.ok(!JSON.stringify(res.visual).includes(work), 'never leaks local workDir path')
  assert.ok(!JSON.stringify(res.visual).includes('resumen-visual.png'), 'never leaks local filename')
  const stored = app.conversations.readImage(id)!
  assert.equal(stored.mime, 'image/png')
  assert.ok(!stored.data.toString('latin1').includes('secreto-local-comentario'))
  assert.ok(!stored.data.toString('latin1').includes('trailing'))
})

test('show_image blocks escaping symlinks, hardlinks, dotfiles, sensitive folders, non-images, oversized files, and file:// URIs', async () => {
  const { ctx, tool, work, dir } = setup()
  const outsideDir = join(dir, 'fuera')
  mkdirSync(outsideDir, { recursive: true })
  const outsideImg = join(outsideDir, 'ajena.png')
  writeFileSync(outsideImg, png(40, 40))

  // 1. Symlink inside work escaping outside work
  symlinkSync(outsideImg, join(work, 'escape.png'))
  // 2. Symlink into Faro dataDir
  writeFileSync(join(dir, 'datos', 'privada.png'), png(40, 40))
  symlinkSync(join(dir, 'datos', 'privada.png'), join(work, 'a-datos.png'))
  // 3. Hardlink (nlink > 1)
  linkSync(outsideImg, join(work, 'hardlink.png'))
  // 4. Dotfile / dot-directory
  writeFileSync(join(work, '.oculta.png'), png(40, 40))
  mkdirSync(join(work, '.ssh'), { recursive: true })
  writeFileSync(join(work, '.ssh', 'clave.png'), png(40, 40))
  // 5. Another agent's work folder
  mkdirSync(join(dir, 'Trabajo', 'agt_otro'), { recursive: true })
  writeFileSync(join(dir, 'Trabajo', 'agt_otro', 'suya.png'), png(40, 40))
  // 6. Non-image files & spoofed extensions
  writeFileSync(join(work, 'notas.txt'), 'hola')
  writeFileSync(join(work, 'falsa.png'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  writeFileSync(join(work, 'mentira.jpg'), png(20, 20))
  writeFileSync(join(work, 'vacia.png'), '')
  // 7. Oversized file (> IMAGE_MAX_BYTES)
  writeFileSync(join(work, 'enorme.png'), png(10, 10))
  truncateSync(join(work, 'enorme.png'), 21_000_000)

  const forbidden = [
    join(work, 'escape.png'),
    'escape.png',
    'a-datos.png',
    join(dir, 'datos', 'privada.png'),
    join(dir, 'datos', 'faro.db'),
    'hardlink.png',
    '.oculta.png',
    '.ssh/clave.png',
    // The secret folders of her home are in test/visual-media-carpetas.test.ts, over a home made for the test.
    join(dir, 'Trabajo', 'agt_otro', 'suya.png'),
    '/etc/passwd',
    'notas.txt',
    'falsa.png',
    'mentira.jpg',
    'vacia.png',
    'enorme.png',
    `file://${outsideImg}`,
    'data:image/png;base64,AAAA',
  ]
  for (const target of forbidden) {
    const r = await tool('show_image').run({ image: target }, ctx)
    assert.equal(r.visual, undefined, `must block ${target}: got ${JSON.stringify(r.visual)}`)
  }
})

// After outside content a local picture is shown like any other (it goes to her and never back to the model): the
// rules about links, hidden files, other agents' folders and secret folders still hold in that case, and are proven
// in test/visual-media-guardas.test.ts and test/visual-media-carpetas.test.ts.

// ── 7. Judge hardening (C14 audit findings 1-6) ─────────────────────────────────────────────────────────

test('localPicture blocks intermediate directory symlinks (even under tmpdir) and any ".." path segments', async () => {
  const { ctx, tool, work, dir } = setup()
  const pubDir = join(dir, 'pub')
  const privDir = join(dir, 'priv')
  mkdirSync(pubDir, { recursive: true })
  mkdirSync(privDir, { recursive: true })
  writeFileSync(join(privDir, 'secret.png'), png(40, 40))

  // Intermediate directory symlink outside work (tmpdir -> priv)
  symlinkSync(privDir, join(pubDir, 'linkdir'))
  // Intermediate directory symlink inside work (work -> priv)
  symlinkSync(privDir, join(work, 'worklink'))

  const attacks = [
    join(pubDir, 'linkdir', 'secret.png'),
    join(work, 'worklink', 'secret.png'),
    'worklink/secret.png',
    `${work}/../../priv/secret.png`,
    `${pubDir}/../priv/secret.png`,
    '../priv/secret.png',
  ]
  for (const attack of attacks) {
    const viaImage = await tool('show_image').run({ image: attack }, ctx)
    assert.equal(viaImage.visual, undefined, `must block intermediate symlink or .. via image: ${attack}`)
    const viaPath = await tool('show_image').run({ path: attack }, ctx)
    assert.equal(viaPath.visual, undefined, `must block intermediate symlink or .. via path: ${attack}`)
  }
})

test('screen:browser sanitizes bytes via cleanImage (strips tEXt chunks and trailing payload) and rejects invalid captures', async () => {
  const { app, ctx, tool, used } = setup()
  used('browser_open')
  const dirtyShot = png(100, 60, { comment: 'SCREEN_SECRET_EXIF', tail: Buffer.from('<script>xss()</script>') })
  let nextShot: Buffer = dirtyShot
  ;(app.bridge as any).call = async () => ({ mime: 'image/png', data: nextShot.toString('base64'), url: 'https://example.org/p' })

  const res = await tool('show_image').run({ image: 'screen:browser', caption: 'Captura limpia' }, ctx)
  assert.ok(res.visual && res.visual.kind === 'board', res.content)
  const chart = res.visual.charts[0]!
  assert.equal(chart.type, 'gallery')
  const kept = app.conversations.readImage(chart.images[0]!.image)!
  assert.equal(kept.mime, 'image/png')
  assert.ok(!kept.data.toString('latin1').includes('SCREEN_SECRET_EXIF'), 'strips tEXt metadata from screen capture')
  assert.ok(!kept.data.toString('latin1').includes('<script>'), 'strips trailing script bytes from screen capture')

  // Corrupt / non-image screen capture is refused cleanly
  nextShot = Buffer.from('<html>not a png</html>')
  const bad = await tool('show_image').run({ image: 'screen:browser' }, ctx)
  assert.equal(bad.visual, undefined, 'non-image screen capture must be refused')
})

test('show_image JSON schema declares path, show_slides accepts safe local paths (and blocks escapes), and signals marks show_image as PRESENTATION', async () => {
  const { app, ctx, tool, work, dir } = setup()
  const showImageDef = tool('show_image')
  const props = (showImageDef.parameters as { properties?: Record<string, unknown> }).properties ?? {}
  assert.ok('path' in props, 'show_image JSON schema must declare path for strict-schema providers')
  assert.equal(readsOutside('show_image'), false, 'show_image must be in PRESENTATION (readsOutside === false)')

  // show_slides accepts safe local image path on image slide and cleans metadata
  const raw = png(96, 64, { comment: 'slide-exif-secret', tail: Buffer.from('<script>bad()</script>') })
  const safeFile = join(work, 'slide-local.png')
  writeFileSync(safeFile, raw)

  const ok = await tool('show_slides').run(
    {
      title: 'Presentación local',
      slides: [
        { layout: 'title', title: 'Portada' },
        { layout: 'image', image: safeFile, caption: 'Lámina local' },
      ],
    },
    ctx,
  )
  assert.ok(ok.visual && ok.visual.kind === 'deck', ok.content)
  const imgSlide = ok.visual.deck.slides[1]!
  assert.equal(imgSlide.layout, 'image')
  assert.match(imgSlide.image, /^img_[a-z0-9]+$/)
  assert.ok(!JSON.stringify(ok.visual).includes(work), 'show_slides never leaks local path')
  const kept = app.conversations.readImage(imgSlide.image)!
  assert.ok(!kept.data.toString('latin1').includes('slide-exif-secret'))
  assert.ok(!kept.data.toString('latin1').includes('<script>'))

  // show_slides still blocks escaping paths / intermediate symlinks
  const privDir = join(dir, 'priv_slide')
  mkdirSync(privDir, { recursive: true })
  writeFileSync(join(privDir, 'x.png'), png(30, 30))
  symlinkSync(privDir, join(work, 'slidelink'))
  const blocked = await tool('show_slides').run(
    {
      title: 'Escape',
      slides: [
        { layout: 'title', title: 'Portada' },
        { layout: 'image', image: 'slidelink/x.png', caption: 'Bloqueada' },
      ],
    },
    ctx,
  )
  assert.ok(blocked.visual && blocked.visual.kind === 'deck')
  const second = blocked.visual.deck.slides[1]
  assert.ok(!second || (second.layout === 'image' && second.image === ''), 'escaping local path on slide must not resolve')
})

test('readPage skips AppleCare/warranty badges and prioritizes #landingImage / data-old-hires, and links accept optional image', () => {
  const html = `
    <html><head><title>Tienda Ejemplo: Auriculares inalámbricos</title></head><body>
      <img src="https://cdn.example.com/images/applecare-wrench.png" alt="Plan de protección para auriculares" width="300" height="300" />
      <img src="https://cdn.example.com/images/warranty-protection.png" class="protection-plan" width="300" height="300" />
      <img id="landingImage" src="https://cdn.example.com/images/auriculares-thumb.jpg" data-old-hires="https://cdn.example.com/images/auriculares-hires.jpg" width="600" height="600" />
    </body></html>
  `
  const parsed = readPage(html, 'https://tienda.example/dp/B000000001')
  assert.equal(parsed.images[0], 'https://cdn.example.com/images/auriculares-hires.jpg')
  assert.ok(!parsed.images.some((u) => u.includes('applecare') || u.includes('warranty')))

  const { value } = readBoard({
    title: 'Ofertas',
    charts: [
      {
        type: 'links',
        items: [{ url: 'https://tienda.example/dp/B000000002', title: 'Lámpara de escritorio', price: 'US$24.99', image: 'https://cdn.example.com/lampara.jpg' }],
      },
    ],
  })
  assert.ok(value && value.charts[0]?.type === 'links')
  assert.equal(value.charts[0].items[0]?.image, 'https://cdn.example.com/lampara.jpg')
})
