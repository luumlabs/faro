import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fewWords } from '../src/agents/few-words.ts'
import { cpuNow } from './support/wait.ts'

/*
 * «A message of one to three words» in any language: what goes on with an open task when she types it
 * (agents/runtime.ts goesOnWith; progreso-de-tarea.test.ts). Words are counted as the platform breaks them in each
 * language: where a language writes no spaces (Japanese, Thai) that breaker also splits endings and particles into
 * words of their own, so only what is short in its own count is a few there.
 */

test('one to three words, in any language, are a few; four are not', () => {
  for (const text of ['sigue', 'continúa', 'go on', 'dale', 'ok', 'ok, sigue', 'continúa por favor', 'Weiter', 'weiter machen bitte', '继续', '请继续', 'продолжай', 'продолжай, пожалуйста', '続けて', 'อีกอย่างหนึ่ง', "don't stop", 'sí', 'vale vale vale', '  sigue  ', 'sigue\n']) {
    assert.equal(fewWords(text, 3), true, text)
  }
  for (const text of ['ahora revisa también el correo', 'vale vale vale vale', 'continúa con lo que sigue', "now also check yesterday's email", '现在也检查一下昨天的邮件并回复他们', '今日の予定も確認してください', 'Bitte mach mit der Rechnung von gestern weiter', 'sigue\nsigue\nsigue\nsigue']) {
    assert.equal(fewWords(text, 3), false, text)
  }
})

test('the same in languages that break words by their spaces and by their scripts: Korean, Arabic, Hindi, Italian, Portuguese, French', () => {
  for (const text of ['계속해 주세요', 'تابع من فضلك', 'जारी रखिए कृपया', 'continua pure', 'pode continuar', 'oui continue', '请继续吧']) assert.equal(fewWords(text, 3), true, text)
  for (const text of ['어제 온 이메일도 확인해 주세요', 'تحقق أيضا من البريد الإلكتروني أمس', 'कल के ईमेल भी जांचिए और जवाब दीजिए', 'проверь также вчерашнюю почту', 'revisa también el correo de ayer']) assert.equal(fewWords(text, 3), false, text)
})

test('a sign on its own is a word; nothing at all is none', () => {
  for (const text of ['👍', '?', '…', '🙏🙏']) assert.equal(fewWords(text, 3), true, text)
  for (const text of ['', ' ', '\n\t ']) assert.equal(fewWords(text, 3), false, JSON.stringify(text))
})

test('a long paste is not a few words, and is not read through to find out', () => {
  for (const text of ['palabra '.repeat(1_000_000), '继续'.repeat(2_000_000), '.'.repeat(5_000_000), 'a'.repeat(5_000_000)]) {
    const before = cpuNow()
    assert.equal(fewWords(text, 3), false)
    assert.ok(cpuNow() - before < 20, `took ${Math.round(cpuNow() - before)} ms of processor time`)
  }
})
