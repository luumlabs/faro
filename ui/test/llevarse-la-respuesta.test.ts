import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { plainAnswer } from '../src/components/take.ts'

/*
 * An answer can be taken elsewhere: «Copiar», and «Compartir» where the device shares (ui/src/components/take.ts).
 * Asked for: a look at how ChatGPT-like interfaces show things (Open WebUI). Faro's chat was already
 * ahead in what makes it fluid; the one thing its answers lacked was a way out other than selecting with a finger.
 *   - what is copied is the answer as she reads it: no bold marks or heading hashes, links with their address;
 *   - they sit with «Escuchar», in the same small line, as drawings (the sheets turn into a tick for a moment);
 *   - «Compartir» only where the device has somewhere to share to.
 */

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('what is copied reads as the answer does, not as its Markdown', () => {
  assert.equal(plainAnswer('## Resumen\n\n**Sí**, puedes pedir *60k*.\n\n\n- Banda: [Acme](https://jobs.example/r-00000)\n- Punto medio: $30.00'), 'Resumen\n\nSí, puedes pedir 60k.\n\n- Banda: Acme (https://jobs.example/r-00000)\n- Punto medio: $30.00')
  // What is not a mark stays: a multiplication, a list's own dashes, code.
  assert.equal(plainAnswer('2 * 3 * 4 = 24\n- uno\n`npm test`'), '2 * 3 * 4 = 24\n- uno\n`npm test`')
  assert.equal(plainAnswer('  hola  '), 'hola')
})

test('under an answer, three drawings whose names are the words; «Compartir» only where the device shares', () => {
  const thread = read('chat/Thread.tsx')
  // Asked for (14 nov 2026): «Copiar · Compartir · Escuchar» in words did not fit; three small drawings in Faro's own
  // painted hand instead (art/AnswerArt.tsx), each button named by its word for VoiceOver and the Mac's tooltip.
  assert.match(thread, /aria-label=\{copyName\} title=\{copyName\} onClick=\{\(\) => void copyText\(plainAnswer\(text\)\)\.then\(setCopied\)\}>\n\s+<AnswerArt act=\{copied \? 'copied' : 'copy'\} \/>/)
  assert.match(thread, /\{canShare\(\) && \(\n\s+<button type="button" className="answer-act" aria-label=\{t\('chat\.compartir'\)\} title=\{t\('chat\.compartir'\)\} onClick=\{\(\) => void shareText\(plainAnswer\(text\)\)\}>\n\s+<AnswerArt act="share" \/>/)
  assert.match(thread, /aria-label=\{listenName\} title=\{listenName\} onClick=\{\(\) => void toggle\(\)\} aria-pressed=\{playing\}>\n\s+<AnswerArt act=\{playing \|\| asking \? 'stop' : 'listen'\} \/>/)
  // «Copiado» is still said, to VoiceOver, while the tick shows; no word of the three is written on the line.
  assert.match(thread, /<span className="sr" role="status">\n\s+\{copied \? t\('chat\.copiado'\) : ''\}/)
  assert.doesNotMatch(thread, /\{' · '\}/)
  // The line shows while there is something to say («Copiado», a failure), as it does while it reads aloud.
  assert.match(thread, /className=\{`listen\$\{playing \|\| asking \|\| failed \|\| copied !== null \? ' on' : ''\}`\}/)
  // Every act has its drawing: a wash and ink lines.
  const art = read('art/AnswerArt.tsx')
  for (const act of ['copy', 'copied', 'share', 'listen', 'stop']) assert.equal((art.match(new RegExp(`^  ${act}: `, 'gm')) ?? []).length, 2, act)
  const [es, en] = [read('i18n/es/chat.ts'), read('i18n/en/chat.ts')]
  for (const [words, said] of [[es, ["copiar: 'Copiar'", "copiado: 'Copiado'", "compartir: 'Compartir'", "escuchar: 'Escuchar'", "parar: 'Parar'"]], [en, ["copiar: 'Copy'", "copiado: 'Copied'", "compartir: 'Share'", "escuchar: 'Listen'", "parar: 'Stop'"]]] as const) for (const s of said) assert.ok(words.includes(s), s)
})

test('«Escuchar» starts with the first sentence alone, reads the rest in longer pieces, and never cuts inside a number', async () => {
  const { speechChunks } = await import('../src/components/take.ts')
  const answer = 'El oro está hoy a **2.418 $ la onza**, un 0,6 % más que ayer. ' + 'Subió por la caída del dólar y por las compras de bancos centrales, que siguen fuertes esta semana. '.repeat(12) + '¿Quieres que te avise si baja de 2.400?'
  const pieces = speechChunks(answer)
  assert.equal(pieces[0], 'El oro está hoy a 2.418 $ la onza, un 0,6 % más que ayer.')
  assert.ok(pieces.length >= 3 && pieces.slice(1).every((p) => p.length <= 700), pieces.map((p) => p.length).join(','))
  assert.equal(pieces.join(' '), speechChunks(answer, 1e9, 1e9).join(' '), 'nothing is lost or reordered')
  assert.equal(speechChunks(answer, 1e9, 1e9).length, 1)
  assert.ok(pieces.at(-1)!.endsWith('¿Quieres que te avise si baja de 2.400?'))
  // Lists and short answers.
  assert.deepEqual(speechChunks('Hecho.'), ['Hecho.'])
  assert.equal(speechChunks('Listo. Te dejé el borrador en Notas, con el asunto que pediste y los tres puntos.')[0], 'Listo. Te dejé el borrador en Notas, con el asunto que pediste y los tres puntos.', 'a very short first sentence goes with the next')
  assert.deepEqual(speechChunks('- uno\n- dos\n\nTres.'), ['uno. dos. Tres.'], 'each item ends with a pause')
  // What the voice would not read is out before cutting: a piece is never only an address or code.
  assert.deepEqual(speechChunks('https://example.com/x\n\nEl oro sube hoy un poco.'), ['El oro sube hoy un poco.'])
  assert.ok(!speechChunks('Mira:\n```\n' + 'const v = 1 // nota\n'.repeat(80) + '```\nY ya.').join(' ').includes('const'))
  // Abbreviations are not the end of a sentence; a very long sentence is cut at a comma or a space.
  assert.equal(speechChunks('Te dejé la cita con la Dra. López a las 10 a. m. con Ana. Luego sigue con el resto del día.')[0], 'Te dejé la cita con la Dra. López a las 10 a. m. con Ana.')
  const long = speechChunks('Una frase muy larga, ' + 'con muchas partes y comas, '.repeat(60) + 'que termina aquí.')
  assert.ok(long.every((p) => p.length <= 700), long.map((p) => p.length).join(','))
  // About what one reading used to take (3,500 characters, and the stop that closes the last one).
  const total = speechChunks('Frase de relleno para el total. '.repeat(400)).join(' ').length
  assert.ok(total <= 3501, String(total))
  assert.deepEqual(speechChunks('   '), [])
})
