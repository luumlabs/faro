import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dictate, KeptTake, type Take } from '../src/components/take.ts'

/*
 * A dictation whose upload failed keeps its audio so she can try again (audit B118), in the chat's composer and in the
 * ⌥Space panel: the audio waits in memory only, and is let go when she retries, discards it, starts another take or is
 * no longer in the chat it was said in. The keeping and the attempt are in components/take.ts (KeptTake, dictate), the
 * same for both screens; what the screens do with them is checked at the end.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const take = (audio = 'UklGRg==', seconds = 42): Take => ({ audio, seconds })

/** A transcription that answers from a script, one answer per call, and remembers what it was sent. */
function engine(...answers: (string | Error)[]) {
  const sent: { audio: string; where: string | undefined }[] = []
  return {
    sent,
    transcribe: async (audio: string, where: string | undefined) => {
      sent.push({ audio, where })
      const next = answers.shift()
      if (next === undefined || next instanceof Error) throw next ?? new Error('no answer')
      return next
    },
  }
}
const here = () => true

test('a failed upload keeps the very audio that was sent, and a retry sends that audio again', async () => {
  const keeper = new KeptTake()
  const e = engine(new Error('offline'), 'hola faro')
  const first = await dictate(keeper, take('AAAA'), 'c1', e.transcribe, here)
  assert.ok('failed' in first && (first.failed as Error).message === 'offline')
  assert.equal(keeper.held, true)
  const again = keeper.takeOut('c1')
  assert.deepEqual(again, take('AAAA'))
  assert.equal(keeper.held, false, 'taken out for the retry: the attempt holds it now')
  const second = await dictate(keeper, again!, 'c1', e.transcribe, here)
  assert.deepEqual(second, { said: 'hola faro' })
  assert.deepEqual(e.sent, [{ audio: 'AAAA', where: 'c1' }, { audio: 'AAAA', where: 'c1' }])
  assert.equal(keeper.held, false, 'said: nothing is kept any more')
})

test('a retry that fails again keeps the audio for another one', async () => {
  const keeper = new KeptTake()
  const e = engine(new Error('uno'), new Error('dos'), 'por fin')
  await dictate(keeper, take('BBBB'), undefined, e.transcribe, here)
  const second = await dictate(keeper, keeper.takeOut(undefined)!, undefined, e.transcribe, here)
  assert.ok('failed' in second)
  assert.equal(keeper.held, true)
  assert.deepEqual(await dictate(keeper, keeper.takeOut(undefined)!, undefined, e.transcribe, here), { said: 'por fin' })
  assert.equal(keeper.held, false)
})

test('a take that went through is never kept', async () => {
  const keeper = new KeptTake()
  assert.deepEqual(await dictate(keeper, take(), 'c1', engine('ya está').transcribe, here), { said: 'ya está' })
  assert.equal(keeper.held, false)
})

test('she left while it was being written: a failure keeps nothing, a success is not handed over', async () => {
  const keeper = new KeptTake()
  assert.deepEqual(await dictate(keeper, take(), 'c1', engine(new Error('x')).transcribe, () => false), { gone: true })
  assert.equal(keeper.held, false)
  assert.deepEqual(await dictate(keeper, take(), 'c1', engine('hola').transcribe, () => false), { gone: true })
  assert.equal(keeper.held, false)
})

test('the kept audio is let go from another chat, on discard and when a later failure replaces it', async () => {
  const keeper = new KeptTake()
  keeper.keep(take('CCCC'), 'c1')
  assert.equal(keeper.takeOut('c2'), null, 'from another chat it is not given')
  assert.equal(keeper.held, false, 'and it is gone')
  keeper.keep(take('DDDD'), 'c1')
  keeper.drop()
  assert.equal(keeper.held, false)
  assert.equal(keeper.takeOut('c1'), null)
  keeper.keep(take('EEEE'), 'c1')
  keeper.keep(take('FFFF'), 'c1')
  assert.equal(keeper.takeOut('c1')?.audio, 'FFFF', 'one at a time: the latest')
})

test('the panel offers a retry only from where the take was said: a take kept in one conversation is not offered once the answer is gone', async () => {
  // The ⌥Space panel's sequence: dictated while a turn of c1 is shown, the upload fails, and 5 minutes later the stale
  // turn is retired (its conversation is none: undefined). The button reads heldIn(cid) on every render.
  const keeper = new KeptTake()
  await dictate(keeper, take('IIII'), 'c1', engine(new Error('offline')).transcribe, here)
  assert.equal(keeper.heldIn('c1'), true, 'offered while the answer it was said in is on screen')
  assert.equal(keeper.heldIn(undefined), false, 'not offered once the panel has no conversation')
  assert.equal(keeper.heldIn('c2'), false, 'nor from another conversation')
  assert.equal(keeper.held, true, 'asking does not let it go')
  // The panel then drops it (the effect on cid), so a later return to c1 does not bring back a line that is gone.
  if (!keeper.heldIn(undefined)) keeper.drop()
  assert.equal(keeper.heldIn('c1'), false)
  // And one said before the panel had a conversation is offered from there.
  await dictate(keeper, take('JJJJ'), undefined, engine(new Error('offline')).transcribe, here)
  assert.equal(keeper.heldIn(undefined), true)
  assert.equal(keeper.heldIn('c1'), false)
})

