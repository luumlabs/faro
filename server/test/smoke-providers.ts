import { providerById } from '../src/providers/catalog.ts'
import type { ChatMessage, ChatRequest } from '../src/providers/types.ts'

const [providerId, model, reasoning = 'high'] = process.argv.slice(2)
const provider = providerById(providerId!)!
// The key comes from <PROVIDER>_API_KEY (DEEPSEEK_API_KEY, VENICE_API_KEY, OPENROUTER_API_KEY, OPENCODE_API_KEY, XAI_API_KEY…).
const cfg = { apiKey: process.env[`${providerId!.toUpperCase()}_API_KEY`], baseUrl: provider.defaultBaseUrl, extra: {} }
const tools = [{ name: 'get_weather', description: 'Get current weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
// Past every provider's minimum cacheable prefix (4096 tokens on Gemini and some Claude models), so a hit can show.
const system = 'You are a terse assistant. Long stable prefix for caching: ' + 'Faro keeps prompts byte-stable. '.repeat(1200)
const messages: ChatMessage[] = [{ role: 'user', content: 'What is the weather in Lima? Use the tool, then answer in one short sentence.' }]

async function turn() {
  const req: ChatRequest = { model: model!, system, messages, tools, reasoning: reasoning as any, cacheKey: 'conv_test', userId: 'faro_test', onRetry: (e) => console.log('retry', e) }
  let text = ''
  for await (const ev of provider.chat(req, cfg)) {
    if (ev.type === 'text') text += ev.delta
    if (ev.type === 'done') {
      console.log(JSON.stringify({ finish: ev.finishReason, text: ev.message.content.slice(0, 120), reasoningChars: ev.message.reasoning?.length ?? 0, tools: ev.message.toolCalls?.map((c) => c.name + c.arguments), meta: Object.keys(ev.message.meta ?? {}), usage: ev.usage }))
      return ev.message
    }
  }
  throw new Error('no done')
}

const first = await turn()
messages.push(first)
for (const c of first.toolCalls ?? []) messages.push({ role: 'tool', toolCallId: c.id, toolName: c.name, content: JSON.stringify({ city: 'Lima', tempC: 19, sky: 'nublado' }) })
const second = await turn()
messages.push(second, { role: 'user', content: 'And in Madrid? Use the tool again.' })
const third = await turn()
