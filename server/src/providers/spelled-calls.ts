import { id } from '../util.ts'
import type { ChatMessage, ChatRequest, StreamEvent, ToolCall } from './types.ts'

/*
 * Tool calls a model wrote into its reply as text instead of making them (DeepSeek does it, on its own API and through
 * gateways, and other open models too): her chat showed the markup and nothing ran. Every provider's stream goes through
 * here (providers/service.ts): a call written in one of these forms becomes a real one, of the same shape as the native
 * ones and with a fresh id, and its markup leaves the text — while it streams too, so it never reaches her screen even
 * for a moment.
 *  - DeepSeek's DSML: «<｜DSML｜function_calls>» (or «calls»), «<｜DSML｜invoke name="…">» and
 *    «<｜DSML｜parameter name="…" string="true|false">value</｜DSML｜parameter>», with the bar wide or plain, once or
 *    twice. string="true" is the value as it is; string="false", a JSON value. Read wherever it is written, with
 *    another of its tags after the opening one: a reply that names a tag in its words («empezaba por
 *    <｜DSML｜function_calls>») keeps them.
 *  - «<tool_call>{"name": …, "arguments": {…}}</tool_call>» (Qwen, Hermes and others): only at the start of a line, with
 *    JSON after it.
 * Neither inside what the reply quotes (a code block, fenced or indented, a blockquote or code within a line): explaining
 * the markup she saw, or what a page or an email said, quotes it, and a quote calls nothing.
 * Markup that cannot be read is never shown either: it leaves the text, and the reply says how many such calls it had
 * (`unread` on its done event), so the agent loop asks the model to make them again (agents/runtime.ts). A name that is
 * no tool goes on as any call does, and is refused as unknown.
 */

/** A call read from the text, before it has its id. */
interface Spelled {
  name: string
  arguments: string
}

interface Scan {
  /** The text around the markup, in pieces: one more than the blocks taken out. */
  parts: string[]
  calls: Spelled[]
  /** Blocks of markup that meant to call something and could not be read. */
  unread: number
  /** Blocks of markup taken out of the text. */
  blocks: number
  /** Where the scan stopped: the end, or (mid-stream) where something that may be markup starts. */
  stop: number
}

type Kind = 'dsml' | 'tool_call' | 'hold'

const DSML_START = /<\/?[｜|]+\s*DSML\s*[｜|]+/g
const DSML_TAG = '<(\\/?)[｜|]+\\s*DSML\\s*[｜|]+\\s*([A-Za-z_]+)([^<>]*)>'
/** The end of a text that may still become the start of a DSML tag. */
const DSML_PARTIAL = /<\/?(?:[｜|]+(?:\s*D(?:S(?:M(?:L\s*)?)?)?)?)?$/
const DSML_PARTIAL_WHOLE = new RegExp(`^${DSML_PARTIAL.source}`)
/** Up to three spaces before it: four, or a tab, make the line a code block. */
const TOOL_CALL_OPEN = /^ {0,3}<tool_call>/gm
const TOOL_CALL_CLOSE = '</tool_call>'
const FENCE = /^[ \t]*(?:```|~~~)/gm

const dsmlClose = (tag: string) => new RegExp(`<\\/[｜|]+\\s*DSML\\s*[｜|]+\\s*${tag}\\s*>`, 'g')

/** Whether a position is inside a fenced code block. */
function fenced(raw: string, at: number): boolean {
  let n = 0
  FENCE.lastIndex = 0
  for (let m; (m = FENCE.exec(raw)) && m.index < at; ) n++
  return n % 2 === 1
}

/** Whether a position is inside what the reply quotes: a code block (fenced or indented), a blockquote, code in a line. */
function quoted(raw: string, at: number): boolean {
  const before = raw.slice(raw.lastIndexOf('\n', at - 1) + 1, at)
  if (/^(?: {4}|\t)/.test(before) || /^ {0,3}>/.test(before)) return true
  // A run of backticks opens code in the line, and the next run as long closes it.
  let open = 0
  for (const run of before.matchAll(/`+/g)) open = !open ? run[0].length : run[0].length === open ? 0 : open
  return open > 0 || fenced(raw, at)
}

/**
 * Whether the DSML tag at `at` starts markup: a closing tag (taken out alone), a parameter, or an opening tag with
 * another tag after it ('hold' mid-stream while what follows is not there yet). Otherwise its words name it.
 */
function dsmlAt(raw: string, at: number, final: boolean): Kind | undefined {
  const tag = new RegExp(DSML_TAG, 'y')
  tag.lastIndex = at
  const open = tag.exec(raw)
  if (!open || open[1] || open[2] === 'parameter') return 'dsml'
  let j = at + open[0].length
  while (j < raw.length && /\s/.test(raw[j]!)) j++
  const next = new RegExp(DSML_START.source, 'y')
  next.lastIndex = j
  if (next.test(raw)) return 'dsml'
  // Cut right after it: the end of a reply the output limit stopped is markup still open.
  if (j === raw.length || DSML_PARTIAL_WHOLE.test(raw.slice(j))) return final ? 'dsml' : 'hold'
  return undefined
}

