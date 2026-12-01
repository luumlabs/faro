import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dictationAbout, dictationLabel, dictationLine as lineOf, dictationPatch, dictationProgress, type DictationModel, type LocalDictation } from '../src/ajustes/dictado.ts'

/*
 * «Dictado en esta Mac» in Ajustes › Cómo trabajo (in Spanish), before it is drawn and as it is written:
 *   - the one thing there is to do in each state: install it, cancel while it comes down, switch it on or off and
 *     remove it; nothing where the Mac cannot run it, and nothing claimed before it is known;
 *   - two models: Parakeet (Spanish and English) is the one offered; SenseVoice keeps its line only where it is
 *     installed or coming down, and says plainly that it does not understand Spanish, in both languages;
 *   - it sits under «Contestar en voz alta», is read with the first page of Ajustes, and its sentence goes under the
 *     line at full width, so no line moves when its state arrives or changes.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const status = (s: Partial<LocalDictation> = {}): LocalDictation => ({ supported: true, installed: false, ...s })
/**
 * The model offered (a very good one, in Spanish and English, that tells the language by itself and is very fast).
 * The server's answer says which model it is about; here it is the one asked for.
 */
const dictationLine = (st: LocalDictation | null | undefined, settings: Record<string, unknown> | null | undefined, model: DictationModel = 'parakeet') => lineOf(st && { model, ...st }, settings, model)

test('each state has its one thing to do', () => {
  // Not installed: «Instalar».
  assert.deepEqual(dictationLine(status(), { dictationEngine: 'auto' }), { state: 'absent' })
  // Coming down: how much, live, and «Cancelar».
  const half = dictationLine(status({ installing: { received: 120_678_628, total: 241_357_257 } }), {})
  assert.equal(half?.state, 'installing')
  assert.match((half as { progress: string }).progress, /^49\s%$/)
  // Installed: the switch says whether dictation goes through it, and it can be removed.
  assert.deepEqual(dictationLine(status({ installed: true }), { dictationEngine: 'parakeet' }), { state: 'installed', on: true })
  assert.deepEqual(dictationLine(status({ installed: true }), { dictationEngine: 'auto' }), { state: 'installed', on: false })
  // Another engine she fixed by talking is not this one: the switch is off.
  assert.deepEqual(dictationLine(status({ installed: true }), { dictationEngine: 'groq' }), { state: 'installed', on: false })
  // Settings not here yet: not «on».
  assert.deepEqual(dictationLine(status({ installed: true }), undefined), { state: 'installed', on: false })
  // An install that failed is «not installed» again (its sentence is shown under the line).
  assert.deepEqual(dictationLine(status({ error: 'No pude descargar el modelo de dictado.' }), {}), { state: 'absent' })
  // A setting left on it after the model went is not «installed».
  assert.deepEqual(dictationLine(status(), { dictationEngine: 'parakeet' }), { state: 'absent' })
})

test('nothing where the Mac cannot run it; while it is not known, the line keeps its place with nothing to press', () => {
  assert.equal(dictationLine(status({ supported: false }), {}), null)
  assert.equal(dictationLine(status({ supported: false, installed: true }), { dictationEngine: 'parakeet' }), null)
  // A server that does not know of it (it could not be read).
  assert.equal(dictationLine(null, {}), null)
  assert.deepEqual(dictationLine(undefined, { dictationEngine: 'parakeet' }), { state: 'reading' })
})

test('the percentage: in her language, never the hundred before it is whole, never a number that means nothing', () => {
  assert.match(dictationProgress({ received: 0, total: 241_357_257 }), /^0\s%$/)
  assert.match(dictationProgress({ received: 2_123_416, total: 241_357_257 }), /^0\s%$/)
  assert.match(dictationProgress({ received: 89_302_186, total: 241_357_257 }), /^37\s%$/)
  assert.match(dictationProgress({ received: 89_302_185, total: 241_357_257 }), /^36\s%$/)
  assert.match(dictationProgress({ received: 241_357_256, total: 241_357_257 }), /^99\s%$/)
  assert.match(dictationProgress({ received: 241_357_257, total: 241_357_257 }), /^100\s%$/)
  assert.match(dictationProgress({ received: 300, total: 100 }), /^100\s%$/)
  assert.match(dictationProgress({ received: 5, total: 0 }), /^0\s%$/)
  assert.match(dictationProgress({ received: -5, total: 100 }), /^0\s%$/)
})

