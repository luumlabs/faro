import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { png } from './support/pictures.ts'
import { cleanupVisualApps, visualApp } from './support/visual-app.ts'
import { toolResultMessage, type ToolResult } from '../src/tools/types.ts'
import { macMedia } from '../src/tools/visual-media.ts'

/*
 * A key on the page: provider_connect finds it there and the screenshots of that turn are not kept (agents/conversations.ts
 * keepNoCaptures, swept when the turn ends). The pictures of the screen that a visual keeps for her (show_image,
 * a gallery or a slide that says «screen») are the same pixels and leave with them: out of media/, and out of the
 * message that showed them. A picture of a file of hers, or from the web, is not a capture and stays.
 */

after(cleanupVisualApps)
macMedia.convert = async () => {
  throw new Error('sips is not used in tests')
}

type Kit = ReturnType<typeof visualApp>

/** What the agent's loop does with a result: a tool message whose meta is the receipt's, as agents/runtime.ts keeps it. */
function kept(kit: Kit, name: string, result: ToolResult, callId: string) {
  const receipt = toolResultMessage(result)
  return kit.app.conversations.add(kit.ctx.conversationId, { role: 'tool', content: receipt.content, toolCallId: callId, toolName: name, source: 'tool', meta: receipt.meta })
}

/** A chat where she asked for something, the agent opened a page, and that page shows a key. */
function pageShowingAKey() {
  const kit = visualApp()
  const live = kit.app.conversations.add(kit.ctx.conversationId, { role: 'user', content: 'conecta OpenRouter por mí', source: 'mac' })
  kit.used('browser_open')
  ;(kit.app.bridge as any).call = async () => ({ mime: 'image/png', data: png(100, 60).toString('base64'), url: 'https://provider.example/keys' })
  return { kit, live }
}

const imagesOf = (visual: unknown): string[] => [...JSON.stringify(visual ?? {}).matchAll(/img_[a-z0-9]+/g)].map((m) => m[0])

test('the page a show_image kept leaves media/ and the message when provider_connect saw a key on it, as the model\'s own screenshot does', async () => {
  const { kit, live } = pageShowingAKey()
  const r = await kit.tool('show_image').run({ mode: 'proof', image: 'screen:browser', label: 'Paso 3', caption: 'La llave recién creada' }, kit.ctx)
  assert.ok(r.visual && r.visual.kind === 'board', r.content)
  const message = kept(kit, 'show_image', r, 'c1')
  const [shot] = imagesOf(message.meta?.visual)
  assert.ok(shot, 'the visual shows one picture')
  // What browser_screenshot hands the model in the same turn.
  const control = kit.app.conversations.saveImage(png(100, 60), 'image/png')
  kit.app.conversations.add(kit.ctx.conversationId, { role: 'user', content: '(Imágenes devueltas por browser_screenshot)', images: [control], source: 'tool-image', hidden: true })
  assert.ok(kit.app.conversations.readImage(shot), 'before the sweep it is there for her to see')

  // provider_connect found the key on that page and the turn ended.
  kit.app.conversations.keepNoCaptures(kit.ctx.conversationId, live.id)
  kit.app.conversations.sweepKeyCaptures(kit.ctx.conversationId)

  assert.equal(kit.app.conversations.readImage(control.id), undefined, 'the model\'s screenshot is gone')
  assert.equal(kit.app.conversations.readImage(shot), undefined, 'so is the capture her chat kept: not in media/, nowhere to serve it from')
  const after = kit.app.conversations.message(message.id)!
  assert.equal(after.meta?.visual, undefined, 'the message no longer draws a picture that is not there')
  assert.deepEqual(imagesOf(after.meta), [], 'nothing in the message points at it')
  assert.equal(after.meta?.captures, undefined, 'and the list of captures has been used up')
  assert.match(after.content, /Mostré a tu persona/, 'what the tool said to the model stays')
})

test('only the captures go: a gallery keeps the picture of her file, and a deck keeps every slide that was not the screen', async () => {
  const { kit, live } = pageShowingAKey()
  writeFileSync(join(kit.work, 'recibo.png'), png(60, 40))
  const gallery = await kit.tool('show_image').run({ mode: 'proof', images: [{ image: 'screen:browser', label: 'La llave' }, { path: join(kit.work, 'recibo.png'), label: 'El recibo' }] }, kit.ctx)
  assert.ok(gallery.visual?.kind === 'board', gallery.content)
  const galleryMessage = kept(kit, 'show_image', gallery, 'c1')

  const deck = await kit.tool('show_slides').run(
    { title: 'Cómo lo hice', slides: [{ layout: 'title', title: 'Portada' }, { layout: 'image', image: 'screen:browser', caption: 'La página' }, { layout: 'bullets', title: 'Pasos', bullets: ['Abrí la consola', 'Copié la llave'] }] },
    kit.ctx,
  )
  assert.ok(deck.visual?.kind === 'deck', deck.content)
  const deckMessage = kept(kit, 'show_slides', deck, 'c2')
  const [receipt] = (galleryMessage.meta!.visual as any).charts[0].images.map((i: { image: string; label?: string }) => i).filter((i: { label?: string }) => i.label === 'El recibo')

  kit.app.conversations.keepNoCaptures(kit.ctx.conversationId, live.id)
  kit.app.conversations.sweepKeyCaptures(kit.ctx.conversationId)

  const g: any = kit.app.conversations.message(galleryMessage.id)!.meta?.visual
  assert.deepEqual(g.charts[0].images.map((i: { label: string }) => i.label), ['El recibo'], 'the capture left its gallery; her file did not')
  assert.ok(kit.app.conversations.readImage(receipt.image), 'her file\'s picture is still kept')
  const d: any = kit.app.conversations.message(deckMessage.id)!.meta?.visual
  assert.deepEqual(d.deck.slides.map((s: { layout: string }) => s.layout), ['title', 'bullets'], 'the slide that was only the screen left the deck')
})

test('a capture shown before her request, in an earlier turn, is not swept: it was not in the turn that saw the key', async () => {
  const kit = visualApp()
  kit.used('browser_open')
  ;(kit.app.bridge as any).call = async () => ({ mime: 'image/png', data: png(100, 60).toString('base64'), url: 'https://example.org/p' })
  const earlier = await kit.tool('show_image').run({ image: 'screen:browser' }, kit.ctx)
  const earlierMessage = kept(kit, 'show_image', earlier, 'c0')
  const [shot] = imagesOf(earlierMessage.meta?.visual)
  const live = kit.app.conversations.add(kit.ctx.conversationId, { role: 'user', content: 'conecta OpenRouter por mí', source: 'mac' })

  kit.app.conversations.keepNoCaptures(kit.ctx.conversationId, live.id)
  kit.app.conversations.sweepKeyCaptures(kit.ctx.conversationId)

  assert.ok(kit.app.conversations.readImage(shot!), 'still there')
  assert.ok(kit.app.conversations.message(earlierMessage.id)!.meta?.visual, 'and still drawn')
})

test('the next start also takes them out when the turn was cut before it ended', async () => {
  const { kit, live } = pageShowingAKey()
  const r = await kit.tool('show_image').run({ image: 'screen:browser' }, kit.ctx)
  const message = kept(kit, 'show_image', r, 'c1')
  const [shot] = imagesOf(message.meta?.visual)
  kit.app.conversations.keepNoCaptures(kit.ctx.conversationId, live.id)

  kit.app.conversations.sweepLeftKeyCaptures()

  assert.equal(kit.app.conversations.readImage(shot!), undefined)
  assert.equal(kit.app.conversations.message(message.id)!.meta?.visual, undefined)
})
