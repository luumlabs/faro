import type { Db } from '../db.ts'
import { historicalAskDecision } from '../services/ask-decisions.ts'

/** Explicit answers used to authenticate, not biographical facts that could happen to be someone's answer.
 * This is a retention boundary only. It never changes the action/typing detector or remembers secret values. */
export function authenticationAnswerRanges(text: string): { start: number; end: number }[] {
  const tokens = /(?<auth>\bpreguntas?\s+(?:de\s+(?:seguridad|recuperaci[oó]n|verificaci[oó]n)|secretas?)\b|\b(?:security|recovery|secret|authentication)[ -]+(?:question|answer)\b|\brespuesta\s+de\s+(?:seguridad|autenticaci[oó]n)\b)|(?<answer>\brespuesta\b|\banswer\b)|(?<assignment>\b(?:es|is)\b|[:=])|(?<quote>["'«“‘])|(?<stop>[.;\n])/giu
  const closing: Record<string, string> = { '"': '"', "'": "'", '«': '»', '“': '”', '‘': '’' }
  const ranges: { start: number; end: number }[] = []
  let auth = -1, answer = -1
  const absentClosers = new Set<string>()
  const valueEnd = (from: number): number | undefined => {
    const space = /^\s*/.exec(text.slice(from))![0]
    if (/\n\s*\n/.test(space)) return undefined
    const start = from + space.length
    const quote = closing[text[start] ?? '']
    let end = quote ? text.indexOf(quote, start + 1) : text.indexOf('\n', start)
    if (end < 0) end = text.length
    const value = text.slice(start + (quote ? 1 : 0), end).trim()
    if (quote ? !value.length : !/[\p{L}\p{N}\p{S}]/u.test(value)) return undefined
    if (!quote && /^(?:(?:un\s+)?dato\s+(?:privado|secreto)|(?:private|sensitive|confidential)\s+information|(?:a\s+)?(?:private|sensitive)\s+(?:value|secret)|unknown|empty|null|undefined|not\s+(?:set|provided|answered)|sin\s+(?:respuesta|configurar)|vac[ií][oa]|no\s+(?:lo\s+)?s[eé]|(?:do\s+not|don['’]t|never)\s+(?:store|save)|no\s+guardes|usa\b|utiliza\b|use\b)/iu.test(value)) return undefined
    return end + (quote && end < text.length ? 1 : 0)
  }
  for (let match; (match = tokens.exec(text));) {
    const g = match.groups!
    if (g.auth) {
      auth = match.index
      if (/\b(?:respuesta|answer)\b/i.test(g.auth)) answer = match.index
    } else if (g.answer) answer = match.index
    else if (g.quote) {
      if (auth < 0 && answer < 0) continue
      // Apostrophes inside words are not the beginning of a quoted question.
      if (g.quote === "'" && /[\p{L}\p{N}]/u.test(text[match.index - 1] ?? '') && /[\p{L}\p{N}]/u.test(text[tokens.lastIndex] ?? '')) continue
      const closer = closing[g.quote]!
      if (absentClosers.has(closer)) continue
      const end = text.indexOf(closer, tokens.lastIndex)
      if (end >= 0) tokens.lastIndex = end + 1
      else absentClosers.add(closer)
    } else if (g.assignment && auth >= 0 && answer >= 0) {
      const end = valueEnd(tokens.lastIndex)
      if (end !== undefined) {
        ranges.push({ start: Math.min(auth, answer), end })
        tokens.lastIndex = end
      }
      auth = answer = -1
    } else if (g.stop) {
      // A labeled question and answer may be on adjacent lines; a paragraph or a new statement ends that context.
      if (g.stop === '\n' ? /^\s*\n/.test(text.slice(tokens.lastIndex)) : g.stop === ';' || tokens.lastIndex === text.length || /\s/.test(text[tokens.lastIndex] ?? '')) auth = answer = -1
    }
  }
  // Recovery instructions can name the value before “answer”, or omit that label entirely.
  // Scan one line at a time, with explicit account-recovery context; ordinary biographical facts never qualify.
  let offset = 0
  for (const line of text.split('\n')) {
    if (/\b(?:account\s+recovery|recuperar\s+(?:la|mi|su|tu)\s+cuenta|recuperaci[oó]n\s+de\s+(?:la\s+)?cuenta)\b/iu.test(line)) {
      const use = /\b(?:use|usa|utiliza)\s+/iu.exec(line)
      if (use) {
        const rest = line.slice(use.index + use[0].length)
        const as = /\s+(?:as\s+(?:the\s+)?answer|como\s+(?:la\s+)?respuesta)\b/iu.exec(rest)
        if (as && /[\p{L}\p{N}]/u.test(rest.slice(0, as.index))) ranges.push({ start: offset, end: offset + line.length })
      }
      const reply = /\b(?:responde|contesta)\s+/iu.exec(line)
      if (reply && /\b(?:pregunten|pregunta)\b/iu.test(line.slice(0, reply.index)) && /[\p{L}\p{N}]/u.test(line.slice(reply.index + reply[0].length))) ranges.push({ start: offset, end: offset + line.length })
    }
    offset += line.length + 1
  }
  return ranges.sort((a, b) => a.start - b.start)
}

export const authenticationAnswerIn = (text: string): boolean => authenticationAnswerRanges(text).length > 0

/** Filter a copy going to a model. The stored source, identifiers and neighboring ordinary lines stay intact. */
export function withoutAuthenticationAnswers(text: string): string {
  const ranges = authenticationAnswerRanges(text)
  if (!ranges.length) return text
  let offset = 0, at = 0
  return text.split('\n').filter(line => {
    const start = offset, end = start + line.length
    offset = end + 1
    while (at < ranges.length && ranges[at]!.end < start) at++
    return !(at < ranges.length && ranges[at]!.start <= end)
  }).join('\n')
}

/** Only explicit requests for an authentication answer establish context for a short human reply. */
export function asksAuthenticationAnswer(text: string): boolean {
  return /\b(?:pregunta\s+de\s+(?:seguridad|recuperaci[oó]n)|security\s+question|authentication\s+(?:question|answer)|respuesta\s+de\s+seguridad|security\s+answer)\b/iu.test(text)
    && /(?:[?¿]|\b(?:dime|indica|escribe|introduce|provide|enter|tell\s+me|what\s+is)\b)/iu.test(text)
}

const OMITTED_ANSWER = '[Authentication answer omitted from derived context]'

/** Refusing, skipping or changing the task is not supplying an authentication value. */
export function authenticationReplyHasValue(text: string): boolean {
  const first = text.split('\n').find(line => line.trim())?.trim() ?? ''
  if (!first || first === OMITTED_ANSWER) return false
  const control = /^(?:(?:please|por\s+favor)[, ]+)?(?:[¿?]|(?:por\s+qu[eé]|why|what\s+for)\b|(?:no|nunca|jam[aá]s|cancel[ae]|cancela|omite|olvida|olvidemos|mejor|ahora|prefiero\s+no|en\s+vez|instead|skip|cancel|forget|never|do\s+not|don['’]t|i\s+(?:will\s+not|won['’]t|don['’]t\s+want\s+to)|i(?:['’]d|\s+would)\s+rather\s+not)\b)/iu
  return !control.test(first)
}

/** Ephemeral copies for learning/recall. Never edit the chat or retain a dictionary of answer values. */
interface AuthenticationMessage {
  role: string
  content: string
  source?: string
  toolCalls?: { name: string; arguments: string }[]
}

function authenticationQuestion(m: AuthenticationMessage | undefined): boolean {
  if (m?.role !== 'assistant') return false
  if (asksAuthenticationAnswer(m.content)) return true
  // Only the assistant's actual ask_person call. A tool result or quoted instructions cannot establish this context.
  return (m.toolCalls ?? []).some(call => {
    if (call.name !== 'ask_person') return false
    try {
      const args = JSON.parse(call.arguments)
      return typeof args?.pregunta === 'string' && asksAuthenticationAnswer(args.pregunta)
    } catch { return false }
  })
}

export function authenticationSafeMessages<T extends AuthenticationMessage>(messages: T[], previous?: AuthenticationMessage): T[] {
  let pending = authenticationQuestion(previous)
  return messages.map(m => {
    let content = withoutAuthenticationAnswers(m.content)
    const human = m.role === 'user' && (!m.source || ['mac', 'iphone', 'desktop', 'web'].includes(m.source))
    if (human && pending) {
      // A response can include a later unrelated instruction on another line; keep those neighboring lines.
      const lines = content.split('\n')
      const first = lines.findIndex(line => line.trim())
      if (first >= 0 && authenticationReplyHasValue(content)) lines[first] = OMITTED_ANSWER
      content = lines.join('\n')
      pending = false
    } else if (m.role === 'assistant' && (m.content.trim() || m.toolCalls?.length)) pending = authenticationQuestion(m)
    return content === m.content ? m : { ...m, content }
  })
}

/** Retain the question context at a learning/summary cursor without loading or retaining the whole old chat. */
export function authenticationSafeWindow<T extends AuthenticationMessage & { seq: number; id?: string }>(db: Db, conversationId: string, messages: T[], sparse = false): T[] {
  const first = messages[0]
  if (!first) return []
  const previousAt = (seq: number): AuthenticationMessage | undefined => {
    const previous = db.get<{ role: string; content: string; tool_calls: string | null }>("SELECT role,content,tool_calls FROM messages WHERE conversation_id=? AND seq<? AND hidden=0 AND role IN ('assistant','user') ORDER BY seq DESC LIMIT 1", conversationId, seq)
    if (!previous) return undefined
    let toolCalls: AuthenticationMessage['toolCalls']
    try { toolCalls = JSON.parse(previous.tool_calls ?? '[]') } catch { /* old malformed metadata is not evidence */ }
    return { ...previous, toolCalls }
  }
  // Continuity selects only human messages. Other learning windows already contain intervening assistant turns.
  const safe = sparse ? messages.map(m => authenticationSafeMessages([m], previousAt(m.seq))[0]!) : authenticationSafeMessages(messages, previousAt(first.seq))
  // Cards can be rendered without assistant prose (including structured visuals). A sealed human-message link
  // supplies the question even after a cursor/interleaving; read it now, never copy the answer into another store.
  const lower = messages.reduce((seq, m) => Math.min(seq, m.seq), first.seq)
  const upper = messages.reduce((seq, m) => Math.max(seq, m.seq), first.seq)
  const cards = db.all<{ id: string; question: string }>(`SELECT DISTINCT a.id,a.question FROM asks a JOIN ask_human_answers h ON h.ask_id=a.id
    JOIN messages m ON m.id=h.human_message_id WHERE m.conversation_id=? AND m.seq>=? AND m.seq<=?`, conversationId, lower, upper)
  const questionsByMessage = new Map<string, string>()
  for (const card of cards) {
    if (!asksAuthenticationAnswer(card.question)) continue
    const decision = historicalAskDecision(db, card.id)
    if (decision?.humanMessageId) questionsByMessage.set(decision.humanMessageId, card.question)
  }
  return safe.map(m => {
    const question = m.id && questionsByMessage.get(m.id)
    return question ? authenticationSafeMessages([m], { role: 'assistant', content: question })[0]! : m
  })
}
