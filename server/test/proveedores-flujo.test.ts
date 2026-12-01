import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'

/*
 * What a provider says inside a stream it already answered 200 to: an overload is the same transient trouble as an
 * HTTP 503 (B032), and a refusal is a reply, never a blank one (B033). A local server stands in for each API.
 */

const { anthropic } = await import('../src/providers/anthropic.ts')
const { gemini } = await import('../src/providers/gemini.ts')
const { chatgpt } = await import('../src/providers/chatgpt.ts')
const { openAICompatChat } = await import('../src/providers/openai-compat.ts')
const { refusedReply, streamBroke } = await import('../src/providers/types.ts')

import type { ChatRequest, StreamEvent } from '../src/providers/types.ts'

const req = (): ChatRequest => ({ model: 'm', system: '', messages: [{ role: 'user', content: 'hola' }], tools: [], reasoning: 'off', cacheKey: 'k', userId: 'u' })

/** A server that answers every request with these server-sent events (`event` set → an `event:` line too). */
async function sseServer(t: any, events: { event?: string; data: unknown }[]): Promise<string> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const e of events) res.write(`${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  t.after(() => server.close())
  return `http://127.0.0.1:${(server.address() as any).port}`
}

async function collect(gen: AsyncGenerator<StreamEvent>) {
  const out: StreamEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

const done = (events: StreamEvent[]) => events.at(-1) as Extract<StreamEvent, { type: 'done' }>

test('B032: an overload inside the stream carries a code the agent loop asks again for (Anthropic, Gemini, OpenAI-style)', async (t) => {
  const a = await sseServer(t, [{ data: { type: 'message_start', message: { usage: {} } } }, { data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }])
  await assert.rejects(collect(anthropic.chat(req(), { apiKey: 'K', baseUrl: a, extra: {} })), (e: any) => e.code === 'stream_busy' && e.retryable && streamBroke(e))
  const api = await sseServer(t, [{ data: { type: 'error', error: { type: 'api_error', message: 'Internal server error' } } }])
  await assert.rejects(collect(anthropic.chat(req(), { apiKey: 'K', baseUrl: api, extra: {} })), (e: any) => streamBroke(e))
  // What is the request's own fault is not retried.
  const bad = await sseServer(t, [{ data: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens' } } }])
  await assert.rejects(collect(anthropic.chat(req(), { apiKey: 'K', baseUrl: bad, extra: {} })), (e: any) => !streamBroke(e) && !e.retryable)

  const g = await sseServer(t, [{ data: { error: { code: 503, message: 'The model is overloaded', status: 'UNAVAILABLE' } } }])
  await assert.rejects(collect(gemini.chat(req(), { apiKey: 'K', baseUrl: g, extra: {} })), (e: any) => streamBroke(e) && e.status === 503)
  const gbad = await sseServer(t, [{ data: { error: { code: 400, message: 'bad', status: 'INVALID_ARGUMENT' } } }])
  await assert.rejects(collect(gemini.chat(req(), { apiKey: 'K', baseUrl: gbad, extra: {} })), (e: any) => !streamBroke(e))

  const o = await sseServer(t, [{ data: { error: { message: 'The server is overloaded', type: 'server_error', code: 'server_error' } } }])
  await assert.rejects(collect(openAICompatChat(req(), { baseUrl: o, extra: {} }, {})), (e: any) => streamBroke(e) && e.retryable)
  const quota = await sseServer(t, [{ data: { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } } }])
  await assert.rejects(collect(openAICompatChat(req(), { baseUrl: quota, extra: {} }, {})), (e: any) => !streamBroke(e) && !e.retryable && e.status === 'insufficient_quota')
})

test('B033: Anthropic stop_reason refusal with nothing said is a reply that says so, not a blank one; real words are kept', async (t) => {
  const blank = await sseServer(t, [
    { data: { type: 'message_start', message: { usage: { input_tokens: 10 } } } },
    { data: { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 0 } } },
    { data: { type: 'message_stop' } },
  ])
  const events = await collect(anthropic.chat(req(), { apiKey: 'K', baseUrl: blank, extra: {} }))
  assert.equal(done(events).finishReason, 'refusal')
  assert.equal(done(events).message.content, refusedReply())
  assert.deepEqual(events.filter((e) => e.type === 'text').map((e: any) => e.delta), [refusedReply()])
  // What is sent back next turn is not an empty assistant turn.
  assert.deepEqual((done(events).message.meta as any).anthropic_content, [{ type: 'text', text: refusedReply() }])
  const said = await sseServer(t, [
    { data: { type: 'message_start', message: { usage: {} } } },
    { data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'No puedo ayudar con eso.' } } },
    { data: { type: 'message_delta', delta: { stop_reason: 'refusal' } } },
  ])
  assert.equal(done(await collect(anthropic.chat(req(), { apiKey: 'K', baseUrl: said, extra: {} }))).message.content, 'No puedo ayudar con eso.')
})