test('on the Mac it is «esta Mac»; on the iPhone or iPad, «tu Mac»; the switch saves the engine or «auto»', () => {
  assert.equal(dictationLabel(true, 'parakeet'), 'Dictado en esta Mac')
  assert.equal(dictationLabel(false, 'parakeet'), 'Dictado en tu Mac')
  assert.deepEqual(dictationPatch(true, 'parakeet'), { dictationEngine: 'parakeet' })
  assert.deepEqual(dictationPatch(false, 'parakeet'), { dictationEngine: 'auto' })
  // The older model, where it is still installed, has a line of its own that says which it is.
  assert.equal(dictationLabel(true, 'sensevoice'), 'Dictado en esta Mac · SenseVoice')
  assert.deepEqual(dictationPatch(true, 'sensevoice'), { dictationEngine: 'sensevoice' })
})

test('an answer about another model shows nothing: no line, and above all nothing to press', () => {
  // The new app on her iPhone, the Mac's server still the one from before there were two: asked for Parakeet, it
  // answers for SenseVoice (and does not say which). Shown as Parakeet's, its «Quitar» would remove SenseVoice.
  assert.equal(lineOf({ supported: true, installed: true }, { dictationEngine: 'sensevoice' }, 'parakeet'), null)
  assert.equal(lineOf({ model: 'sensevoice', supported: true, installed: true }, {}, 'parakeet'), null)
  // The same answer is SenseVoice's own line, as it always was.
  assert.deepEqual(lineOf({ supported: true, installed: true }, { dictationEngine: 'sensevoice' }, 'sensevoice'), { state: 'installed', on: true })
  assert.deepEqual(lineOf({ model: 'parakeet', supported: true, installed: false }, {}, 'parakeet'), { state: 'absent' })
})

test('the older model is not offered: its line is there only while it is installed or coming down', () => {
  assert.equal(dictationLine(status(), { dictationEngine: 'auto' }, 'sensevoice'), null, 'nothing to install')
  assert.equal(dictationLine(undefined, {}, 'sensevoice'), null, 'no place kept for it')
  assert.deepEqual(dictationLine(status({ installed: true }), { dictationEngine: 'sensevoice' }, 'sensevoice'), { state: 'installed', on: true })
  // One switch at a time: with dictation on Parakeet, SenseVoice's is off, and the other way round.
  assert.deepEqual(dictationLine(status({ installed: true }), { dictationEngine: 'parakeet' }, 'sensevoice'), { state: 'installed', on: false })
  assert.deepEqual(dictationLine(status({ installed: true }), { dictationEngine: 'sensevoice' }, 'parakeet'), { state: 'installed', on: false })
  assert.equal(dictationLine(status({ installing: { received: 1, total: 2 } }), {}, 'sensevoice')?.state, 'installing')
})

test('one sentence says what it is: the model, its size, that her words stay on her Mac, what it understands, and that Spanish is not among it', () => {
  const es = read('i18n/es/ajustes.ts')
  const en = read('i18n/en/ajustes.ts')
  const line = (words: string, key: string) => new RegExp(`\\n  ${key}: '([^'\\n]+)',\\n`).exec(words)?.[1] ?? ''
  const spanish = line(es, 'dictadoQue')
  const english = line(en, 'dictadoQue')
  for (const said of [/SenseVoice/, /240 MB/, /no sale de ella/, /inglés, chino, japonés, coreano y cantonés/, /pero no español\.$/]) assert.match(spanish, said)
  for (const said of [/SenseVoice/, /240 MB/, /never leaves it/, /English, Chinese, Japanese, Korean and Cantonese/, /but not Spanish\.$/]) assert.match(english, said)
  // The offered one: what it is, its size, that her words stay on her Mac, and the two languages she speaks.
  const [parakeet, parakeetEn] = [line(es, 'dictadoParakeetQue'), line(en, 'dictadoParakeetQue')]
  for (const said of [/Parakeet/, /670 MB/, /no sale de ella/, /entiende español e inglés/, /sin que elijas cuál\.$/]) assert.match(parakeet, said)
  for (const said of [/Parakeet/, /670 MB/, /never leaves it/, /understands Spanish and English/, /without you choosing which\.$/]) assert.match(parakeetEn, said)
  assert.equal(dictationAbout('parakeet'), parakeet)
  assert.equal(dictationAbout('sensevoice'), spanish)
  // One sentence each: a single full stop, at the end.
  for (const sentence of [spanish, english, parakeet, parakeetEn]) assert.equal(sentence.split('.').length - 1 - (sentence.match(/\d\.\d/g)?.length ?? 0), 1, sentence)
  assert.equal(line(es, 'dictadoEnEstaMac'), 'Dictado en esta Mac')
  assert.equal(line(es, 'dictadoEnTuMac'), 'Dictado en tu Mac')
  assert.equal(line(en, 'dictadoEnEstaMac'), 'Dictation on this Mac')
  assert.equal(line(en, 'dictadoEnTuMac'), 'Dictation on your Mac')
})

