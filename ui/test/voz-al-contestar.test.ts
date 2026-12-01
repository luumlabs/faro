import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Asked for: a voice note should not always get a spoken answer; reading answers aloud is a setting, off by
 * default.
 *   - the answer is read back only when the setting is exactly on (a setting not loaded yet is not «on»);
 *   - the switch is in Ajustes › Cómo trabajo, and says what it does in both languages.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('a voice note is answered out loud only when she switched that on', () => {
  const chat = read('views/Faro.tsx')
  assert.match(chat, /spokenTo\.delete\(id\) && getState\(\)\.settings\?\.voiceAutoSpeak === true\)/)
  assert.doesNotMatch(chat, /voiceAutoSpeak !== false/, 'unset or unknown is off, not on')
})

test('Ajustes › Cómo trabajo has the switch, off unless the setting says so', () => {
  const ajustes = read('views/Ajustes.tsx')
  assert.match(ajustes, /<Switch label=\{t\('ajustes\.contestarHablando'\)\} on=\{settings\.voiceAutoSpeak === true\}[^\n]*saveSetting\(\{ voiceAutoSpeak: on \}\)/)
  for (const lang of ['es', 'en']) {
    const words = read(`i18n/${lang}/ajustes.ts`)
    assert.match(words, /\n  contestarHablando: '[^']+',\n  contestarHablandoQue: '[^']+',/, lang)
  }
})

test('a push-to-talk take has a longest length, below what the server can take, and the recorder ends it there', async () => {
  const { MAX_TAKE_SECONDS, takeIsFull } = await import('../src/components/take.ts')
  assert.equal(takeIsFull(MAX_TAKE_SECONDS * 48_000 - 1, 48_000), false)
  assert.equal(takeIsFull(MAX_TAKE_SECONDS * 48_000, 48_000), true)
  assert.equal(takeIsFull(10 * 48_000, 48_000), false)
  // 16 kHz mono 16-bit WAV, in base64, stays under the server's 30 MB body (http.ts MAX_BODY).
  assert.ok(((MAX_TAKE_SECONDS * 16_000 * 2 + 44) * 4) / 3 < 30 * 1024 * 1024)
  assert.match(read('api/voice.ts'), /takeIsFull\(this\.samples, e\.inputBuffer\.sampleRate\)/)
  assert.match(read('chat/Composer.tsx'), /recorder\.current === r && void finishVoice\(\)/)
})
