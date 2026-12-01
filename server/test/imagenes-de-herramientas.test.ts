import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, crc32 } from 'node:zlib'

/*
 * Pictures a tool returns (a connector, a plugin) reach the model as every provider takes them: one a provider
 * refuses (an SVG, one over 5 MB or 8000 px) would be replayed, and refused, in every later request of the chat.
 */

process.env.FARO_SECRETS = 'file'

const { App } = await import('../src/app.ts')
const { PROVIDERS } = await import('../src/providers/catalog.ts')
const { ProviderError } = await import('../src/providers/types.ts')
const { coreTools } = await import('../src/tools/core.ts')
const { forModel, modelReady, rasterSize } = await import('../src/services/model-images.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])) >>> 0, 0)
    return Buffer.concat([head, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  const rows = Buffer.alloc((width + 1) * height)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="file:///etc/hosts"/></svg>')
const hasConverter = existsSync(process.platform === 'linux' ? '/usr/bin/vipsthumbnail' : '/usr/bin/sips')

test('a picture every provider takes goes as it is, with the type its bytes are', async () => {
  const small = png(40, 20)
  assert.deepEqual(rasterSize(small), { width: 40, height: 20 })
  assert.deepEqual(modelReady(small), { data: small, mime: 'image/png' })
  const said = await forModel(small, 'image/jpeg')
  assert.ok('data' in said && said.data === small && said.mime === 'image/png')
  assert.equal(modelReady(SVG), undefined)
  assert.equal(modelReady(png(9000, 2)), undefined, 'wider than 8000 px')
  // A JPEG whose size this cannot read still goes: only a size known to be too big is held back.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9, 0x00, 0x00, 0x00, 0x00])
  assert.equal(rasterSize(jpeg), undefined)
  assert.equal(modelReady(jpeg)?.mime, 'image/jpeg')
})

test('an SVG is never drawn, and what cannot be redrawn is left out with why', async () => {
  assert.deepEqual(await forModel(SVG, 'image/svg+xml'), { left: 'SVG' })
  assert.deepEqual(await forModel(SVG, 'image/png'), { left: 'SVG' }, 'by its bytes too')
  const left = await forModel(Buffer.from('not a picture'), 'image/bmp')
  assert.deepEqual(left, { left: 'image/bmp' })
})

test('a picture under the byte limit but over the pixel limit is redrawn within both limits', { skip: !hasConverter }, async () => {
  const panorama = png(9000, 30)
  const wide = await forModel(panorama, 'image/png')
  assert.ok('data' in wide, JSON.stringify(wide))
  assert.equal(wide.mime, 'image/jpeg')
  const size = rasterSize(wide.data)!
  assert.ok(size.width <= 4096 && size.height <= 4096, JSON.stringify(size))
  const { fitPicture } = await import('../src/services/picture-fit.ts')
  const uploaded = await fitPicture({ data: panorama, mime: 'image/heic' })
  assert.equal(uploaded.mime, 'image/jpeg')
  assert.ok(rasterSize(uploaded.data)!.width <= 2048)
})

// ── In a turn ─────────────────────────────────────────────────────────────────────────────────────────────

const requests: ChatRequest[] = []
PROVIDERS.push({
  id: 'fake-tool-images',
  label: 'Fake',
  auth: 'none',
  defaultBaseUrl: 'http://fake.invalid',
  description: '',
  cacheStrategy: '',
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    requests.push(req)
    // What Anthropic answers: only JPEG, PNG, GIF or WebP.
    for (const m of req.messages) for (const img of m.images ?? []) if (!/^image\/(jpeg|png|gif|webp)$/.test(img.mime)) throw new ProviderError(`messages: image media_type ${img.mime} is not supported`, 400)
    const last = req.messages.at(-1)!
    const calls = last.role === 'user' && last.content.startsWith('Enséñame el diagrama') ? [{ id: 'c1', name: 'task_list', arguments: '{}' }] : undefined
    yield { type: 'done', finishReason: calls ? 'tool_calls' : 'stop', usage: { input: 10, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: calls ? '' : 'Listo', toolCalls: calls } }
  },
  async models() {
    return [{ id: 'm', tools: true, vision: true }]
  },
})

test('a connector that returns an SVG does not break the chat: the model is told it was left out, and the next message works', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tool-images-'))
  const app = new App({ dataDir: dir, realMac: false })
  const tool = coreTools.find((x) => x.name === 'task_list')!
  const original = tool.run
  tool.run = async () => ({ content: 'Diagrama', images: [{ mime: 'image/svg+xml', data: SVG.toString('base64') }, { mime: 'image/png', data: png(30, 20).toString('base64') }] })
  t.after(async () => {
    tool.run = original
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-tool-images', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  await app.runtime.turn(chat.id, { text: 'Enséñame el diagrama', source: 'mac' }, { depth: 0 })
  const shown = app.conversations.messages(chat.id, { includeHidden: true }).find((m) => m.source === 'tool-image')!
  assert.equal(shown.images?.length, 1, 'only the PNG')
  assert.match(shown.content, /Una no se pudo mostrar \(SVG\)/)
  await app.runtime.turn(chat.id, { text: '¿Y ahora?', source: 'mac' }, { depth: 0 })
  assert.equal(app.conversations.messages(chat.id).at(-1)!.content, 'Listo')
  assert.ok(requests.at(-1)!.messages.some((m) => m.images?.some((i) => i.mime === 'image/png')))
})

test('a chat that already kept an SVG is read without it, so it works again', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-tool-images-'))
  const app = new App({ dataDir: dir, realMac: false })
  t.after(async () => {
    await app.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = app.agents.create({ template: 'main', role: 'main', provider: 'fake-tool-images', model: 'm', reasoning: 'off' } as any)
  const chat = app.conversations.create(agent.id)
  const stored = [app.conversations.saveImage(SVG, 'image/svg+xml'), app.conversations.saveImage(png(10, 10), 'image/jpeg')]
  app.conversations.add(chat.id, { role: 'user', content: '(Imágenes devueltas por x.)', images: stored, source: 'tool-image', hidden: true })
  const [m] = app.conversations.history(app.conversations.get(chat.id), true)
  assert.deepEqual(m!.images!.map((i) => i.mime), ['image/png'], 'the PNG, with the type its bytes are')
  assert.match(m!.content, /1 imagen\(es\) en un formato que el modelo no puede leer/)
})