/** Where the next markup starts at or after `from`; mid-stream, also where something that may still become it starts. */
function nextStart(raw: string, from: number, final: boolean): { at: number; kind: Kind } | undefined {
  const found: { at: number; kind: Kind }[] = []
  let dsml: RegExpExecArray | null = null
  DSML_START.lastIndex = from
  for (let m; (m = DSML_START.exec(raw)); ) {
    const kind = quoted(raw, m.index) ? undefined : dsmlAt(raw, m.index, final)
    if (!kind) continue
    dsml = m
    found.push({ at: m.index, kind })
    break
  }
  TOOL_CALL_OPEN.lastIndex = from
  for (let m; (m = TOOL_CALL_OPEN.exec(raw)) && (!dsml || m.index < dsml.index); ) {
    if (fenced(raw, m.index)) continue
    let j = m.index + m[0].length
    while (j < raw.length && /\s/.test(raw[j]!)) j++
    if (j === raw.length) {
      if (!final) found.push({ at: m.index, kind: 'hold' })
      break
    }
    if (raw[j] === '{' || raw[j] === '[') {
      found.push({ at: m.index, kind: 'tool_call' })
      break
    }
  }
  if (!final) {
    const tail = Math.max(from, raw.length - 40)
    const partial = DSML_PARTIAL.exec(raw.slice(tail))
    if (partial) found.push({ at: tail + partial.index, kind: 'hold' })
    // A line that so far is its indentation, or that and the start of «<tool_call>», may still become a call.
    const line = raw.lastIndexOf('\n') + 1
    if (line >= from) {
      const opening = /^ {0,3}(<[a-z_]*)?$/.exec(raw.slice(line))
      if (opening && '<tool_call>'.startsWith(opening[1] ?? '') && !fenced(raw, line)) found.push({ at: line, kind: 'hold' })
    }
  }
  return found.sort((a, b) => a.at - b.at)[0]
}

/** Where a block of markup that starts at `at` ends; undefined while it is still open. */
function blockEnd(raw: string, at: number, kind: 'dsml' | 'tool_call'): { at: number; stray?: boolean } | undefined {
  if (kind === 'tool_call') {
    const close = raw.indexOf(TOOL_CALL_CLOSE, at)
    return close < 0 ? undefined : { at: close + TOOL_CALL_CLOSE.length }
  }
  const tag = new RegExp(DSML_TAG, 'y')
  tag.lastIndex = at
  const open = tag.exec(raw)
  if (!open) return undefined
  // A closing tag with nothing open: only itself goes.
  if (open[1]) return { at: at + open[0].length, stray: true }
  const close = dsmlClose(open[2]!)
  close.lastIndex = at + open[0].length
  const end = close.exec(raw)
  return end ? { at: end.index + end[0].length } : undefined
}

function attr(attrs: string, key: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs)
  return m ? (m[1] ?? m[2]) : undefined
}