test('B033: chat-completions delta.refusal is the reply, and a content_filter finish with nothing says so', async (t) => {
  const refusal = await sseServer(t, [{ data: { choices: [{ delta: { refusal: 'Lo siento, no puedo.' } }] } }, { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } }, { data: '[DONE]' }])
  assert.equal(done(await collect(openAICompatChat(req(), { baseUrl: refusal, extra: {} }, {}))).message.content, 'Lo siento, no puedo.')
  const filtered = await sseServer(t, [{ data: { choices: [{ delta: {}, finish_reason: 'content_filter' }] } }, { data: '[DONE]' }])
  const events = await collect(openAICompatChat(req(), { baseUrl: filtered, extra: {} }, {}))
  assert.equal(done(events).message.content, refusedReply())
  assert.ok(events.some((e) => e.type === 'text'), 'streamed too, so the chat shows it')
})

test('B033: a Responses refusal (its delta, its part, or a content_filter cut) is the reply', async (t) => {
  const real = globalThis.fetch
  const answer = (events: unknown[]) => {
    globalThis.fetch = (async () => new Response(events.map((e) => `event: ${(e as any).type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch
  }
  t.after(() => { globalThis.fetch = real })
  const cfg = { apiKey: 'at', baseUrl: 'https://api.openai.com/v1', extra: {} }
  answer([
    { type: 'response.refusal.delta', delta: 'No puedo ' },
    { type: 'response.refusal.delta', delta: 'ayudar.' },
    { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No puedo ayudar.' }] }], usage: { input_tokens: 5, output_tokens: 3 } } },
  ])
  assert.equal(done(await collect(chatgpt.chat(req(), cfg))).message.content, 'No puedo ayudar.')
  // Only the final item has it (no deltas).
  answer([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No puedo.' }] }], usage: {} } }])
  assert.equal(done(await collect(chatgpt.chat(req(), cfg))).message.content, 'No puedo.')
  answer([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' }, output: [], usage: {} } }])
  assert.equal(done(await collect(chatgpt.chat(req(), cfg))).message.content, refusedReply())
})

test('C145: empty provider refusals stream the selected language and retain it in provider history', async t => {
  const { setLanguage } = await import('../src/i18n/index.ts')
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real; setLanguage('es') })
  setLanguage('en')
  const a = await sseServer(t, [{ data: { type: 'message_start', message: { usage: {} } } }, { data: { type: 'message_delta', delta: { stop_reason: 'refusal' } } }])
  const anthropicEvents = await collect(anthropic.chat(req(), { apiKey: 'fake', baseUrl: a, extra: {} }))
  const o = await sseServer(t, [{ data: { choices: [{ delta: {}, finish_reason: 'content_filter' }] } }, { data: '[DONE]' }])
  const openaiEvents = await collect(openAICompatChat(req(), { baseUrl: o, extra: {} }, {}))
  globalThis.fetch = (async () => new Response(`data: ${JSON.stringify({ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' }, output: [], usage: {} } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch
  const chatgptEvents = await collect(chatgpt.chat(req(), { apiKey: 'fake', baseUrl: 'https://api.openai.com/v1', extra: {} }))
  for (const events of [anthropicEvents, openaiEvents, chatgptEvents]) {
    assert.match(done(events).message.content, /provider’s safety filter/)
    assert.ok(events.some(e => e.type === 'text' && /provider’s safety filter/.test(e.delta)))
  }
  assert.match(JSON.stringify(done(anthropicEvents).message.meta), /provider’s safety filter/)
})
