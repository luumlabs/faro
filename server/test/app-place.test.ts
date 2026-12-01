import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { MacEngine, macAccessStatus } from '../src/tools/computer.ts'
import { placeIdentity } from '../../shared/app-place.ts'
import { Media } from '../src/services/media.ts'
import { extractText } from '../src/services/attachment-text.ts'
import { checkFiles } from '../src/services/attachments.ts'
import { sandboxed } from '../src/tools/seatbelt.ts'
import { Db } from '../src/db.ts'
import { Plugins } from '../src/services/plugins.ts'
import { LocalStt } from '../src/services/local-stt.ts'
import { say } from '../src/i18n/index.ts'

// Audit 2, A076: the server launches macctl itself, so the check that Faro.app is still the folders it was opened from
// (desktop/src/integrity.ts, recordPlace) also runs here, right before each launch.

/** A «Faro.app» whose Resources/bin holds a stand-in macctl: it leaves a mark in $MARK each time it is started. */
function fakeApp() {
  const folder = mkdtempSync(join(tmpdir(), 'faro-place-'))
  const bundle = join(folder, 'Faro.app')
  const resources = join(bundle, 'Contents', 'Resources')
  mkdirSync(join(resources, 'bin'), { recursive: true })
  const serve = `import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
appendFileSync(process.env.MARK, 'serve\\n')
process.stdout.write(JSON.stringify({ event: 'ready' }) + '\\n')
createInterface({ input: process.stdin }).on('line', (l) => process.stdout.write(JSON.stringify({ id: JSON.parse(l).id, ok: true, result: 'pong' }) + '\\n'))
`
  writeFileSync(join(resources, 'bin', 'macctl.mjs'), serve)
  writeFileSync(join(resources, 'bin', 'macctl'), '#!/bin/sh\necho permissions >> "$MARK"\necho \'{"accessibility":true,"screenRecording":true}\'\n', { mode: 0o755 })
  return { folder, bundle, resources, mark: join(folder, 'mark.txt') }
}

function swap(app: ReturnType<typeof fakeApp>) {
  const aside = join(app.folder, 'Faro-copy.app')
  cpSync(app.bundle, aside, { recursive: true, verbatimSymlinks: true })
  renameSync(app.bundle, join(app.folder, '.old.app'))
  renameSync(aside, app.bundle)
}

async function withRecord<T>(app: ReturnType<typeof fakeApp>, record: boolean, run: (told: unknown[]) => Promise<T>): Promise<T> {
  const told: unknown[] = []
  const send = process.send
  const prev = process.env.FARO_APP_PLACE
  process.send = ((m: unknown) => (told.push(m), true)) as typeof process.send
  if (record) process.env.FARO_APP_PLACE = JSON.stringify({ resources: app.resources, identity: placeIdentity(app.resources) })
  else delete process.env.FARO_APP_PLACE
  process.env.MARK = app.mark
  try {
    return await run(told)
  } finally {
    process.send = send
    if (prev === undefined) delete process.env.FARO_APP_PLACE
    else process.env.FARO_APP_PLACE = prev
    delete process.env.MARK
  }
}

const engineIn = (app: ReturnType<typeof fakeApp>) => new MacEngine(() => process.execPath, () => ({ MARK: app.mark }), [join(app.resources, 'bin', 'macctl.mjs')])

test('macctl starts while Faro.app is the folders it opened from, and not once another copy was renamed into its place', async () => {
  const app = fakeApp()
  try {
    await withRecord(app, true, async (told) => {
      const before = engineIn(app)
      assert.equal(await before.call('ping'), 'pong')
      before.stop()
      assert.deepEqual(told, [])
      assert.equal(existsSync(app.mark), true)
      rmSync(app.mark)

      swap(app)
      const after = engineIn(app)
      await assert.rejects(after.call('ping'), /No inicio el control de la Mac/)
      assert.equal(existsSync(app.mark), false, 'the swapped copy was never started')
      assert.deepEqual(told, [{ type: 'place:changed' }], 'the desktop is told, to refuse as for its own check')
      assert.equal(after.running, false)
    })
  } finally {
    rmSync(app.folder, { recursive: true, force: true })
  }
})

test('the access reading starts a fresh macctl only while the folders are the recorded ones', async () => {
  const app = fakeApp()
  try {
    await withRecord(app, true, async (told) => {
      const bin = join(app.resources, 'bin', 'macctl')
      assert.equal((await macAccessStatus(bin)).available, true)
      assert.equal(existsSync(app.mark), true)
      rmSync(app.mark)
      swap(app)
      assert.deepEqual(await macAccessStatus(bin), { available: false, accessibility: false, screenRecording: false, responsible: null })
      assert.equal(existsSync(app.mark), false, 'the swapped copy was never started')
      assert.deepEqual(told, [{ type: 'place:changed' }])
    })
  } finally {
    rmSync(app.folder, { recursive: true, force: true })
  }
})

