import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { ChatMessage } from '../src/components/chat/turn.ts'
import { QUICK_BAR, QUICK_FOOT, QUICK_STALE_MS, QUICK_STEP, QUICK_TALL, asksInTurn, guardOf, looksLikeCard, quickHeight, quickNote, quickStale, quickTurn, whyOf } from '../src/components/quick.ts'
import { isOneTimeCodeText, isVaultSecretText } from '../../shared/vault-chat.ts'
import es from '../src/i18n/es/quick.ts'
import en from '../src/i18n/en/quick.ts'

/*
 * The ⌥Space panel (src/components/quick.ts, src/views/Quick.tsx): what never leaves from it, what it may say of a
 * turn (never more than the conversation does, never «done» for what was not), when it says Faro needs her, how
 * tall it asks the window to be, and when an answer is put away. And, read from the sources, the few promises of
 * the screen itself: nothing typed is kept, one way of sending, no HTML of its own, no class that is the shell's.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

let seq = 0
const at = (s: number) => new Date(Date.UTC(2026, 10, 10, 18, 0, s)).toISOString()
function msg(over: Partial<ChatMessage> & Pick<ChatMessage, 'role'>): ChatMessage {
  seq++
  return { id: `m${seq}`, seq, conversationId: 'c', content: '', reasoning: '', source: over.role === 'user' ? 'mac' : over.role === 'tool' ? 'tool' : 'agent', hidden: false, createdAt: at(seq), ...over }
}
const hers = (content: string, over: Partial<ChatMessage> = {}) => msg({ role: 'user', content, ...over })
const said = (content: string) => msg({ role: 'assistant', content })
const call = (name: string, args: Record<string, unknown> = {}, content = '') => msg({ role: 'assistant', content, toolCalls: [{ id: `k${seq + 1}`, name, arguments: JSON.stringify(args) }] })
const result = (of: ChatMessage, content = 'ok', over: Partial<ChatMessage> = {}) => msg({ role: 'tool', content, toolCallId: of.toolCalls![0]!.id, toolName: of.toolCalls![0]!.name, ...over })
/** A conversation that already had a turn, and where it ends: the panel's question comes after. */
function earlier() {
  const list = [hers('hola'), said('Hola. ¿En qué te ayudo?')]
  return { list, after: list[list.length - 1]!.seq }
}
const turnOf = (messages: ChatMessage[], after: number, over: Partial<Parameters<typeof quickTurn>[0]> = {}) => quickTurn({ conversationId: 'c', messages, after, running: false, ...over })

// ── What does not leave from here ────────────────────────────────────────────────────────────────────────

test('a password, a key, a whole login or a one-time code is not sent from the panel', () => {
  assert.equal(guardOf('mi contraseña es hunter2-azul'), 'secret')
  assert.equal(guardOf('password: s3cr3t!'), 'secret')
  assert.equal(guardOf('usa esta clave sk-abcdefgh12345678 para la API'), 'secret')
  assert.equal(guardOf('ana@correo.example\nTr0ub4dor&3'), 'secret')
  assert.equal(guardOf('guarda esto en el cofre: banco, ana, 1234'), 'secret')
  assert.equal(guardOf('el código de verificación es 482913'), 'code')
  assert.equal(guardOf('my 2FA code is 482913'), 'code')
})

test('whatever the composer keeps out of the conversation, the panel keeps in: the store’s private path is never reached from here', () => {
  const samples = [
    'mi contraseña es hunter2-azul',
    'la clave del wifi: gato-azul-42',
    'la clave del wifi es casa1234',
    'contraseña: perro',
    'token = ghp_abcdefgh12345678',
    'api key: abc',
    'contraseña',
    '¿cómo cambio mi contraseña de Netflix?',
    'guarda en el cofre el usuario ana y lo que te dije',
    'ana@correo.example\nTr0ub4dor&3',
    'ana@correo.example\n482913',
    'código de verificación: 482913',
    'OTP 482913',
    'renombra contraseña de banco a banco viejo',
    'usa la contraseña que ya está guardada en el cofre',
    '¿qué tengo mañana?',
  ]
  let kept = 0
  for (const text of samples) {
    if (isOneTimeCodeText(text)) assert.equal(guardOf(text), 'code', text)
    else if (isVaultSecretText(text)) assert.equal(guardOf(text), 'secret', text)
    else assert.equal(guardOf(text), null, text)
    if (guardOf(text)) kept++
  }
  assert.ok(kept >= 10, 'the samples do exercise the checks')
})