test('it sits under «Contestar en voz alta», and is read with the first page so no line moves when «Cómo trabajo» opens', () => {
  const ajustes = read('views/Ajustes.tsx')
  // Right after the voice switch, before how much Faro may interrupt.
  assert.match(ajustes, /saveSetting\(\{ voiceAutoSpeak: on \}\)\)\} \/>\n      <\/Line>\n      <Dictado dictation=\{dictation\} model="parakeet" \/>\n      <Dictado dictation=\{older\} model="sensevoice" \/>\n      <Line label=\{t\('ajustes\.idiomaDictado'\)\}[\s\S]*?<\/Line>\n      <Line label=\{t\('ajustes\.avisos'\)\}>/)
  // Read once, by the sheet itself, and handed to the page: the page asks for nothing when it opens.
  const sheet = ajustes.slice(ajustes.indexOf('export function Ajustes('))
  assert.match(sheet, /const dictation = useLocalDictation\('parakeet'\)\n  const older = useLocalDictation\('sensevoice'\)/)
  assert.match(sheet, /<Trabajo dictation=\{dictation\} older=\{older\} \/>/)
  assert.equal(ajustes.match(/useLocalDictation\(/g)?.length, 2)
})

test('the line as written: the pieces Ajustes already has, the four routes, and its sentence under it at full width', () => {
  const dictado = read('ajustes/Dictado.tsx')
  // How it stands is read once and then kept by what the server announces (the percentage is not polled).
  assert.match(dictado, /\.get<LocalDictation>\(`\/api\/voice\/local\?model=\$\{model\}`\)/)
  // …each line only of its own model (a server from before there were two only had SenseVoice).
  assert.match(dictado, /e\?\.type === 'voice\.local' && e\.status && \(e\.model \?\? 'sensevoice'\) === model\) set\(e\.status\)/)
  assert.doesNotMatch(dictado, /setInterval|useLoad/)
  // Each word does its one thing.
  assert.match(dictado, /line\.state === 'absent' \? \(\s*<Word disabled=\{busy\} onClick=\{\(\) => ask\(\(\) => api\(\)\.post<LocalDictation>\('\/api\/voice\/local\/install', \{ model \}\)\)\}>\s*\{t\('concedido\.instalar'\)\}/)
  assert.match(dictado, /<span className="aj-state">\{line\.progress\}<\/span>\s*<Word disabled=\{busy\} onClick=\{\(\) => ask\(\(\) => api\(\)\.post<LocalDictation>\('\/api\/voice\/local\/cancel', \{ model \}\)\)\}>\s*\{t\('ajustes\.cancelar'\)\}/)
  assert.match(dictado, /<Switch label=\{label\} on=\{line\.on\} disabled=\{busy\} onChange=\{\(on\) => void run\(\(\) => saveSetting\(dictationPatch\(on, model\)\)\)\} \/>\s*<Remove busy=\{busy\} onRemove=\{\(\) => ask\(\(\) => api\(\)\.del<LocalDictation>\(`\/api\/voice\/local\?model=\$\{model\}`\)\)\} \/>/)
  // Nothing is drawn where there is nothing to show; «esta Mac» only on the Mac.
  assert.match(dictado, /if \(!line\) return null/)
  assert.match(dictado, /dictationLabel\(platform === 'desktop', model\)/)
  // The sentence is not at the side of the control (where its wrapping would change with it): it goes under the line.
  assert.match(dictado, /<\/Line>\n      <Faint>\{dictationAbout\(model\)\}<\/Faint>\n      <Fail>\{failed \|\| dictation\.status\?\.error\}<\/Fail>/)
  assert.doesNotMatch(dictado, /detail=/)
  // No piece of its own: only the ones Ajustes already has.
  assert.match(dictado, /import \{ Fail, Faint, Line, Remove, Switch, Word \} from '\.\/parts\.tsx'/)
  assert.doesNotMatch(dictado, /<button|<input|style=/)
})