test('without the desktop\'s record (development) nothing is checked, and a record that is not one is not trusted', async () => {
  const app = fakeApp()
  try {
    await withRecord(app, false, async (told) => {
      swap(app)
      const engine = engineIn(app)
      assert.equal(await engine.call('ping'), 'pong')
      engine.stop()
      assert.deepEqual(told, [])
    })
    await withRecord(app, true, async (told) => {
      for (const bad of ['{', '{"resources":3,"identity":[]}', JSON.stringify({ resources: app.resources, identity: [1, 2, 3] }), JSON.stringify({ resources: app.resources, identity: [] })]) {
        process.env.FARO_APP_PLACE = bad
        await assert.rejects(engineIn(app).call('ping'), /No inicio el control de la Mac/, bad)
      }
      assert.equal(told.length, 4)
    })
  } finally {
    rmSync(app.folder, { recursive: true, force: true })
  }
})

// Audit 3, X3: the server's other launches from inside Faro.app (the voice helper, the PDF reader, the bundled Node)
// ask the same record right before they start.

/** Stand-ins for faro-voice and faro-pdftext inside the fake Resources/bin, each leaving a mark when it is started. */
function helpersIn(app: ReturnType<typeof fakeApp>) {
  const voice = join(app.resources, 'bin', 'faro-voice')
  writeFileSync(voice, '#!/bin/sh\necho "voice $1" >> "$MARK"\nif [ "$1" = status ]; then echo \'{"onDevice":true}\'; else echo \'{"text":"hola","onDevice":true}\'; fi\n', { mode: 0o755 })
  const pdftext = join(app.resources, 'bin', 'faro-pdftext')
  writeFileSync(pdftext, `#!/bin/sh\necho pdftext >> '${app.mark}'\necho \'{"text":"Factura 2026"}\'\n`, { mode: 0o755 })
  return { voice, pdftext }
}