test('a card number is not sent either, however it is spaced; other long numbers are', () => {
  for (const card of ['4242424242424242', '4242 4242 4242 4242', '4242-4242-4242-4242', '378282246310005', 'paga con la 5555 5555 5555 4444, caduca en mayo']) {
    assert.equal(looksLikeCard(card), true, card)
    assert.equal(guardOf(card), 'secret', card)
  }
  // The right length but not a card (Luhn), one digit repeated, too short, too long, or a longer run of digits.
  for (const not of ['4242 4242 4242 4243', '0000 0000 0000 0000', '4242 4242 4242', '42424242424242424242', '1234567890123456789012345', 'llama al +34 612 345 678', 'el pedido 20261110-0042 llega el 12']) {
    assert.equal(looksLikeCard(not), false, not)
  }
})

test('an ordinary question goes', () => {
  for (const ok of ['¿qué tengo mañana?', 'busca vuelos a Lisboa para el 12', 'resume el correo de Marta', 'how much did I spend on groceries in October?', 'recuérdame llamar a las 17:30', '']) {
    assert.equal(guardOf(ok), null, ok)
  }
})

// ── The one quiet line under the bar ─────────────────────────────────────────────────────────────────────

test('one line at most: what she is typing now, then what was just said, then the pause', () => {
  assert.equal(quickNote({ guard: null, said: null, paused: false }), null)
  assert.deepEqual(quickNote({ guard: null, said: null, paused: true }), { say: 'paused', open: false })
  assert.deepEqual(quickNote({ guard: null, said: 'unsent', paused: true }), { say: 'unsent', open: false })
  assert.deepEqual(quickNote({ guard: 'secret', said: 'unsent', paused: true }), { say: 'secret', open: true })
  assert.deepEqual(quickNote({ guard: 'code', said: null, paused: false }), { say: 'code', open: false })
})

test('what is done in the app ends with «Abrir en Faro»; what she can do here does not', () => {
  const opens = (say: Parameters<typeof quickNote>[0]['said']) => quickNote({ guard: null, said: say, paused: false })!.open
  for (const say of ['secret', 'locked', 'offline', 'noResume'] as const) assert.equal(opens(say), true, say)
  for (const say of ['code', 'waking', 'unsent', 'lost', 'noMic', 'unheard', 'noWords', 'voiceFailed'] as const) assert.equal(opens(say), false, say)
})

// ── One turn, as the panel shows it ──────────────────────────────────────────────────────────────────────

test('the moment she asks: her question, Faro thinking, and nothing of the conversation before it', () => {
  const { list, after } = earlier()
  const mine: ChatMessage = { ...hers('¿cuánto cuestan los XM5?'), id: 'local:abc1', seq: after, source: 'local', pending: true }
  const v = turnOf([...list, mine], after, { running: true })
  assert.equal(v.question, '¿cuánto cuestan los XM5?')
  assert.deepEqual(v.answers, [], 'the answer to «hola» is not this one’s')
  assert.equal(v.queued, false)
  assert.equal(v.working, true)
  assert.equal(v.line?.text, 'Pensando')
  assert.equal(v.needs, undefined)
  assert.equal(v.failed, undefined)
  // Nothing happening for a while is said as it is.
  assert.equal(turnOf([...list, mine], after, { running: true, long: true }).line?.text, 'Todavía pensando')
})

test('a step under way is said as under way, never as done', () => {
  const { list, after } = earlier()
  const mine = hers('¿cuánto cuestan los XM5?')
  const search = call('web_search', { query: 'Sony WH-1000XM5 precio' })
  const v = turnOf([...list, mine, search], after, { running: true })
  assert.equal(v.working, true)
  assert.equal(v.line?.state, 'running')
  assert.match(v.line!.text, /^Buscando/)
  assert.doesNotMatch(v.line!.text, /Busqué/)
  assert.deepEqual(v.answers, [])
})

