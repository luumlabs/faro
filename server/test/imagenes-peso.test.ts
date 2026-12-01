import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { cameraJpegOfSize } from './fixtures/camera-jpeg.ts'

/*
 * Pictures and the size of a request: a chat that takes many screenshots, or big photos, must not grow past what a
 * provider accepts (then every later message of the chat would fail), and a HEIC photo reaches the model as a JPEG.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { IMAGE_BYTES_BUDGET, IMAGE_BYTES_BUDGETS } = await import('../src/agents/conversations.ts')
const { fitPicture, PICTURE_MAX_BYTES } = await import('../src/services/picture-fit.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { gemini } = await import('../src/providers/gemini.ts')

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'faro-img-'))
  const app = new App({ dataDir: dir })
  const faro = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash', reasoning: 'off' } as any)
  const chat = app.conversations.create(faro.id)
  // A PNG header in front: what no provider can read (not a raster) never reaches a request.
  const png = (mb: number) => {
    const bytes = Buffer.alloc(Math.round(mb * 1_000_000), 7)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
    return app.conversations.saveImage(bytes, 'image/png')
  }
  const shot = (label: string, mb = 1.5) => app.conversations.add(chat.id, { role: 'user', content: `captura ${label}`, source: 'tool-image', hidden: true, images: [png(mb)] } as any)
  const history = () => app.conversations.history(app.conversations.get(chat.id), true)
  const inlined = () => history().flatMap((m) => (m.images ?? []).map(() => m.content))
  return { app, chat, png, shot, history, inlined, cleanup: () => (app.db.close(), rmSync(dir, { recursive: true, force: true })) }
}

test('many screenshots: a request carries at most the picture budget, the newest ones, and says what it left out', () => {
  const { app, chat, shot, history, cleanup } = setup()
  app.conversations.add(chat.id, { role: 'user', content: 'haz esto', source: 'mac' } as any)
  for (let i = 1; i <= 24; i++) shot(String(i))
  const sent = () => history().reduce((n, m) => n + (m.images ?? []).reduce((k, img) => k + Buffer.from(img.data, 'base64').length, 0), 0)
  assert.ok(sent() <= IMAGE_BYTES_BUDGET, `${sent()} bytes of pictures`)
  // Merged by role the way a provider gets them: what is in the text and what has a picture.
  const withPicture = () => history().flatMap((m) => (m.images?.length ? [m.images.length] : [])).reduce((n, k) => n + k, 0)
  const text = () => history().map((m) => m.content).join('\n')
  assert.ok(withPicture() >= 3 && withPicture() < 24, String(withPicture()))
  assert.match(text(), /captura 24/)
  assert.match(text(), /captura 1\n\(Una imagen antigua quitada para aligerar la conversación\.\)/, 'the oldest says it was left out')
  assert.doesNotMatch(text(), /captura 24\n\(Una imagen antigua/, 'the newest is shown')
  // The same ones stay out on the next steps, so the cached prefix is not rewritten at every step.
  shot('25')
  assert.match(text(), /captura 1\n\(Una imagen antigua quitada/)
  assert.ok(sent() <= IMAGE_BYTES_BUDGET)
  cleanup()
})

test('a few screenshots all go; her own pictures outlast the screenshots when the budget is tight', () => {
  const { shot, inlined, cleanup } = setup()
  for (let i = 1; i <= 5; i++) shot(String(i))
  assert.equal(inlined().length, 5, '7,5 MB is within the budget')
  cleanup()
  const t = setup()
  t.app.conversations.add(t.chat.id, { role: 'user', content: 'mira mi foto', source: 'mac', images: [t.png(3)] } as any)
  for (let i = 1; i <= 12; i++) t.shot(String(i))
  const kept = t.history().filter((m) => m.images?.length).map((m) => m.content)
  assert.ok(kept.some((c) => c.startsWith('mira mi foto')), 'her photo stays')
  assert.ok(!kept.some((c) => c.includes('captura 1\n') || c === 'captura 1'), 'the oldest screenshot went first')
  t.cleanup()
})

test('a model that cannot see gets no pictures and the same note as before', () => {
  const { app, chat, shot, cleanup } = setup()
  for (let i = 1; i <= 20; i++) shot(String(i))
  const blind = app.conversations.history(app.conversations.get(chat.id), false)
  assert.equal(blind.filter((m) => m.images?.length).length, 0)
  cleanup()
})

test('a HEIC photo reaches the model as a JPEG, a picture over 3,9 MB is shrunk once, the rest is left as it came', async () => {
  const calls: (number | undefined)[] = []
  const convert = (sizes: number[]) => async (_in: string, out: string, side: number | undefined) => {
    calls.push(side)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(out, cameraJpegOfSize(sizes[Math.min(calls.length - 1, sizes.length - 1)]!))
  }
  const heic = { data: Buffer.alloc(2_000_000, 9), mime: 'image/heic' }
  const jpeg = await fitPicture(heic, convert([500_000]))
  assert.equal(jpeg.mime, 'image/jpeg')
  assert.equal(jpeg.data.length, 500_000)
  assert.deepEqual(calls, [undefined])
  // Over the limit: a first try at 2048 px, then 1280 px when that is still too big.
  calls.length = 0
  const big = { data: Buffer.alloc(9_000_000, 3), mime: 'image/png' }
  const shrunk = await fitPicture(big, convert([PICTURE_MAX_BYTES + 1, 900_000]))
  assert.deepEqual([shrunk.mime, shrunk.data.length, calls], ['image/jpeg', 900_000, [2048, 1280]])
  // Small pictures are not touched; a failing converter returns the picture as it came.
  calls.length = 0
  const small = { data: Buffer.alloc(100_000, 1), mime: 'image/png' }
  assert.equal(await fitPicture(small, convert([1])), small)
  assert.deepEqual(calls, [])
  const failing = async () => { throw new Error('sips failed') }
  assert.equal(await fitPicture(big, failing), big)
  assert.equal(await fitPicture(heic, failing), heic)
  // A conversion that is not smaller is not kept for a picture that did not need its format changed.
  assert.equal(await fitPicture(big, convert([9_500_000])), big)
})

test('a converter that exits successfully with only a JPEG header cannot replace the original photo', async () => {
  const { writeFile } = await import('node:fs/promises')
  const { pictureAsJpeg } = await import('../src/services/picture-fit.ts')
  const camera = { data: Buffer.from('original phone picture'), mime: 'image/heic' }
  const truncated = async (_input: string, output: string) => writeFile(output, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xd9]))
  assert.equal(await fitPicture(camera, truncated), camera)
  assert.equal(await pictureAsJpeg(camera.data, () => true, truncated), undefined)
})

test('the system converter fits a large bitmap within the provider limit and reads a phone picture by its bytes', { skip: !existsSync(process.platform === 'linux' ? '/usr/bin/vipsthumbnail' : '/usr/bin/sips') }, async () => {
  // A 24-bit BMP of 1800 × 1800 px is about 9,7 MB: sips reads it by its content, whatever the label says.
  const w = 1800, h = 1800
  const row = w * 3
  const header = Buffer.alloc(54)
  header.write('BM', 0)
  header.writeUInt32LE(54 + row * h, 2)
  header.writeUInt32LE(54, 10)
  header.writeUInt32LE(40, 14)
  header.writeInt32LE(w, 18)
  header.writeInt32LE(h, 22)
  header.writeUInt16LE(1, 26)
  header.writeUInt16LE(24, 28)
  const pixels = Buffer.alloc(row * h)
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 31 + (i >> 8) * 17) & 255
  const picture = { data: Buffer.concat([header, pixels]), mime: 'image/png' }
  assert.ok(picture.data.length > PICTURE_MAX_BYTES)
  const fitted = await fitPicture(picture)
  assert.equal(fitted.mime, 'image/jpeg')
  assert.ok(fitted.data.length <= PICTURE_MAX_BYTES && fitted.data.length > 1000, String(fitted.data.length))
  assert.deepEqual([...fitted.data.subarray(0, 3)], [0xff, 0xd8, 0xff])
  const labelled = await fitPicture({ data: picture.data, mime: 'image/heic' })
  assert.equal(labelled.mime, 'image/jpeg')
})

test('the picture budget follows the provider: Anthropic keeps ten 1,2 MB captures, Gemini and an unknown provider still trim', () => {
  const { app, chat, shot, cleanup } = setup()
  for (let i = 1; i <= 10; i++) shot(String(i), 1.2)
  const kept = (provider?: string) => app.conversations.history(app.conversations.get(chat.id), true, Infinity, provider).filter((m) => m.images?.length).length
  const sent = (provider?: string) => app.conversations.history(app.conversations.get(chat.id), true, Infinity, provider).reduce((n, m) => n + (m.images ?? []).reduce((k, img) => k + Buffer.from(img.data, 'base64').length, 0), 0)
  // The ids the agents really have: every key of the budget is a provider of the catalog.
  const ids = PROVIDERS.map((p) => p.id)
  for (const id of Object.keys(IMAGE_BYTES_BUDGETS)) assert.ok(ids.includes(id), `${id} is a provider id`)
  assert.equal(kept('anthropic'), 10, '12 MB fits the 22 MB Anthropic takes')
  assert.equal(kept('openai'), 10)
  // 13,2 MB: within Gemini's own 14 MB (by its real id), over the cautious 12 MB of a provider not listed.
  shot('11', 1.2)
  assert.equal(kept(gemini.id), 11, `Gemini keeps its own budget (${sent(gemini.id)} bytes)`)
  assert.ok(sent() <= IMAGE_BYTES_BUDGET && kept() < 11, 'a provider not listed keeps the cautious budget')
  for (let i = 12; i <= 18; i++) shot(String(i), 1.2)
  assert.equal(kept('anthropic'), 18, '21,6 MB is still within 22 MB')
  assert.ok(kept(gemini.id) < 18 && kept(gemini.id) >= 4 && sent(gemini.id) <= IMAGE_BYTES_BUDGETS[gemini.id]!, 'Gemini is trimmed past its 14 MB')
  cleanup()
})
