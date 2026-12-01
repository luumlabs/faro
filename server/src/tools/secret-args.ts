import type { ChatMessage } from '../providers/types.ts'
import { parseToolArgs } from './args.ts'
import type { Tool } from './types.ts'

/*
 * A tool's secret arguments (Tool.secretArgs) never reach the history. The model's reply is stored after this pass:
 * the call's own arguments, and the copies a provider keeps to replay it word for word (Anthropic's `tool_use`
 * blocks, Gemini's `functionCall` parts), hold the mask in place of the value; so do the reply's words and reasoning,
 * should the model have repeated it there. Signed reasoning blocks cannot be edited and are left as they came.
 */

/** A secret as the history keeps it: its prefix when it has one, and its last four characters («gsk_…z37Q»). */
export function maskSecret(value: string): string {
  const prefix = /^[A-Za-z]{2,6}[_-]/.exec(value)?.[0] ?? ''
  return `${prefix}…${value.length >= 12 ? value.slice(-4) : ''}`
}

type SecretTool = Pick<Tool, 'name' | 'secretArgs'>

/** The secret values a call carries, by argument. Arguments that cannot be read are all taken as secret. */
function secretsOf(tool: SecretTool | undefined, raw: string): { args?: Record<string, unknown>; found: Map<string, string> } | undefined {
  if (!tool?.secretArgs?.length) return undefined
  const parsed = parseToolArgs(raw)
  if ('error' in parsed) return { found: new Map() }
  const found = new Map<string, string>()
  for (const name of tool.secretArgs) {
    const value = parsed.args[name]
    if (typeof value === 'string' && value) found.set(name, value)
  }
  return { args: parsed.args, found }
}

/** Whether a call's arguments carry one of its tool's secrets. */
export function carriesSecret(tool: SecretTool, args: Record<string, unknown>): boolean {
  return !!tool.secretArgs?.some((name) => typeof args[name] === 'string' && args[name])
}

/** The reply as it is stored: every secret argument of its calls, and any repeat of one in its words, masked. */
export function withoutSecretArgs(message: ChatMessage, tools: SecretTool[]): ChatMessage {
  const masks = new Map<string, string>()
  const byCall = new Map<string, Map<string, string>>()
  const toolCalls = message.toolCalls?.map((call) => {
    const secrets = secretsOf(tools.find((t) => t.name === call.name), call.arguments)
    if (!secrets) return call
    // Arguments that are not JSON cannot be told apart: nothing of them is kept.
    if (!secrets.args) return { ...call, arguments: '{}' }
    if (!secrets.found.size) return call
    byCall.set(call.id, secrets.found)
    for (const value of secrets.found.values()) masks.set(value, maskSecret(value))
    return { ...call, arguments: JSON.stringify({ ...secrets.args, ...Object.fromEntries([...secrets.found].map(([name, value]) => [name, masks.get(value)])) }) }
  })
  if (toolCalls?.every((call, i) => call === message.toolCalls![i]) ?? true) return message
  const clean = (text: string | undefined) => (text === undefined ? text : [...masks].reduce((t, [value, mask]) => t.split(value).join(mask), text))
  const masked = (id: unknown, args: unknown) => {
    const found = byCall.get(String(id))
    return found && args && typeof args === 'object' ? { ...args, ...Object.fromEntries([...found].map(([name, value]) => [name, masks.get(value)])) } : args
  }
  const meta = message.meta && { ...message.meta }
  if (Array.isArray(meta?.anthropic_content)) meta.anthropic_content = meta.anthropic_content.map((b: any) => (b?.type === 'tool_use' ? { ...b, input: masked(b.id, b.input) } : b?.type === 'text' ? { ...b, text: clean(b.text) } : b))
  if (Array.isArray(meta?.gemini_parts)) {
    meta.gemini_parts = meta.gemini_parts.map((p: any) =>
      p?.functionCall
        ? { ...p, functionCall: { ...p.functionCall, args: masked(p._id, p.functionCall.args) } }
        : typeof p?.text === 'string' && !p.thoughtSignature
          ? { ...p, text: clean(p.text) }
          : p,
    )
  }
  return { ...message, content: clean(message.content) ?? '', reasoning: clean(message.reasoning), toolCalls, meta }
}