test('done: the answer, and one sentence for what it did', () => {
  const { list, after } = earlier()
  const mine = hers('¿cuánto cuestan los XM5?')
  const search = call('web_search', { query: 'Sony WH-1000XM5 precio' }, 'Voy a mirarlo.')
  const found = result(search, '- Tienda — https://tienda-x.example/a')
  const answer = said('En tienda-x cuestan **329 €**.')
  const v = turnOf([...list, mine, search, found, answer], after)
  assert.deepEqual(v.answers, ['En tienda-x cuestan **329 €**.'], 'what it said on the way is not the answer')
  assert.equal(v.working, false)
  assert.equal(v.writing, false)
  assert.deepEqual(v.line, { key: 'sum', text: 'Busqué «Sony WH-1000XM5 precio»', state: 'done' })
  assert.equal(v.more, false)
})

test('a step that was blocked, failed, or only asked her is never summed up as done', () => {
  const { list, after } = earlier()
  const mine = hers('paga el pedido')
  const click = call('browser_click', { para_que: 'pagar' })
  const blocked = result(click, 'Ahora en: Pago — https://tienda.example/pago', { outcome: 'blocked' })
  const v = turnOf([...list, mine, click, blocked, said('No he podido pagar.')], after)
  assert.equal(v.line?.text, 'Un paso quedó bloqueado')
  assert.doesNotMatch(v.line!.text, /puls[éo]|us[éo]/i)
  assert.deepEqual(v.answers, ['No he podido pagar.'])
  // A call that never got its result, once the run is over, was left unfinished.
  const open = call('web_fetch', { url: 'https://tienda.example' })
  const cut = turnOf([...list, mine, open, said('Se cortó.')], after)
  assert.doesNotMatch(cut.line?.text ?? '', /^Leí/)
})

test('words still being written are the answer so far, marked as being written', () => {
  const { list, after } = earlier()
  const mine = hers('¿qué hora es en Tokio?')
  const v = turnOf([...list, mine], after, { running: true, draft: { messageId: 'd1', text: 'En Tokio son las', tools: [] } })
  assert.deepEqual(v.answers, ['En Tokio son las'])
  assert.equal(v.writing, true)
  assert.equal(v.working, false, 'the line does not wake up again once the answer is being written')
  // The same words, once stored, are not said twice.
  const stored: ChatMessage = { ...said('En Tokio son las 03:10.'), id: 'd1' }
  const after2 = turnOf([...list, mine, stored], after, { running: true, draft: { messageId: 'd1', text: 'En Tokio son las 03:10.', tools: [] } })
  assert.deepEqual(after2.answers, ['En Tokio son las 03:10.'])
  assert.equal(after2.writing, false)
})

test('a turn of Faro’s that ends after `after` but before her question is not its answer', () => {
  const first = hers('ordena mis facturas')
  const working = call('files_list')
  const after = working.seq
  // She asks while that turn is still at it: hers waits, and what Faro goes on saying belongs to the other turn.
  const late = result(working)
  const done = said('Facturas ordenadas.')
  const mine = hers('¿qué tengo mañana?', { queued: true })
  const waiting = turnOf([first, working, late, done, mine], after, { running: true })
  assert.equal(waiting.queued, true)
  assert.equal(waiting.question, '¿qué tengo mañana?')
  assert.deepEqual(waiting.answers, [], '«Facturas ordenadas.» does not answer «¿qué tengo mañana?»')
  assert.equal(waiting.working, false)
  assert.equal(waiting.line, undefined)
  // Read at last, it sits after that turn; until Faro says something new, there is still no answer.
  const read: ChatMessage = { ...mine, queued: false, readAfter: done.seq }
  const taken = turnOf([first, working, late, done, read], after, { running: true })
  assert.equal(taken.queued, false)
  assert.deepEqual(taken.answers, [])
  assert.equal(taken.working, true)
  const reply = said('Mañana tienes dentista a las diez.')
  assert.deepEqual(turnOf([first, working, late, done, read, reply], after).answers, ['Mañana tienes dentista a las diez.'])
})

