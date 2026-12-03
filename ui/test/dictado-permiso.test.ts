import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { VoiceWav } from '../src/api/voice-pcm.ts'
import { takeIsFull } from '../src/components/take.ts'

test('a late or cancelled grant never opens Web Audio; the next deliberate recording produces a mono WAV', async () => {
  const source = readFileSync(new URL('../src/api/voice.ts', import.meta.url), 'utf8')
  const code = transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  let state = 'prompt'
  let clock = 100
  let stopped = 0
  let captures = 0
  let routeRate = 16_000
  let blockSize = 0
  let suspendContext = false
  let enteredResume!: () => void
  let releaseResume!: () => void
  const resumed = new Promise<void>(resolve => { enteredResume = resolve })
  const released = new Promise<void>(resolve => { releaseResume = resolve })
  let nextStream!: () => void
  const track = Object.assign(new EventTarget(), { stop: () => { stopped++ } })
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  const media = { getUserMedia: () => new Promise<typeof stream>(resolve => { nextStream = () => resolve(stream) }) }
  const navigator = { permissions: { query: async () => ({ state }) }, mediaDevices: media }
  const node = { connect() {}, disconnect() {}, onaudioprocess: undefined as ((e: unknown) => void) | undefined }
  const processAudio = (rate: number, samples: Float32Array) =>
    node.onaudioprocess!({ inputBuffer: { sampleRate: rate, getChannelData: () => samples } })
  class Context {
    state = suspendContext ? 'suspended' : 'running'
    sampleRate = routeRate
    destination = {}
    constructor() { captures++ }
    async resume() { enteredResume(); await released }
    createMediaStreamSource() { return { connect() {} } }
    createScriptProcessor(size: number) { blockSize = size; return node }
    async close() { this.state = 'closed' }
  }
  const mod = { exports: {} as typeof import('../src/api/voice.ts') }
  runInNewContext(code, {
    module: mod, require: (id: string) => id.includes('platform') ? { platform: 'mobile' } : id.includes('voice-pcm') ? { VoiceWav } : { takeIsFull },
    navigator, AudioContext: Context,
    Date: { now: () => clock }, btoa, queueMicrotask,
  })
  const { Recorder } = mod.exports
  const noop = () => {}
  const cancelled = new Recorder()
  const first = cancelled.start(noop, noop)
  cancelled.cancel()
  nextStream()
  await first
  assert.equal(stopped, 1)
  assert.equal(captures, 0)
  const prompted = new Recorder()
  const permission = prompted.start(noop, noop)
  nextStream()
  assert.equal(await permission, 'permission-granted')
  assert.equal(stopped, 2)
  assert.equal(captures, 0)

  state = 'granted'
  const active = new Recorder()
  const opening = active.start(noop, noop)
  nextStream()
  await opening
  const samples = Float32Array.from({ length: 16000 }, (_, i) => 0.15 * Math.sin(i / 12))
  processAudio(16_000, samples)
  clock -= 5_000 // The duration comes from captured samples, even when wall time moves backwards.
  const take = active.stop()!
  assert.equal(take.seconds, 1)
  assert.equal(active.stop(), null)
  const wav = Buffer.from(take.audio, 'base64')
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(40), samples.length * 2)
  assert.equal(stopped, 3)
  let interrupted = false
  const interruptedTake = new Recorder()
  const capture = interruptedTake.start(noop, noop, () => { interrupted = true; interruptedTake.cancel() })
  nextStream()
  await capture
  track.dispatchEvent(new Event('ended'))
  assert.ok(interrupted)
  assert.equal(node.onaudioprocess, null)
  assert.equal(stopped, 4)
  // WebKit can lack a permission query. A later tap can release while the authorized input powers up.
  Reflect.deleteProperty(navigator, 'permissions')
  const shortTap = new Recorder()
  const hardwareOpening = shortTap.start(noop, noop)
  assert.equal(shortTap.awaitingPermission, false)
  nextStream()
  await hardwareOpening
  shortTap.cancel()
  assert.equal(captures, 3)
  // If a fresh query reports a new prompt, the former grant no longer opens capture on its own.
  navigator.permissions = { query: async () => ({ state: 'prompt' }) }
  const revoked = new Recorder()
  const newGrant = revoked.start(noop, noop)
  nextStream()
  assert.equal(await newGrant, 'permission-granted')
  assert.equal(captures, 3)

  navigator.permissions = { query: async () => ({ state: 'granted' }) }
  for (const [rate, expected] of [[8_000,256],[16_000,512],[44_100,2048],[48_000,2048]] as const) {
    routeRate = rate
    const r = new Recorder()
    const open = r.start(noop, noop)
    nextStream()
    await open
    assert.equal(blockSize, expected)
    const block = new Float32Array(blockSize)
    for (let i = 0; i < Math.ceil(rate / blockSize); i++) {
      processAudio(rate, block)
    }
    const take = r.stop()!
    const expectedSamples = Math.floor(Math.ceil(rate / blockSize) * blockSize * 16_000 / rate)
    assert.equal(take.seconds, expectedSamples / 16_000)
    assert.equal(Buffer.from(take.audio, 'base64').readUInt32LE(40), expectedSamples * 2)
  }

  suspendContext = true
  const suspended = new Recorder()
  const openingSuspended = suspended.start(noop, noop)
  nextStream()
  await resumed
  const stopsBeforeCancel = stopped
  suspended.cancel()
  releaseResume()
  await openingSuspended
  assert.equal(node.onaudioprocess, null)
  assert.equal(stopped, stopsBeforeCancel + 1)
  assert.equal(suspended.stop(), null)
})
