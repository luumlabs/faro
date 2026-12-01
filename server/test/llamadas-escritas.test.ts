import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'

/*
 * Tool calls a model writes into its reply as text (providers/spelled-calls.ts): DeepSeek's DSML and the
 * «<tool_call>{json}</tool_call>» of other open models. They become real calls, and their markup never reaches her
 * screen, not even mid-stream. Every sample here is invented.
 */

const { readingSpelledCalls } = await import('../src/providers/spelled-calls.ts')
const { openAICompatChat } = await import('../src/providers/openai-compat.ts')

import type { ChatMessage, StreamEvent, ToolSpec } from '../src/providers/types.ts'

type Done = Extract<StreamEvent, { type: 'done' }>

const TOOLS: ToolSpec[] = [{ name: 'notes_find', description: '', parameters: { type: 'object' } }]
const CALL_ID = /^call_[0-9a-z]{14}$/

/** A provider's stream: these text pieces, then its done event with their whole text (or `content`). */
async function* provider(pieces: string[], done: Partial<ChatMessage> & { finishReason?: string } = {}): AsyncGenerator<StreamEvent> {
  for (const delta of pieces) yield { type: 'text', delta }
  const { finishReason = 'stop', ...message } = done
  yield { type: 'done', finishReason, usage: { input: 1, output: 1, cachedInput: 0 }, message: { role: 'assistant', content: pieces.join(''), ...message } }
}

async function read(stream: AsyncGenerator<StreamEvent>, tools = TOOLS) {
  const events: StreamEvent[] = []
  for await (const ev of readingSpelledCalls(stream, { tools })) events.push(ev)
  const shown = events.flatMap((e) => (e.type === 'text' ? [e.delta] : []))
  return { events, shown, text: shown.join(''), announced: events.flatMap((e) => (e.type === 'tool_call' ? [e] : [])), done: events.at(-1) as Done }
}

const args = (d: Done) => (d.message.toolCalls ?? []).map((c) => [c.name, JSON.parse(c.arguments)])

const DSML = [
  'Busco tus notas.\n\n\n',
  '<｜｜DSML｜｜ calls>\n',
  '<｜｜DSML｜｜ invoke name="notes_find">\n',
  '<｜｜DSML｜｜ parameter name="query" string="true">receta de "pan" <casera></｜｜DSML｜｜ parameter>\n',
  '<｜｜DSML｜｜ parameter name="limit" string="false">3</｜｜DSML｜｜ parameter>\n',
  '<｜｜DSML｜｜ parameter name="tags" string="false">["cocina", "fin de semana"]</｜｜DSML｜｜ parameter>\n',
  '</｜｜DSML｜｜ invoke>\n',
  '<｜｜DSML｜｜ invoke name="notes_find">\n',
  '<｜｜DSML｜｜ parameter name="query" string="true">línea uno\nlínea dos</｜｜DSML｜｜ parameter>\n',
  '</｜｜DSML｜｜ invoke>\n',
  '</｜｜DSML｜｜ calls>',
].join('')

const EXPECTED = [
  ['notes_find', { query: 'receta de "pan" <casera>', limit: 3, tags: ['cocina', 'fin de semana'] }],
  ['notes_find', { query: 'línea uno\nlínea dos' }],
]

test('DSML in a reply that came whole becomes real calls, with valid ids, and leaves the text', async () => {
  const { done, text, announced } = await read(provider([], { content: DSML }))
  assert.equal(text, '')
  assert.equal(done.message.content, 'Busco tus notas.')
  assert.deepEqual(args(done), EXPECTED)
  const ids = done.message.toolCalls!.map((c) => c.id)
  for (const callId of ids) assert.match(callId, CALL_ID)
  assert.equal(new Set(ids).size, 2)
  assert.deepEqual(announced.map((c) => c.id), ids)
  assert.equal(done.finishReason, 'tool_calls')
  assert.equal(done.unread, undefined)
})