test('the audio stays in memory: no storage, no file, no network is touched while it is kept and retried', async () => {
  const touched: string[] = []
  const trap = (name: string) => Object.defineProperty(globalThis, name, { configurable: true, get: () => (touched.push(name), undefined) })
  const saved = ['localStorage', 'sessionStorage', 'indexedDB', 'caches'].map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)] as const)
  for (const [n] of saved) trap(n)
  const realFetch = globalThis.fetch
  globalThis.fetch = (() => (touched.push('fetch'), Promise.reject(new Error('no network here')))) as typeof fetch
  try {
    const keeper = new KeptTake()
    await dictate(keeper, take('GGGG'), 'c1', engine(new Error('x')).transcribe, here)
    keeper.takeOut('c1')
    keeper.keep(take('HHHH'), 'c1')
    keeper.drop()
  } finally {
    globalThis.fetch = realFetch
    for (const [n, d] of saved) d ? Object.defineProperty(globalThis, n, d) : delete (globalThis as any)[n]
  }
  assert.deepEqual(touched, [])
  // And the module that keeps it has nothing that could write it anywhere.
  const source = read('components/take.ts')
  const kept = source.slice(source.indexOf('export class KeptTake'))
  assert.doesNotMatch(kept, /localStorage|sessionStorage|indexedDB|writeFile|FileSystem|Preferences|Keychain|fetch\(|caches\./)
})

test('the composer and the panel offer the retry beside the failure line, and let the audio go when it is not on offer', () => {
  const composer = read('chat/Composer.tsx')
  // The failure goes through dictate(): a failed upload is kept; the retry takes it out and writes it down again.
  assert.match(composer, /dictate\(kept\.current, take, where, transcribe, \(\) => conversation\.current === where\)/)
  assert.match(composer, /const again = kept\.current\.takeOut\(conversationId\)\n\s+setNote\(''\)\n\s+if \(again\) void writeDown\(again\)/)
  // Beside the failure line only (the line the retry belongs to), with a retry and a discard, named in both languages.
  assert.match(composer, /note !== '' && note === retryNote && voice === 'idle' &&/)
  assert.match(composer, /aria-label=\{t\('chat\.reintentarDictado'\)\}[^\n]*onClick=\{retryVoice\}/)
  assert.match(composer, /aria-label=\{t\('chat\.descartarDictado'\)\}[^\n]*onClick=\{discardVoice\}/)
  // Let go: another line replaces the failure, a new take starts, she leaves the chat.
  assert.match(composer, /if \(retryNote === null \|\| note === retryNote\) return\n\s+kept\.current\.drop\(\)/)
  assert.match(composer, /\/\/ A new take replaces the one that waited\.\n\s+kept\.current\.drop\(\)/)
  assert.match(composer, /\/\/ Leaving the chat lets go of the audio that waited for a retry\.\n\s+kept\.current\.drop\(\)/)

  const quick = read('views/Quick.tsx')
  assert.match(quick, /dictate\(kept\.current, heard, cid, write, \(\) => mine === take\.current\)/)
  assert.match(quick, /quickTranscribe\(audio, cid, main\?\.id,/)
  assert.match(quick, /const again = kept\.current\.takeOut\(cid\)\n\s+setSaid\(null\)\n\s+if \(again\) void writeDown\(again, \+\+take\.current\)/)
  assert.match(quick, /note\.say === 'voiceFailed' && voice === 'idle' && kept\.current\.heldIn\(cid\) &&/)
  assert.match(quick, /onClick=\{retryVoice\}>\n\s+\{t\('chat\.reintentarDictado'\)\}/)
  assert.match(quick, /onClick=\{discardVoice\}>\n\s+\{t\('chat\.descartarDictado'\)\}/)
  // The panel lets it go with the line: hiding it, a new sentence, opening Faro and a new take all clear `said`.
  assert.match(quick, /if \(said\?\.say !== 'voiceFailed'\) kept\.current\.drop\(\)/)
  assert.match(quick, /if \(!kept\.current\.heldIn\(cid\)\) kept\.current\.drop\(\)\n\s+\}, \[cid\]\)/)

  for (const lang of ['es', 'en']) assert.match(read(`i18n/${lang}/chat.ts`), /\n  reintentarDictado: '[^']+',\n  descartarDictado: '[^']+',\n/, lang)
  // The mark is drawn (ui/Icon.tsx), not a word.
  assert.match(read('ui/Icon.tsx'), /\n  retry: '/)
})
