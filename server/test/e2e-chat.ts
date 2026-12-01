// Usage: node test/e2e-chat.ts "<message>" [agentName]  — talks to a running dev server, auto-approves non-money actions.
import WebSocket from 'ws'
const base = `http://127.0.0.1:${process.env.FARO_PORT ?? 47821}`
const tokenValue = process.env.FARO_ADMIN_TOKEN!
const h = { authorization: `Bearer ${tokenValue}`, 'content-type': 'application/json' }
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json()
  if (!r.ok) throw new Error(`${r.status} ${JSON.stringify(j)}`)
  return j
}
const [text, agentName] = process.argv.slice(2)
const state = await api('GET', '/api/state')
const agent = agentName ? state.agents.find((a: any) => a.name === agentName) : state.agents.find((a: any) => a.role === 'main')
const conv = await api('GET', `/api/agents/${agent.id}/current`)
const ws = new WebSocket(base.replace('http', 'ws') + '/api/events')
await new Promise((r) => ws.on('open', r))
ws.send(JSON.stringify({ type: 'auth', token: tokenValue }))
let out = ''
const done = new Promise<void>((resolve) => {
  ws.on('message', async (raw) => {
    const e = JSON.parse(String(raw))
    if (e.conversationId && e.conversationId !== conv.id && e.type !== 'approval.created') return
    if (e.type === 'message.delta' && e.kind === 'text') { out += e.delta; process.stdout.write(e.delta) }
    if (e.type === 'message.delta' && e.kind === 'tool_call') process.stdout.write(`\n  ⚙ ${e.delta}\n`)
    if (e.type === 'message.created' && e.message.role === 'tool') console.log(`  ↳ ${e.message.toolName}: ${e.message.content.slice(0, 160).replace(/\n/g, ' ')}`)
    if (e.type === 'message.created' && e.message.role === 'assistant' && e.message.usage) { const u = e.message.usage; console.log(`\n  [usage in=${u.input} cached=${u.cachedInput} out=${u.output}${u.costUsd ? ` $${u.costUsd.toFixed(5)}` : ''}]`) }
    if (e.type === 'approval.created') {
      console.log(`\n  🔐 approval tier ${e.approval.tier}: ${e.approval.title}`)
      const decision = process.env.DECIDE ?? (e.approval.tier >= 3 ? 'deny' : 'approve')
      const strong: Record<string, string> = e.approval.tier >= 3 && process.env.FARO_STRONG_TOKEN ? { 'x-faro-strong': process.env.FARO_STRONG_TOKEN } : {}
      await fetch(base + `/api/approvals/${e.approval.id}/decide`, { method: 'POST', headers: { ...h, ...strong }, body: JSON.stringify({ decision }) }).then(async (r) => { if (!r.ok) throw new Error(await r.text()) }).then(() => console.log(`  → ${decision}`)).catch((err) => console.log('  decide error', err.message))
    }
    if (e.type === 'run.finished' && e.conversationId === conv.id) { if (e.error) console.log('\nERROR', e.error); resolve() }
  })
})
await api('POST', `/api/conversations/${conv.id}/messages`, { text })
await done
ws.close()
console.log('\n---')