function value(raw: string, string: string | undefined): unknown {
  if (string === 'true') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function readDsml(block: string): { calls: Spelled[]; unread: number } {
  const calls: Spelled[] = []
  let unread = 0
  let invoke: { name: string; args: Record<string, unknown>; broken: boolean } | undefined
  const tag = new RegExp(DSML_TAG, 'g')
  for (let m; (m = tag.exec(block)); ) {
    const [, closing, name, attrs = ''] = m
    if (name === 'invoke' && !closing) {
      if (invoke) unread++
      const tool = attr(attrs, 'name')
      invoke = { name: tool ?? '', args: {}, broken: !tool }
    } else if (name === 'invoke') {
      if (invoke && !invoke.broken) calls.push({ name: invoke.name, arguments: JSON.stringify(invoke.args) })
      else unread++
      invoke = undefined
    } else if (name === 'parameter' && !closing) {
      const close = dsmlClose('parameter')
      close.lastIndex = tag.lastIndex
      const end = close.exec(block)
      const key = attr(attrs, 'name')
      if (invoke && key && end) invoke.args[key] = value(block.slice(tag.lastIndex, end.index), attr(attrs, 'string'))
      else if (invoke) invoke.broken = true
      else unread++
      if (!end) break
      tag.lastIndex = end.index + end[0].length
    }
    // The wrapper («calls», «function_calls»…) says nothing more.
  }
  if (invoke) unread++
  if (!calls.length && !unread) unread++
  return { calls, unread }
}

function readToolCall(block: string): { calls: Spelled[]; unread: number } {
  const inner = block.replace(/^[ \t]*<tool_call>/, '').replace(/<\/tool_call>$/, '')
  let parsed: any
  try {
    parsed = JSON.parse(inner)
  } catch {
    return { calls: [], unread: 1 }
  }
  const calls: Spelled[] = []
  let unread = 0
  for (const c of Array.isArray(parsed) ? parsed : [parsed]) {
    const fn = c?.function && typeof c.function === 'object' ? c.function : c
    if (typeof fn?.name !== 'string' || !fn.name) {
      unread++
      continue
    }
    const args = fn.arguments ?? fn.parameters ?? {}
    calls.push({ name: fn.name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
  }
  if (!calls.length && !unread) unread++
  return { calls, unread }
}

/**
 * The text from `from` on, with its markup read and taken out. `final`: the reply is complete, so markup still open
 * is read as far as it goes; mid-stream, the scan stops where something that may be markup starts.
 */
function scan(raw: string, final: boolean, from = 0): Scan {
  const out: Scan = { parts: [''], calls: [], unread: 0, blocks: 0, stop: raw.length }
  let i = from
  for (;;) {
    const start = nextStart(raw, i, final)
    out.parts[out.parts.length - 1] += raw.slice(i, start?.at ?? raw.length)
    if (!start) return out
    if (start.kind === 'hold') {
      out.stop = start.at
      return out
    }
    const end = blockEnd(raw, start.at, start.kind)
    if (!end && !final) {
      out.stop = start.at
      return out
    }
    if (!end?.stray) {
      const block = raw.slice(start.at, end?.at ?? raw.length)
      const read = start.kind === 'dsml' ? readDsml(block) : readToolCall(block)
      out.calls.push(...read.calls)
      out.unread += read.unread
    }
    out.blocks++
    out.parts.push('')
    if (!end) return out
    i = end.at
  }
}

/** The text of a reply its markup was taken out of: the pieces around it, each trimmed, a paragraph apart. */
const joined = (parts: string[]) => parts.map((p) => p.trim()).filter(Boolean).join('\n\n')

function argsObject(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

/**
 * The provider's own record of the reply, which some replay word for word (Anthropic's blocks, Gemini's parts), told as
 * the message now stands: without the markup and with the calls read from it. Otherwise the next request would carry
 * the markup back, and results for calls the provider never saw.
 */
function replayable(meta: ChatMessage['meta'], content: string, read: ToolCall[]): ChatMessage['meta'] {
  if (!meta) return meta
  const next = { ...meta }
  if (Array.isArray(next.anthropic_content)) {
    const blocks = (next.anthropic_content as any[]).filter((b) => b?.type !== 'text')
    // Thinking first, as the API asks; then the words; then the calls.
    const at = blocks.findIndex((b) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking')
    if (content) blocks.splice(at < 0 ? blocks.length : at, 0, { type: 'text', text: content })
    for (const c of read) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: argsObject(c.arguments) })
    next.anthropic_content = blocks
  }
  // Gemini's parts carry signatures for what it wrote: the reply is rebuilt from the message instead (gemini.ts).
  delete next.gemini_parts
  return Object.keys(next).length ? next : undefined
}

/**
 * A provider's stream with the calls its model wrote as text read into real ones (see above). Without tools in the
 * request, the markup only leaves the text: there is nothing it could call.
 */
export async function* readingSpelledCalls(events: AsyncIterable<StreamEvent>, req: Pick<ChatRequest, 'tools'>): AsyncGenerator<StreamEvent> {
  const calling = (req.tools?.length ?? 0) > 0
  // The text streamed so far, where its scan goes on from, what of it was shown, and the ids given to calls read in it.
  let raw = ''
  let from = 0
  let shown = ''
  const ids: string[] = []
  for await (const ev of events) {
    if (ev.type === 'text') {
      raw += ev.delta
      const s = scan(raw, false, from)
      const text = s.parts.join('')
      if (text) {
        shown += text
        yield { type: 'text', delta: text }
      }
      if (calling) {
        for (const c of s.calls) {
          const callId = id('call')
          ids.push(callId)
          yield { type: 'tool_call', id: callId, name: c.name }
        }
      }
      from = s.stop
      continue
    }
    if (ev.type !== 'done') {
      yield ev
      continue
    }
    const s = scan(ev.message.content, true)
    // What was held back at the end and turned out to be words (a «<» the reply ended on) is shown before it closes.
    const visible = s.parts.join('')
    if (raw && visible.length > shown.length && visible.startsWith(shown)) yield { type: 'text', delta: visible.slice(shown.length) }
    if (!s.blocks) {
      yield ev
      continue
    }
    const read: ToolCall[] = calling ? s.calls.map((c, k) => ({ id: ids[k] ?? id('call'), name: c.name, arguments: c.arguments })) : []
    for (const c of read.slice(ids.length)) yield { type: 'tool_call', id: c.id, name: c.name }
    const content = joined(s.parts)
    const toolCalls = [...(ev.message.toolCalls ?? []), ...read]
    yield {
      ...ev,
      finishReason: read.length && ev.finishReason === 'stop' ? 'tool_calls' : ev.finishReason,
      message: { ...ev.message, content, toolCalls: toolCalls.length ? toolCalls : undefined, meta: replayable(ev.message.meta, content, read) },
      ...(calling && s.unread ? { unread: s.unread } : {}),
    }
  }
}
