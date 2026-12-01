// Usage: FARO_ADMIN_TOKEN=… node test/e2e-queue.ts — "Detener" stops only the current message; the next one still runs.
import WebSocket from 'ws'
const base = `http://127.0.0.1:${process.env.FARO_PORT ?? 47821}`
const T = process.env.FARO_ADMIN_TOKEN!
const h = { authorization: `Bearer ${T}`, 'content-type': 'application/json' }
const api = async (method: string, path: string, body?: unknown) => (await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined })).json()

const state = await api('GET', '/api/state')
const agent = state.agents.find((a: any) => a.role === 'main')
const conv = await api('POST', `/api/agents/${agent.id}/conversations`)
const ws = new WebSocket(base.replace('http', 'ws') + '/api/events')
await new Promise((r) => ws.on('open', r))
ws.send(JSON.stringify({ type: 'auth', token: T }))

const replies: string[] = []
let stopped = false
let finished = 0
const done = new Promise<void>((resolve) => {
  ws.on('message', async (raw) => {
    const e = JSON.parse(String(raw))
    if (e.conversationId !== conv.id && e.message?.conversationId !== conv.id) return
    if (e.type === 'message.delta' && e.kind === 'text' && !stopped) {
      stopped = true
      console.log('· first message is streaming; pressing Stop')
      console.log('· stop →', JSON.stringify(await api('POST', `/api/conversations/${conv.id}/stop`)))
    }
    if (e.type === 'message.created' && e.message.role === 'assistant') replies.push(e.message.content)
    if (e.type === 'run.finished') {
      finished++
      resolve()
    }
  })
})
const a = await api('POST', `/api/conversations/${conv.id}/messages`, { text: 'Escribe un poema largo, de unas cuarenta líneas, sobre los faros.' })
const b = await api('POST', `/api/conversations/${conv.id}/messages`, { text: 'Ahora responde solo con la palabra: listo' })
console.log('· first queued:', a.queued, '· second queued:', b.queued)
await done
await new Promise((r) => setTimeout(r, 500))
const last = replies.at(-1) ?? ''
const ok = b.queued === true && stopped && /listo/i.test(last) && finished === 1
console.log(`${ok ? '✔' : '✖'} Stop ended the poem; the queued message still ran → «${last.trim().slice(0, 60)}» (runs finished: ${finished})`)
ws.close()
process.exit(ok ? 0 : 1)