test('hers sent from the panel while Faro worked waits too, before the Mac has stored it', () => {
  const first = hers('ordena mis facturas')
  const working = call('files_list')
  const mine: ChatMessage = { ...hers('¿y mañana?'), id: 'local:abc2', seq: working.seq, source: 'local', pending: true }
  const v = turnOf([first, working, mine], working.seq, { running: true, midTurn: (m) => m.id === 'local:abc2' })
  assert.equal(v.queued, true)
  assert.equal(v.question, '¿y mañana?')
  assert.deepEqual(v.answers, [])
})

test('when Faro needs her the panel says which need, and the line does not say it a second time', () => {
  const { list, after } = earlier()
  const mine = hers('compra los auriculares')
  const buy = call('browser_click', { para_que: 'comprar' })
  const messages = [...list, mine, buy]
  const permission = turnOf(messages, after, { running: true, approvals: ['browser_click'] })
  assert.equal(permission.needs, 'permission')
  assert.equal(permission.working, true)
  assert.equal(permission.line, undefined)
  assert.equal(turnOf(messages, after, { running: true, asks: 1 }).needs, 'question')
  assert.equal(turnOf(messages, after, { running: true, handoff: true }).needs, 'handoff')
  // One sentence: the permission before the question, the question before the handoff.
  assert.equal(turnOf(messages, after, { running: true, approvals: ['browser_click'], asks: 2, handoff: true }).needs, 'permission')
  assert.equal(turnOf(messages, after, { running: true, asks: 1, handoff: true }).needs, 'question')
  assert.equal(turnOf(messages, after, { running: true }).needs, undefined)
  // Also while hers still waits its turn: the permission is what keeps everything.
  const queued = turnOf([...list, mine, buy, hers('¿y mañana?', { queued: true })], after, { running: true, approvals: ['browser_click'] })
  assert.equal(queued.queued, true)
  assert.equal(queued.needs, 'permission')
})

test('only a question asked in this turn keeps it: one open from before is not why the answer stops', () => {
  const sentAt = Date.UTC(2026, 10, 10, 18, 0, 5, 400)
  const ask = (conversationId: string | null, createdAt: string) => ({ conversationId, createdAt })
  assert.equal(asksInTurn([], 'c', sentAt), 0)
  assert.equal(asksInTurn([ask('c', '2026-11-09T09:00:00.000Z')], 'c', sentAt), 0, 'yesterday’s')
  assert.equal(asksInTurn([ask('c', '2026-11-10T18:00:09.000Z')], 'c', sentAt), 1)
  assert.equal(asksInTurn([ask('other', '2026-11-10T18:00:09.000Z'), ask(null, '2026-11-10T18:00:09.000Z')], 'c', sentAt), 0, 'another conversation’s')
  // A server that keeps its times to the second: asked in the same second she sent hers, it is this turn’s.
  assert.equal(asksInTurn([ask('c', '2026-11-10T18:00:05Z')], 'c', sentAt), 1)
  assert.equal(asksInTurn([ask('c', '2026-11-10T18:00:04Z')], 'c', sentAt), 0)
  // A time that cannot be read: the need is said rather than hidden.
  assert.equal(asksInTurn([ask('c', 'not a date')], 'c', sentAt), 1)
})

test('what went wrong is said in the server’s words, once', () => {
  const { list, after } = earlier()
  const mine = hers('¿qué tengo mañana?')
  const saved = msg({ role: 'assistant', content: 'El modelo no respondió.', source: 'error' })
  assert.equal(turnOf([...list, mine, saved], after, { error: 'El modelo no respondió.' }).failed, 'El modelo no respondió.')
  // Nothing saved: what the run left behind — but only once it is over.
  assert.equal(turnOf([...list, mine], after, { error: 'Se cortó la conexión.' }).failed, 'Se cortó la conexión.')
  assert.equal(turnOf([...list, mine], after, { running: true, error: 'Se cortó la conexión.' }).failed, undefined)
  // An error from before her question is not this turn’s.
  const old = msg({ role: 'assistant', content: 'Fallo antiguo.', source: 'error' })
  const again = hers('otra vez')
  assert.equal(turnOf([old, again], old.seq - 1).failed, undefined)
})

