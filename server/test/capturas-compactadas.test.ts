import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/*
 * The screenshots a tool gave the model are read only while they are in its window: once a summary covers them they
 * leave media/, and her own pictures and the ones shown to her stay.
 */

process.env.FARO_SECRETS = 'file'
const { App } = await import('../src/app.ts')

test('compaction removes the screenshots it covers from media/; her photos, the shown ones and newer captures stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'faro-capturas-'))
  const app = new App({ dataDir: dir })
  try {
    const faro = app.agents.create({ template: 'main', role: 'main', provider: 'deepseek', model: 'deepseek-flash', reasoning: 'off' } as any)
    const chat = app.conversations.create(faro.id)
    const png = (n: number) => app.conversations.saveImage(Buffer.alloc(1000 + n, 7), 'image/png')
    const shot = (label: string) => app.conversations.add(chat.id, { role: 'user', content: `captura ${label}`, source: 'tool-image', hidden: true, images: [png(label.length)] } as any)
    const mine = png(1)
    app.conversations.add(chat.id, { role: 'user', content: 'mira mi foto', source: 'mac', images: [mine] } as any)
    const shown = png(2)
    app.conversations.add(chat.id, { role: 'tool', content: 'ok', toolCallId: 'c', toolName: 'chart_create', source: 'tool', images: [shown] } as any)
    const old1 = shot('a')
    const old2 = shot('bb')
    const covered = Math.max(old1.seq, old2.seq)
    const newer = shot('ccc')
    const files = () => readdirSync(join(dir, 'media')).filter((f) => /^img_[a-z0-9]+$/.test(f)).length
    assert.equal(files(), 5)
    // Only what the summary covers goes.
    app.conversations.update(chat.id, { summary: 'resumen', summaryUntil: covered })
    assert.equal(files(), 3)
    for (const gone of [...old1.images!, ...old2.images!]) assert.ok(!existsSync(join(dir, 'media', gone.id)), gone.id)
    for (const stays of [mine, shown, ...newer.images!]) assert.ok(existsSync(join(dir, 'media', stays.id)), stays.id)
    assert.equal(app.conversations.message(old1.id)!.images?.length ?? 0, 0)
    assert.equal(app.conversations.message(newer.id)!.images?.length, 1)
    // A later summary takes the rest of them; a summary that covers nothing new changes nothing.
    app.conversations.update(chat.id, { summary: 'otra' })
    assert.equal(files(), 3)
    app.conversations.update(chat.id, { summary: 'otra más', summaryUntil: newer.seq })
    assert.equal(files(), 2)
    assert.ok(existsSync(join(dir, 'media', mine.id)) && existsSync(join(dir, 'media', shown.id)))
    // Reading the conversation afterwards still works.
    assert.doesNotThrow(() => app.conversations.history(app.conversations.get(chat.id), true))
  } finally {
    app.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