async function withHelpers<T>(app: ReturnType<typeof fakeApp>, run: (h: ReturnType<typeof helpersIn>) => Promise<T>): Promise<T> {
  const h = helpersIn(app)
  const keep = { voice: process.env.FARO_FARO_VOICE, pdf: process.env.FARO_FARO_PDFTEXT, box: process.env.FARO_DEV_NO_SANDBOX }
  process.env.FARO_FARO_VOICE = h.voice
  process.env.FARO_FARO_PDFTEXT = h.pdftext
  // The stand-ins are plain scripts: they run without the Seatbelt box (which is not what is under test here and would not
  // let a script run), the way the box is absent off macOS.
  process.env.FARO_DEV_NO_SANDBOX = '1'
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  try {
    return await run(h)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    for (const [k, v] of [['FARO_FARO_VOICE', keep.voice], ['FARO_FARO_PDFTEXT', keep.pdf], ['FARO_DEV_NO_SANDBOX', keep.box]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const mediaOnMac = () => new Media({ setting: () => ({ stt: { engine: 'mac', language: 'es' }, tts: { engine: 'mac' }, autoSpeak: false }) } as any, { list: () => [], config: async () => ({}) } as any)

test('the voice helper starts while Faro.app is the folders it opened from, and not once another copy took its place', async () => {
  const app = fakeApp()
  try {
    await withRecord(app, true, async (told) => {
      await withHelpers(app, async () => {
        assert.equal(await mediaOnMac().transcribe(Buffer.from('audio'), 'audio/wav', 'es'), 'hola')
        assert.deepEqual(told, [])
        assert.equal(existsSync(app.mark), true)
        rmSync(app.mark)

        swap(app)
        await assert.rejects(mediaOnMac().transcribe(Buffer.from('audio'), 'audio/wav', 'es'), (e: any) => e.status === 503 && /ya no es con la que se abrió|no longer the one/.test(e.message))
        assert.equal(existsSync(app.mark), false, 'the swapped copy of the helper was never started')
        assert.deepEqual(told, [{ type: 'place:changed' }], 'the desktop is told, to refuse as for its own check')
      })
    })
  } finally {
    rmSync(app.folder, { recursive: true, force: true })
  }
})

test('the PDF reader starts while Faro.app is the folders it opened from, and a swapped copy of it is not run', async () => {
  const app = fakeApp()
  const pdf = () => checkFiles([{ name: 'factura.pdf', data: Buffer.from('%PDF-1.4\n1 0 obj\n').toString('base64') }])[0]!
  try {
    await withRecord(app, true, async (told) => {
      await withHelpers(app, async () => {
        assert.deepEqual(await extractText(pdf()), { read: 'ok', text: 'Factura 2026' })
        assert.deepEqual(told, [])
        rmSync(app.mark)

        swap(app)
        assert.deepEqual(await extractText(pdf()), { read: 'failed', text: '' })
        assert.equal(existsSync(app.mark), false, 'the swapped copy of the reader was never started')
        assert.deepEqual(told, [{ type: 'place:changed' }])
      })
    })
  } finally {
    rmSync(app.folder, { recursive: true, force: true })
  }
})

test('the bundled Node (dictation worker, plugins, connectors) is asked about, and programs outside Faro.app never are', async () => {
  const app = fakeApp()
  try {
    await withRecord(app, true, async (told) => {
      const node = join(app.resources, 'node', 'bin', 'node')
      const policy = { workDir: app.folder, dataDir: app.folder, network: 'none' as const }
      assert.doesNotThrow(() => sandboxed([node, '--version'], policy))
      swap(app)
      assert.throws(() => sandboxed([node, '--version'], policy), (e: any) => e.status === 503)
      assert.deepEqual(told, [{ type: 'place:changed' }])
      // A program that is not inside Faro.app is not this check's business, swapped or not.
      assert.doesNotThrow(() => sandboxed(['/bin/echo', 'hi'], policy))
      assert.equal(told.length, 1)
    })
    // And with no record at all (development) the bundle is not looked at.
    await withRecord(app, false, async (told) => {
      assert.doesNotThrow(() => sandboxed([join(app.resources, 'node', 'bin', 'node')], { workDir: app.folder, dataDir: app.folder, network: 'none' }))
      assert.deepEqual(told, [])
    })
  } finally {
    rmSync(app.folder, { recursive: true, force: true })
  }
})

/**
 * The bundled Node as a stand-in script inside the fake Resources/node/bin (process.execPath points at it), leaving a
 * mark each time it is started: it checks a plugin's syntax and transcribes a take, and answers like the real one would.
 */
async function withFakeNode<T>(app: ReturnType<typeof fakeApp>, run: () => Promise<T>): Promise<T> {
  const node = join(app.resources, 'node', 'bin', 'node')
  mkdirSync(dirname(node), { recursive: true })
  writeFileSync(node, `#!/bin/sh\necho "node $1" >> '${app.mark}'\necho '{"text":"hola","lang":"es"}'\n`, { mode: 0o755 })
  const real = Object.getOwnPropertyDescriptor(process, 'execPath')!
  Object.defineProperty(process, 'execPath', { ...real, value: node })
  try {
    // (As in withHelpers: the stand-in is a plain script, which does not run inside the Seatbelt box.)
    return await withHelpers(app, run)
  } finally {
    Object.defineProperty(process, 'execPath', real)
  }
}

test('installing a plugin checks its code with the bundled Node only while Faro.app is the folders it opened from', async () => {
  const app = fakeApp()
  const dir = mkdtempSync(join(tmpdir(), 'faro-place-plugins-'))
  const db = new Db(dir)
  const plugin = (name: string) => new Plugins(db, dir).write({ name, description: 'x', createdBy: 'agent', tools: [{ name: 'hola', description: 'x', risk: 0, code: 'return 1' }] })
  try {
    await withRecord(app, true, async (told) => {
      await withFakeNode(app, async () => {
        assert.equal((await plugin('Uno')).tools.length, 1)
        assert.equal(existsSync(app.mark), true, 'the syntax check ran with the bundled Node')
        assert.deepEqual(told, [])
        rmSync(app.mark)

        swap(app)
        await assert.rejects(plugin('Dos'), (e: any) => e.status === 503 && e.message === say('computer.appCambiada'))
        assert.equal(existsSync(app.mark), false, 'the swapped copy of Node was never started')
        assert.deepEqual(told, [{ type: 'place:changed' }], 'the desktop is told, to refuse as for its own check')
      })
    })
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(app.folder, { recursive: true, force: true })
  }
})

test('local dictation tells a swapped Faro.app as that (503, once), not as a worker that failed (502)', async () => {
  const app = fakeApp()
  const dataDir = mkdtempSync(join(tmpdir(), 'faro-place-stt-'))
  // A ready model: its files in place, with their exact size and hash.
  const model = join(dataDir, 'models', 'sensevoice')
  mkdirSync(model, { recursive: true })
  const content = Buffer.from('model bytes')
  writeFileSync(join(model, 'model.int8.onnx'), content)
  const files = [{ name: 'model.int8.onnx', url: 'https://models.test/model.int8.onnx', bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }]
  const stt = new LocalStt(dataDir, { files, supported: true, worker: join(app.folder, 'worker.cjs') })
  const warn = console.warn
  const warned: unknown[][] = []
  console.warn = (...args: unknown[]) => void warned.push(args)
  try {
    await withRecord(app, true, async (told) => {
      await withFakeNode(app, async () => {
        assert.deepEqual(await stt.transcribe(Buffer.from('RIFF take')), { text: 'hola', lang: 'es' })
        assert.deepEqual(told, [])
        rmSync(app.mark)

        swap(app)
        await assert.rejects(stt.transcribe(Buffer.from('RIFF take')), (e: any) => e.status === 503 && e.message === say('computer.appCambiada'))
        assert.equal(existsSync(app.mark), false, 'the swapped copy of Node was never started')
        assert.deepEqual(told, [{ type: 'place:changed' }])
        assert.equal(warned.some((w) => w.map(String).join(' ').includes('worker failed')), false, 'and no «worker failed» line is written for it')
      })
    })
  } finally {
    console.warn = warn
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(app.folder, { recursive: true, force: true })
  }
})