test('stopped, the line says so; a chart or a picture is said to be in Faro', () => {
  const { list, after } = earlier()
  const mine = hers('busca vuelos')
  const search = call('web_search', { query: 'vuelos a Lisboa' })
  const stop = msg({ role: 'assistant', content: '', source: 'stop' })
  const stopped = turnOf([...list, mine, search, stop], after)
  assert.equal(stopped.line?.text, 'Lo paraste')
  assert.equal(stopped.line?.state, 'stopped')
  const chart = msg({ role: 'tool', content: '', toolCallId: 'x', visual: { kind: 'chart' } })
  assert.equal(turnOf([...list, mine, chart, said('Aquí lo tienes.')], after).more, true)
  assert.equal(turnOf([...list, mine, said('Nada que enseñar.')], after).more, false)
})

// ── The window ───────────────────────────────────────────────────────────────────────────────────────────

test('the heights asked of the Mac: the bar alone, the bar and its note, an answer by steps up to the tallest', () => {
  assert.equal(quickHeight({}), 88)
  assert.equal(quickHeight({ note: 36 }), 124)
  assert.equal(quickHeight({ note: 55.2 }), 144, 'a note of two lines, whole pixels')
  // With an answer: never under two steps, the content and its foot rounded up to a step, never over the tallest.
  assert.equal(quickHeight({ turn: 0 }), 176)
  assert.equal(quickHeight({ turn: 44 }), 176)
  assert.equal(quickHeight({ turn: 45 }), 220)
  assert.equal(quickHeight({ turn: 130 }), 264)
  assert.equal(quickHeight({ turn: 130, note: 36 }), 308)
  assert.equal(quickHeight({ turn: 5000 }), 420)
  assert.equal(quickHeight({ note: 5000 }), 420)
  for (let turn = 0; turn < 600; turn += 7) {
    const h = quickHeight({ turn })
    assert.ok(h >= QUICK_BAR + 2 * QUICK_STEP && h <= QUICK_TALL, `${turn} → ${h}`)
    assert.ok(h === QUICK_TALL || (h - QUICK_BAR) % QUICK_STEP === 0, `${turn} → ${h} is a whole step`)
    assert.ok(h === QUICK_TALL || h >= QUICK_BAR + turn + QUICK_FOOT, `${turn} → ${h} holds the answer and its foot`)
  }
})

test('while there is an answer the window never shrinks under her; without one it goes back to the bar', () => {
  assert.equal(quickHeight({ turn: 60, floor: 308 }), 308)
  assert.equal(quickHeight({ turn: 300, floor: 308 }), 420)
  assert.equal(quickHeight({ turn: 60, floor: 9999 }), 420)
  assert.equal(quickHeight({ turn: null, floor: 308 }), 88)
  // What cannot be a height is no height.
  assert.equal(quickHeight({ note: Number.NaN, turn: null }), 88)
  assert.equal(quickHeight({ note: -20, turn: -5, floor: Number.NaN }), 176)
  assert.equal(quickHeight({ note: Number.POSITIVE_INFINITY }), 88)
})