test('DSML with one wide bar, a plain bar or «function_calls», and an invoke with no wrapper, is read the same', async () => {
  for (const sample of [
    '<｜DSML｜ calls>\n<｜DSML｜ invoke name="notes_find">\n<｜DSML｜ parameter name="query" string="true">pan</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
    '<|DSML|function_calls>\n<|DSML|invoke name="notes_find">\n<|DSML|parameter name="query" string="true">pan</|DSML|parameter>\n</|DSML|invoke>\n</|DSML|function_calls>',
    '<｜DSML｜invoke name="notes_find">\n<｜DSML｜parameter name="query" string="true">pan</｜DSML｜parameter>\n</｜DSML｜invoke>',
  ]) {
    const { done } = await read(provider([`Hecho.\n${sample}`]))
    assert.deepEqual(args(done), [['notes_find', { query: 'pan' }]], sample)
    assert.equal(done.message.content, 'Hecho.')
  }
})

test('streamed in any pieces, cut anywhere (inside the marker too), the markup never reaches the screen', async () => {
  const before = 'Busco tus notas.\n\n\n'
  const check = async (pieces: string[], label: string) => {
    const { shown, text, done, announced } = await read(provider(pieces))
    for (const piece of shown) assert.doesNotMatch(piece, /[｜<>]|DSML|parameter|invoke/, label)
    assert.equal(text, before, label)
    assert.equal(done.message.content, 'Busco tus notas.', label)
    assert.deepEqual(args(done), EXPECTED, label)
    assert.deepEqual(announced.map((c) => c.id), done.message.toolCalls!.map((c) => c.id), label)
  }
  for (let k = 1; k < DSML.length; k++) await check([DSML.slice(0, k), DSML.slice(k)], `cut at ${k}`)
  await check([...DSML], 'one character at a time')
  // A call is announced as soon as its block closes, before the reply ends.
  const { events } = await read(provider([DSML, ' y algo más']))
  assert.ok(events.findIndex((e) => e.type === 'tool_call') < events.findIndex((e) => e.type === 'text' && e.delta.includes('algo')))
})

test('what was held back and turned out to be words is shown; a «<» in plain words streams as it is', async () => {
  const words = ['Si a ', '< b, entonces <', 'b> no; <｜ no es nada; <', 'tool_c']
  const { text, done } = await read(provider(words))
  assert.equal(text, words.join(''))
  assert.equal(done.message.content, words.join(''))
  assert.equal(done.message.toolCalls, undefined)
})

test('a block that cannot be read is never shown, nothing runs, and the reply says it had one', async () => {
  for (const [label, pieces] of [
    ['an invoke with no name', ['Mira.\n<｜DSML｜ calls>\n<｜DSML｜ invoke>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>']],
    ['a wrapper with nothing in it', ['Mira.\n<｜DSML｜ calls>\n</｜DSML｜ calls>']],
    ['the stream ends inside the block', ['Mira.\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="notes_find">\n<｜DSML｜ parameter name="q', 'uery" string="true">pan']],
    ['a <tool_call> that is not JSON', ['Mira.\n<tool_call>\n{"name": "notes_find", "arguments": {"query": }\n</tool_call>']],
    ['a <tool_call> with no name', ['Mira.\n<tool_call>{"arguments": {}}</tool_call>']],
  ] as [string, string[]][]) {
    const { shown, done } = await read(provider(pieces))
    assert.equal(shown.join(''), 'Mira.\n', label)
    assert.equal(done.message.content, 'Mira.', label)
    assert.equal(done.message.toolCalls, undefined, label)
    assert.equal(done.unread, 1, label)
  }
  // A closing tag left alone is taken out and calls nothing.
  const stray = await read(provider(['Listo.</｜DSML｜ calls>']))
  assert.equal(stray.done.message.content, 'Listo.')
  assert.equal(stray.done.unread, undefined)
  // A name that is no tool goes on as a call: the loop refuses it as unknown.
  const unknown = await read(provider(['<｜DSML｜ invoke name="no_such_tool">\n</｜DSML｜ invoke>']))
  assert.deepEqual(args(unknown.done), [['no_such_tool', {}]])
})

test('without tools in the request the markup only leaves the text: nothing is called, nothing is asked again', async () => {
  const { done, announced, text } = await read(provider(['Hola.\n', DSML.slice(DSML.indexOf('<'))]), [])
  assert.equal(text, 'Hola.\n')
  assert.equal(done.message.content, 'Hola.')
  assert.equal(done.message.toolCalls, undefined)
  assert.deepEqual(announced, [])
  assert.equal(done.unread, undefined)
})

