import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fromBrowser, ownWords } from '../src/api/failed.ts'
import { sentence } from '../src/ajustes/logic.ts'
import es from '../src/i18n/es/index.ts'
import en from '../src/i18n/en/index.ts'

// An ApiError is an Error with a status; client.ts itself needs the browser to load.
class ApiError extends Error {
  status: number
  constructor(m: string, status: number) {
    super(m)
    this.status = status
  }
}

/*
 * A request that does not get through, anywhere in the app (the sessions sheet, a question card, a choice slide, the
 * browser handed back, dictation, Dinero, Ajustes): she reads the server's sentence or the app's own, or the screen's
 * — never «Load failed», «Failed to fetch» or «signal is aborted without reason» as the only message.
 */

test('what the browser throws is not shown; what is written for her is', () => {
  assert.equal(ownWords(new TypeError('Load failed'), 'chat.noPudeResponder'), es.chat.noPudeResponder)
  assert.equal(ownWords(new TypeError('Failed to fetch'), 'chat.noPudeResponder'), es.chat.noPudeResponder)
  assert.equal(ownWords(new DOMException('signal is aborted without reason', 'AbortError'), 'chat.noPudeLasSesiones'), es.chat.noPudeLasSesiones)
  assert.equal(ownWords(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }), 'chat.noPudeBorrarla'), es.chat.noPudeBorrarla)
  assert.equal(ownWords('nope', 'chat.noPudeBorrarla'), es.chat.noPudeBorrarla)
  assert.equal(ownWords(new Error(''), 'chat.noPudeBorrarla'), es.chat.noPudeBorrarla)
  // The server's sentence, and the app's own errors, stay.
  assert.equal(ownWords(new ApiError('Esa sesión ya no existe.', 404), 'chat.noPudeBorrarla'), 'Esa sesión ya no existe.')
  assert.equal(ownWords(new Error('Responde con los botones.'), 'chat.noPudeResponder'), 'Responde con los botones.')
  assert.ok(fromBrowser(new TypeError('x')) && !fromBrowser(new ApiError('x', 500)) && !fromBrowser(new Error('x')))
})

test('Ajustes does not show the browser\'s words either', () => {
  assert.equal(sentence(new TypeError('Load failed')), es.ajustes.noSePudo)
  assert.equal(sentence(new ApiError('Ya existe.', 409)), 'Ya existe.')
  assert.equal(sentence(new Error("Error invoking remote method 'x': Error: No hay llavero.")), 'No hay llavero.')
})

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8')

test('every screen that showed an error\'s message goes through the one rule', () => {
  for (const [file, key] of [
    ['chat/Sessions.tsx', 'chat.noPudeLasSesiones'],
    ['chat/Sessions.tsx', 'chat.noPudeBorrarla'],
    ['ui/AskCard.tsx', 'chat.noPudeResponder'],
    ['chat/Slides.tsx', 'chat.noPudeResponder'],
    ['chat/Handoff.tsx', 'chat.noPudeDevolverla'],
    ['chat/Composer.tsx', 'chat.noPudeEscribirLoQueDijiste'],
    ['finanzas/Movements.tsx', 'dinero.algoFallo'],
    ['finanzas/useBanking.ts', 'dinero.algoFallo'],
  ] as const) {
    const s = src(file)
    assert.ok(s.includes(`ownWords(e, '${key}')`), `${file} ${key}`)
    assert.doesNotMatch(s, /e instanceof Error \? e\.message : String\(e\)|e instanceof Error && e\.message \?/, file)
  }
  for (const cat of [es, en] as any[]) for (const k of ['noPudeLasSesiones', 'noPudeBorrarla', 'noPudeResponder']) assert.ok(cat.chat[k], k)
})
