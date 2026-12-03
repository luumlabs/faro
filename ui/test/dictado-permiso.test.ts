import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { takeIsFull } from '../src/components/take.ts'

test('a late or cancelled grant never opens Web Audio; the next deliberate recording produces a mono WAV', async () => {
  const source = readFileSync(new URL('../src/api/voice.ts', import.meta.url), 'utf8')
  const code = transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  let state = 'prompt'
  let clock = 100
  let stopped = 0
  let captures = 0
  let nextStream!: () => void
  const track = Object.assign(new EventTarget(), { stop: () => { stopped++ } })
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  const media = { getUserMedia: () => new Promise<typeof stream>(resolve => { nextStream = () => resolve(stream) }) }
  const navigator = { permissions: { query: async () => ({ state }) }, mediaDevices: media }
  const node = { connect() {}, disconnect() {}, onaudioprocess: undefined as ((e: unknown) => void) | undefined }
  class Context {
    state = 'running'
    sampleRate = 16_000
    destination = {}
    constructor() { captures++ }
    createMediaStreamSource() { return { connect() {} } }
    createScriptProcessor() { return node }
    async close() { this.state = 'closed' }
  }
  const mod = { exports: {} as typeof import('../src/api/voice.ts') }
  runInNewContext(code, {
    module: mod, require: (id: string) => id.includes('platform') ? { platform: 'mobile' } : { takeIsFull },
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
  node.onaudioprocess!({ inputBuffer: { getChannelData: () => samples, sampleRate: 16000 } })
  clock += 1000
  const take = active.stop()!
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
})
