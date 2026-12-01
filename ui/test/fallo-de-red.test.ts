import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

/*
 * A request from the chat that does not get through (opening a conversation, «Rehacer», a new one): what she reads is
 * the server's own sentence when it answered (already in her language), else the chat's — never what the browser says
 * of a request that never arrived («Load failed», «The operation was aborted.»), in English, as the only message.
 */

const faro = readFileSync(new URL('../src/views/Faro.tsx', import.meta.url), 'utf8')

test('the chat says the server\'s sentence or its own, never the browser\'s', () => {
  assert.match(faro, /const failedWords = \(e: unknown, fallback: Key\) => \(e instanceof ApiError && e\.message \? e\.message : t\(fallback\)\)/)
  assert.match(faro, /setProblem\(failedWords\(e, 'chat\.noPudeAbrirla'\)\)/)
  assert.match(faro, /\.catch\(\(e\) => composer\.current\?\.say\(failedWords\(e, 'chat\.noPudeReintentar'\)\)\)/)
  assert.match(faro, /composer\.current\?\.say\(failedWords\(e, 'chat\.noPudeAbrirla'\)\)/)
  // No other error's own words are put on screen here.
  assert.doesNotMatch(faro, /e instanceof Error && e\.message \? e\.message/)
  for (const cat of [es, en] as any[]) for (const key of ['noPudeAbrirla', 'noPudeReintentar']) assert.ok(cat.chat[key], `chat.${key}`)
})

test('a conversation she asked for is replaced by the agent\'s current one only when the server says it is gone', () => {
  // Only a 404 is «gone»; a timeout, a network failure or a 500 shows the problem instead of another conversation.
  assert.match(faro, /e instanceof ApiError && e\.status === 404\) return undefined\s+throw e/)
  assert.doesNotMatch(faro, /conversations\/\$\{conversationId\}`\)\s*\.catch\(\(\) => undefined\)/)
  // «Reintentar» asks for the same conversation again.
  assert.match(faro, /asked\.current = conversationId/)
  assert.match(faro, /void open\(agent\.id, asked\.current, focused\)/)
})