test('the panel’s heights are the main process’s and the stylesheet’s', () => {
  const main = read('../../desktop/src/main.ts')
  assert.equal(Number(/const QUICK_H = (\d+)/.exec(main)?.[1]), QUICK_BAR)
  assert.equal(Number(/const QUICK_TALL = (\d+)/.exec(main)?.[1]), QUICK_TALL)
  const css = read('../src/styles/quick.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const rule = (selector: string) => new RegExp(`(?:^|\\})\\s*${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? ''
  assert.match(rule('.quick-bar'), new RegExp(`\\bheight: ${QUICK_BAR}px;`))
  assert.match(rule('.quick-foot'), new RegExp(`\\bheight: ${QUICK_FOOT}px;`))
  // What is measured is what is asked for: a margin would not be counted.
  assert.doesNotMatch(rule('.quick-note'), /\bmargin(-top|-bottom)?:/)
  assert.doesNotMatch(rule('.quick-turn-in'), /\bmargin(-top|-bottom)?:/)
})

test('a finished answer is put away after five minutes, never one still at work', () => {
  const now = Date.UTC(2026, 10, 10, 18, 0, 0)
  assert.equal(quickStale(now - QUICK_STALE_MS - 1, false, now), true)
  assert.equal(quickStale(now - QUICK_STALE_MS, false, now), false)
  assert.equal(quickStale(now - 1000, false, now), false)
  assert.equal(quickStale(now - 60 * 60_000, true, now), false, 'at work, or waiting on her permission')
})

// ── The screen’s own promises, read from its sources ─────────────────────────────────────────────────────

const view = read('../src/views/Quick.tsx')
const code = view.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

test('nothing she types is kept: the field is not React state, and nothing is written anywhere', () => {
  const input = /<input[\s\S]*?\/>/.exec(code)?.[0] ?? ''
  assert.ok(input, 'the one field')
  assert.equal(code.match(/<input\b/g)?.length, 1)
  assert.doesNotMatch(code, /<textarea\b/)
  assert.doesNotMatch(input, /\b(value|defaultValue)=/, 'uncontrolled: her words never pass through state')
  assert.match(input, /autoComplete="off"/)
  assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|document\.cookie/)
  assert.doesNotMatch(code, /api\/drafts|writeDraft|readDraft|rememberUnsent|toast\(/)
  assert.doesNotMatch(code, /console\./)
  // Emptied when sent, when hidden (Esc), when it loses the focus, and when it opens the app.
  for (const fn of ['const hide = ', 'const openInFaro = ', 'const onBlur = ']) {
    const body = code.slice(code.indexOf(fn), code.indexOf(fn) + 260)
    assert.match(body, /wipe\(\)/, fn)
  }
})

test('a take dictated in the panel ends at the longest length, as one in the chat field does: it is never left to grow past what can be uploaded', () => {
  // Every place that records hands the recorder what to do when the take is full (api/voice.ts Recorder.start).
  for (const file of ['../src/views/Quick.tsx', '../src/chat/Composer.tsx']) {
    const source = read(file)
    const at = source.indexOf('r.start(')
    assert.ok(at > 0, file)
    let depth = 0
    let end = at + 'r.start'.length
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++
      else if (source[end] === ')' && --depth === 0) break
    }
    assert.match(source.slice(at, end), /\(\) => recorder\.current === r && void finishVoice\(\)/, `${file}: the full take is finished like her own stop`)
  }
})