test('<tool_call>{json}</tool_call> at the start of a line becomes a call, streamed or whole; shown as an example, it stays words', async () => {
  const call = 'Lo busco.\n<tool_call>\n{"name": "notes_find", "arguments": {"query": "pan"}}\n</tool_call>\n'
  for (let k = 1; k < call.length; k++) {
    const { done, text } = await read(provider([call.slice(0, k), call.slice(k)]))
    assert.equal(text, 'Lo busco.\n\n', `cut at ${k}`)
    assert.deepEqual(args(done), [['notes_find', { query: 'pan' }]], `cut at ${k}`)
  }
  const forms = await read(provider([
    '<tool_call>[{"name": "notes_find", "arguments": "{\\"query\\": \\"a\\"}"}, {"function": {"name": "notes_find", "parameters": {"query": "b"}}}]</tool_call>\n',
    '<tool_call>{"name": "notes_find", "arguments": {"query": "c"}}',
  ]))
  assert.deepEqual(args(forms.done), [['notes_find', { query: 'a' }], ['notes_find', { query: 'b' }], ['notes_find', { query: 'c' }]])
  assert.equal(forms.done.message.content, '')
  for (const words of [
    'Así lo escribe:\n```\n<tool_call>\n{"name": "notes_find", "arguments": {}}\n</tool_call>\n```\nNada más.',
    'La etiqueta <tool_call>{"name": "x"}</tool_call> va sola en su línea.',
    '<tool_call> es una etiqueta de otros modelos.',
  ]) {
    const { done, text } = await read(provider([...words]))
    assert.equal(text, words)
    assert.equal(done.message.content, words)
    assert.equal(done.message.toolCalls, undefined)
  }
})

// 16 Nov review: when she pastes the markup she saw and asks what it is, Faro explains it by quoting it, and the quote
// ran (a code block, a blockquote, an indented block); a reply that named the tag in its words lost the rest of them,
// and the model was asked twice to make a call it never meant.
const QUOTED_DSML = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="notes_find">\n<｜DSML｜parameter name="query" string="true">pan</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'

/** The reply whole, cut at every place, and one character at a time. */
const cuts = (words: string): [string, string[]][] => [['whole', [words]], ...Array.from({ length: words.length - 1 }, (_, k): [string, string[]] => [`cut at ${k + 1}`, [words.slice(0, k + 1), words.slice(k + 1)]]), ['one at a time', [...words]]]

test('a call the reply quotes (in a code block, a blockquote, an indented block or inline code) stays words, and nothing runs', async () => {
  for (const words of [
    `Lo que viste era esto:\n\n\`\`\`\n${QUOTED_DSML}\n\`\`\`\n\nEs como el modelo escribe una llamada.`,
    `El correo decía:\n> ${QUOTED_DSML.replace(/\n/g, '\n> ')}\n\nNo hice nada.`,
    `Ejemplo:\n\n    ${QUOTED_DSML.replace(/\n/g, '\n    ')}\n\nFin.`,
    'Ejemplo:\n\n    <tool_call>{"name": "notes_find", "arguments": {"query": "pan"}}</tool_call>\n\nFin.',
    'Ejemplo:\n\n\t<tool_call>{"name": "notes_find", "arguments": {"query": "pan"}}</tool_call>\n\nFin.',
    'En una línea: `<｜DSML｜invoke name="notes_find"><｜DSML｜parameter name="query" string="true">pan</｜DSML｜parameter></｜DSML｜invoke>` y nada más.',
  ]) {
    for (const [label, pieces] of cuts(words)) {
      const { done, text, announced } = await read(provider(pieces))
      assert.equal(text, words, label)
      assert.equal(done.message.content, words, label)
      assert.equal(done.message.toolCalls, undefined, label)
      assert.deepEqual(announced, [], label)
      assert.equal(done.unread, undefined, label)
    }
  }
})

