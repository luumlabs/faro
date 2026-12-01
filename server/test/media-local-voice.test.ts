import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Media } from '../src/services/media.ts'

function fixture(t: any, status: unknown, output: unknown, engine = 'mac') {
  const dir = mkdtempSync(join(tmpdir(), 'faro-voice-contract-'))
  const helper = join(dir, 'voice.cjs'), calls = join(dir, 'calls.jsonl')
  writeFileSync(helper, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args)+'\\n');
const result = args[0] === 'status' ? ${JSON.stringify(status)} : ${JSON.stringify(output)};
process.stdout.write(typeof result === 'string' ? result : JSON.stringify(result));
`, { mode: 0o700 })
  const old = process.env.FARO_FARO_VOICE
  process.env.FARO_FARO_VOICE = helper
  t.after(() => { if (old === undefined) delete process.env.FARO_FARO_VOICE; else process.env.FARO_FARO_VOICE = old; rmSync(dir, { recursive: true, force: true }) })
  const settings = { stt: { engine, language: 'es' }, tts: { engine: 'mac' }, autoSpeak: false }
  let configured = 0
  const media = new Media({ setting: () => settings } as any, {
    list: () => [{ id: 'openai', configured: true, enabled: true }],
    config: async () => { configured++; return { baseUrl: 'https://speech.example', apiKey: 'synthetic-only' } },
  } as any)
  return { media, configured: () => configured, calls: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [] }
}

test('Mac recognition checks local support before giving any audio to the helper', async t => {
  for (const status of [{ onDevice: false }, {}, { onDevice: 'true' }, 'not json']) await t.test(JSON.stringify(status), async t => {
    const f = fixture(t, status, { text: 'must not be accepted', onDevice: false })
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
    await assert.rejects(f.media.transcribe(Buffer.from('synthetic audio'), 'audio/wav', 'es', { onDevice: true }), (e: any) => e.status === 412)
    assert.deepEqual(f.calls(), [['status', '--locale', 'es-ES']])
    assert.equal(f.configured(), 0)
  })
})

test('Local-only chats never fall back to configured cloud speech when Mac support is missing', async t => {
  const f = fixture(t, { onDevice: false }, { text: 'unexpected', onDevice: false }, 'openai')
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Unexpected network request') })
  await assert.rejects(f.media.transcribe(Buffer.from('synthetic'), 'audio/wav', 'es', { onDevice: true }))
  assert.equal(calls, 0); assert.equal(f.configured(), 0)
  assert.deepEqual(f.calls().map(a => a[0]), ['status'])
})

test('Mac recognition requires an affirmative local result and removes its temporary audio after rejection', async t => {
  for (const output of [{ text: 'unverified' }, { text: 'unverified', onDevice: false }, { text: 'unverified', onDevice: 'true' }]) await t.test(JSON.stringify(output), async t => {
    const f = fixture(t, { onDevice: true }, output)
    await assert.rejects(f.media.transcribe(Buffer.from('synthetic'), 'audio/wav', 'es'))
    const calls = f.calls()
    assert.deepEqual(calls.map(a => a[0]), ['status', 'transcribe'])
    assert.equal(existsSync(calls[1][calls[1].indexOf('--file') + 1]), false)
  })
})

test('Verified local transcription succeeds with the same language and cleans up audio', async t => {
  const f = fixture(t, { onDevice: true }, { text: '  Hola de prueba  ', onDevice: true })
  assert.equal(await f.media.transcribe(Buffer.from('synthetic'), 'audio/wav', 'es', { onDevice: true }), 'Hola de prueba')
  const calls = f.calls()
  assert.deepEqual(calls.map(a => a[0]), ['status', 'transcribe'])
  assert.deepEqual(calls.map(a => a[a.indexOf('--locale') + 1]), ['es-ES', 'es-ES'])
  assert.equal(existsSync(calls[1][calls[1].indexOf('--file') + 1]), false)
})

test('A configured cloud provider remains usable for an ordinary non-local-only chat', async t => {
  const f = fixture(t, { onDevice: false }, {}, 'openai')
  let called = false
  t.mock.method(globalThis, 'fetch', async (url: any) => { assert.equal(String(url), 'https://speech.example/audio/transcriptions'); called = true; return Response.json({ text: 'Synthetic cloud response' }) })
  assert.equal(await f.media.transcribe(Buffer.from('synthetic'), 'audio/wav', 'en'), 'Synthetic cloud response')
  assert.equal(called, true); assert.equal(f.configured(), 1); assert.deepEqual(f.calls(), [])
})
