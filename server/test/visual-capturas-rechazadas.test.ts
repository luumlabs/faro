import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { png } from './support/pictures.ts'
import { cleanupVisualApps, visualApp } from './support/visual-app.ts'
import { macMedia } from '../src/tools/visual-media.ts'

/*
 * What a visual keeps in media/ for her (the page the agent has in front of it, a picture from the web, a file of hers)
 * is pointed at by the message that shows it. A call that is then refused, or that breaks half-way, writes no such
 * message: what it had kept goes at once, rather than stay in media/ with nothing pointing at it (a capture of a page
 * is the page's pixels: whatever was on it). Invented pages only.
 */

after(cleanupVisualApps)
macMedia.convert = async () => {
  throw new Error('sips is not used in tests')
}

/** A chat whose agent opened a page, and whose page the Mac pictures when asked for the screen. */
function pageOnScreen() {
  const kit = visualApp()
  kit.used('browser_open')
  ;(kit.app.bridge as any).call = async () => ({ mime: 'image/png', data: png(120, 80).toString('base64'), url: 'https://cuentas.example/ajustes' })
  const media = join(kit.dir, 'datos', 'media')
  const inMedia = () => readdirSync(media).filter((n) => /^(img|fil)_/.test(n)).sort()
  return { kit, inMedia }
}

test('a deck refused after its page was pictured leaves nothing of the picture in media/', async () => {
  const { kit, inMedia } = pageOnScreen()
  const before = inMedia()
  const r = await kit.tool('show_slides').run(
    {
      title: 'Cómo quedó',
      slides: [
        { layout: 'image', title: 'La página', image: 'screen:browser' },
        // A question of hers that does not exist: the deck is refused once its media is in.
        { layout: 'choice', title: '¿Lo dejo así?', ask: 'ask_noexiste', options: [{ label: 'Sí' }, { label: 'No' }] },
      ],
    },
    kit.ctx,
  )
  assert.match(r.content, /^No se mostró nada: corrige esto/)
  assert.equal(r.visual, undefined)
  assert.deepEqual(inMedia(), before, 'the capture is gone with the deck')
})

test('a board that breaks half-way lets go of the page it had pictured; a board that is shown keeps it', async () => {
  const { kit, inMedia } = pageOnScreen()
  const before = inMedia()
  writeFileSync(join(kit.work, 'notas.txt'), 'Las notas de Marta.')
  // Her file is copied a moment after the page is pictured, and the copy breaks (the disk, say): the call fails.
  ;(kit.app.conversations as any).keepShared = async () => {
    await new Promise((go) => setTimeout(go, 30))
    throw new Error('no queda sitio en el disco')
  }
  await assert.rejects(kit.tool('show_chart').run({ charts: [{ type: 'gallery', images: [{ image: 'screen:browser' }] }, { type: 'files', items: [{ path: join(kit.work, 'notas.txt') }] }] }, kit.ctx), /no queda sitio/)
  assert.deepEqual(inMedia(), before, 'nothing of the call is left')
  // Shown, the same picture is kept: the message that shows it points at it.
  const shown = await kit.tool('show_chart').run({ charts: [{ type: 'gallery', images: [{ image: 'screen:browser' }] }] }, kit.ctx)
  assert.ok(shown.visual, shown.content)
  assert.equal(inMedia().length, before.length + 2, 'its picture and the kind of picture it is')
})