test('one way of sending: the store’s, after the secret check; a failed one is not left in the store', () => {
  const send = code.slice(code.indexOf('const send = async'), code.indexOf('const onInput'))
  // The store's routed send, as words written in the trunk go (the Mac decides their branch).
  assert.ok(send.indexOf('guardOf(words)') > 0 && send.indexOf('guardOf(words)') < send.indexOf('sendRoutedMessage('), 'checked before anything leaves')
  assert.equal(code.match(/send(?:Routed)?Message\(/g)?.length, 1)
  assert.match(send, /sendRoutedMessage\([^)]*\{ trunk: true \}\)/)
  assert.doesNotMatch(code, /\/messages[`'"]/, 'never posts a message on its own')
  assert.match(send, /protectsConversation\(/, 'a question that takes only its buttons is respected')
  assert.match(send, /dropLocal\(/)
  // What was dictated passes the same check before it may wait in the line.
  const voice = code.slice(code.indexOf('const finishVoice'), code.indexOf('const mic = useDictationButton'))
  assert.match(voice, /guardOf\(next\)/)
  assert.doesNotMatch(voice, /sendMessage|send\(\)/, 'the voice never sends by itself')
})

test('no cards and no HTML of its own: the answer is the conversation’s prose', () => {
  assert.doesNotMatch(code, /dangerouslySetInnerHTML|innerHTML|markdownHtml/)
  assert.doesNotMatch(code, /PermissionCard|AskCard|<Handoff\b|chat\/Handoff|approval-model/)
  assert.match(code, /<Prose\b/)
  assert.match(code, /from '\.\.\/components\/quick\.ts'/)
})

test('every class of the panel is its own, and its motion is the tokens’', () => {
  const css = read('../src/styles/quick.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const selectors = [...css.matchAll(/(^|[}\n])\s*([^{}@]+)\{/g)].flatMap((m) => m[2]!.split(',').map((s) => s.trim()))
  assert.ok(selectors.length > 20)
  for (const s of selectors) assert.match(s, /^(\.quick-[a-z-]+|:root\[data-quick\] body::before)/, s)
  for (const cls of view.matchAll(/className="([^"]+)"/g)) for (const c of cls[1]!.split(' ')) assert.match(c, /^(quick-[a-z-]+|selectable)$/, c)
  for (const m of css.matchAll(/\b(?:animation|transition)(?:-duration)?:\s*([^;]+);/g)) {
    assert.doesNotMatch(m[1]!, /\d(ms|s)\b/, `a fixed time: ${m[1]}`)
    assert.match(m[1]!, /var\(--(quick|calm|slow)\)/, m[1])
  }
  // (A mask's black is not a colour anyone sees.)
  assert.doesNotMatch(css.replace(/^.*mask-image:.*$/gm, ''), /#[0-9a-f]{3,8}\b|rgba?\(/i, 'colours come from tokens.css')
  assert.doesNotMatch(code, /setInterval|requestAnimationFrame/, 'nothing is animated by hand')
})

test('the window is narrower than the phone sheet’s breakpoint: the line and the prose out-rank its rules', () => {
  const width = Number(/const QUICK_W = (\d+)/.exec(read('../../desktop/src/main.ts'))?.[1])
  const phone = read('../src/styles/phone.css')
  const breakpoint = Number(/@media \(max-width: (\d+)px\)/.exec(phone)?.[1])
  assert.ok(width > 0 && width <= breakpoint, 'if this stops being true the two rules below are no longer needed')
  assert.match(phone, /:root input,/)
  assert.match(phone, /:root \.prose \{/)
  const css = read('../src/styles/quick.css').replace(/\/\*[\s\S]*?\*\//g, '')
  // `:root input` is (0,1,1) and `:root .prose` (0,2,0): two classes for the field, three for the prose.
  assert.match(css, /\.quick-ask \.quick-field,\s*\.quick-voice \{[^}]*font: 400 1\.375rem/)
  assert.match(css, /\.quick-turn-in \.prose\.quick-prose \{[^}]*font: 400 1rem/)
})

test('main.tsx draws the panel on #quick instead of the app, without the shell, and phone.css stays last', () => {
  const main = read('../src/main.tsx')
  assert.match(main, /const quick = location\.hash === '#quick' && !Capacitor\.isNativePlatform\(\)/)
  assert.match(main, /if \(!quick\) startShell\(\)/)
  // Inside the last-resort boundary: something that breaks while drawn leaves «Reintentar», not a blank window.
  assert.match(main, /<Safe fallback=\{broken\}>\s*<Suspense [^>]+>\{quick \? <Quick \/> : ios \? <StoreEdition><App \/><\/StoreEdition> : <App \/>\}<\/Suspense>\s*<\/Safe>/)
  const imports = [...main.matchAll(/^import .*$/gm)].map((m) => m[0])
  assert.equal(imports[imports.length - 1], "import './styles/phone.css'")
})

test('the panel’s words exist in both languages, key for key', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(es).sort())
  for (const k of view.matchAll(/'quick\.([A-Za-z]+)'/g)) assert.ok(k[1]! in es, `quick.${k[1]}`)
  for (const k of Object.keys(es)) assert.match(view, new RegExp(`'quick\\.${k}'`), `quick.${k} is not used`)
})

test('why something did not go is read from the status code, never from the server\'s words', () => {
  const failed = (status?: number, message = 'No pude: «mi contraseña es hunter2hunter2»') => Object.assign(new Error(message), status === undefined ? {} : { status })
  assert.equal(whyOf(failed(401)), 'denied')
  assert.equal(whyOf(failed(403)), 'denied')
  assert.equal(whyOf(failed(404)), 'changed')
  assert.equal(whyOf(failed(409)), 'changed')
  assert.equal(whyOf(failed(413)), 'tooMuch')
  assert.equal(whyOf(failed(429)), 'tooMuch')
  assert.equal(whyOf(failed(500)), 'inside')
  assert.equal(whyOf(failed(503)), 'inside')
  // Nothing to add: the Mac did not answer, or a code with no sentence of its own.
  for (const odd of [failed(), failed(400), failed(422), failed(200), failed(0), new Error('x'), 'texto', null, undefined, { status: '500' }, { status: Number.NaN }]) assert.equal(whyOf(odd), undefined)
  // Each reason has its sentence in both languages, and the panel shows nothing else of an error.
  for (const key of ['porPermiso', 'porCambio', 'porDemasiado', 'porFallo'] as const) assert.ok(es[key] && en[key], key)
  const panel = readFileSync(new URL('../src/views/Quick.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /e\.message|\.message \?/)
  const chat = readFileSync(new URL('../src/views/Faro.tsx', import.meta.url), 'utf8')
  const secret = chat.slice(chat.indexOf('if (isVaultSecretText(payload.text))'), chat.indexOf('follow.toEnd()\n      void haptic'))
  assert.ok(secret.length > 100 && !/\.message/.test(secret) && secret.includes('saveProblem('))
})

test('the quick panel offers the queued question belonging to its send when a second device adds a message', () => {
  const { list, after } = earlier()
  const panel = hers('Add a table', { queued: true, requestId: 'quick-request' })
  const phone = hers('Another question', { queued: true, requestId: 'phone-request' })
  const view = turnOf([...list, panel, phone], after, { running: true, requestId: 'quick-request' })
  assert.equal(view.queued, true)
  assert.equal(view.question, panel.content)
})

test('the quick panel keeps its answer after two devices steer and then start a separate job', () => {
  const { list, after } = earlier()
  const panel = hers('Research Spain', { requestId: 'panel' })
  const phone = hers('Include regional libraries', { requestId: 'phone', steering: 'incorporated' })
  const answer = said('Here are the libraries in Spain.')
  const other = hers('Another job', { requestId: 'other' })
  const unrelated = said('Reply to the other job.')
  const view = turnOf([...list, panel, phone, answer, other, unrelated], after, { running: true, requestId: 'panel' })
  assert.equal(view.question, panel.content)
  assert.deepEqual(view.answers, [answer.content])
  assert.equal(view.working, false)
})

test('a panel awaiting its routed message does not borrow another device’s error or open need', () => {
  const { list, after } = earlier()
  const other = hers('Another job', { requestId: 'other' })
  const view = turnOf([...list, other], after, { running: false, requestId: 'missing', asks: 1, error: 'Another device’s error' })
  assert.equal(view.failed, undefined)
  assert.equal(view.needs, undefined)
  assert.equal(view.question, '')
  assert.deepEqual(view.answers, [])
})

test('a late queued row hides the next job’s live draft and error during reconnection', () => {
  const { list, after } = earlier()
  const panel = hers('Panel question', { requestId: 'panel' })
  const answer = said('Panel answer.')
  const phone = hers('Phone question', { queued: true, requestId: 'phone' })
  const messages = [...list, panel, answer, phone]
  const live = turnOf(messages, after, { running: true, requestId: 'panel', draft: { text: 'Phone draft.', reasoning: '', tools: [] } })
  assert.deepEqual(live.answers, [answer.content])
  assert.equal(live.writing, false)
  const stopped = turnOf(messages, after, { running: false, requestId: 'panel', error: 'Phone error' })
  assert.equal(stopped.failed, undefined)
})