test('a reply that names a DSML tag in its words keeps them all, and asks for no call', async () => {
  for (const words of [
    'Lo raro que viste empezaba por `<｜DSML｜function_calls>`: el modelo escribió una llamada como texto. Ya está corregido.',
    'Lo raro que viste empezaba por <｜DSML｜function_calls> y seguía con la llamada. Ya está corregido.',
    '<｜DSML｜invoke name="notes_find"> es como empieza una llamada escrita.\nYa no sale.',
  ]) {
    for (const [label, pieces] of cuts(words)) {
      const { done, text } = await read(provider(pieces))
      assert.equal(text, words, label)
      assert.equal(done.message.content, words, label)
      assert.equal(done.message.toolCalls, undefined, label)
      assert.equal(done.unread, undefined, label)
    }
  }
  // A real call after the words is still read.
  const { done } = await read(provider([`Empezaba por \`<｜DSML｜function_calls>\`. Ahora te las busco.\n\n${QUOTED_DSML}`]))
  assert.deepEqual(args(done), [['notes_find', { query: 'pan' }]])
  assert.equal(done.message.content, 'Empezaba por `<｜DSML｜function_calls>`. Ahora te las busco.')
})

test('the indentation of a <tool_call> line that came in an earlier piece does not let its markup through to the screen', async () => {
  for (const pieces of [
    ['Voy.\n  ', '<tool_call>', '{"name":"notes_find","arguments":{"query":"pan"}}', '</tool_call>'],
    ['Voy.\n', ' ', ' <', 'tool_call>{"name":"notes_find","arguments":{"query":"pan"}}</tool_call>'],
  ]) {
    const { shown, done } = await read(provider(pieces))
    for (const piece of shown) assert.doesNotMatch(piece, /tool_call|notes_find/, JSON.stringify(pieces))
    assert.deepEqual(args(done), [['notes_find', { query: 'pan' }]])
    assert.equal(done.message.content, 'Voy.')
  }
  // Spaces that start a line of words are shown with them.
  const { text } = await read(provider(['Uno.\n  ', 'dos.']))
  assert.equal(text, 'Uno.\n  dos.')
})

test('calls the provider made itself are kept, and the ones read from the text come after them', async () => {
  const native = { id: 'call_native', name: 'notes_find', arguments: '{"query":"x"}' }
  const { done } = await read(provider(['<tool_call>{"name": "notes_find", "arguments": {"query": "y"}}</tool_call>'], { toolCalls: [native], finishReason: 'tool_calls' }))
  assert.deepEqual(args(done), [['notes_find', { query: 'x' }], ['notes_find', { query: 'y' }]])
  assert.equal(done.message.toolCalls![0], native)
})

test('what a provider replays word for word tells the reply as it now stands', async () => {
  const thinking = { type: 'thinking', thinking: 'pienso', signature: 'firma' }
  const { done } = await read(provider(['Voy.\n<tool_call>{"name": "notes_find", "arguments": {"query": "pan"}}</tool_call>'], {
    meta: { anthropic_content: [thinking, { type: 'text', text: 'Voy.\n<tool_call>{"name": "notes_find", "arguments": {"query": "pan"}}</tool_call>' }], other: 1 },
  }))
  const callId = done.message.toolCalls![0]!.id
  assert.deepEqual(done.message.meta, { anthropic_content: [thinking, { type: 'text', text: 'Voy.' }, { type: 'tool_use', id: callId, name: 'notes_find', input: { query: 'pan' } }], other: 1 })
  // Gemini's parts are rebuilt from the message instead.
  const gemini = await read(provider(['<tool_call>{"name": "notes_find", "arguments": {}}</tool_call>'], { meta: { gemini_parts: [{ text: 'x' }] } }))
  assert.equal(gemini.done.message.meta, undefined)
})

test('a DeepSeek-style stream through the OpenAI-compatible adapter: the calls run, the markup never shows', async (t) => {
  const pieces = ['Te lo busco.', '\n\n<｜｜', 'DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="notes_find">\n<｜｜DSML｜｜ parameter name="query" string="true">', 'pan</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>']
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const content of pieces) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  t.after(() => server.close())
  const req = { model: 'm', system: '', messages: [{ role: 'user' as const, content: 'hola' }], tools: TOOLS, reasoning: 'off' as const, cacheKey: 'k', userId: 'u' }
  const { text, done } = await read(openAICompatChat(req, { baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, extra: {} }, {}))
  assert.equal(text, 'Te lo busco.\n\n')
  assert.equal(done.message.content, 'Te lo busco.')
  assert.deepEqual(args(done), [['notes_find', { query: 'pan' }]])
  assert.equal(done.finishReason, 'tool_calls')
})
