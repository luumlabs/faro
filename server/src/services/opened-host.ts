import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'

/** The two historical messages which establish an exact host, never a redirect's destination. */
export interface OpenedHost { callSeq: number; resultSeq: number; callId: string }
const hostKey = (host: string) => host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '')

function callsFor(text: unknown, host: string): string[] {
  try {
    const calls = JSON.parse(String(text))
    if (!Array.isArray(calls)) return []
    return calls.flatMap(c => {
      const f = c?.function ?? c
      if (f?.name !== 'browser_open') return []
      try {
        const args = typeof f.arguments === 'string' ? JSON.parse(f.arguments) : f.arguments
        const url = new URL(String(args?.url ?? ''))
        return /^https?:$/.test(url.protocol) && hostKey(url.hostname) === host ? [String(c?.id ?? '')] : []
      } catch { return [] }
    })
  } catch { return [] }
}

/** Cold history reads run in a worker. Nothing is capped or discarded, including sites older than herHosts. */
export function findOpenedHost(raw: DatabaseSync, host: string, except: string): OpenedHost | undefined {
  const rows = raw.prepare(`SELECT m.seq, m.tool_calls AS calls, m.conversation_id AS conv
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE m.role = 'assistant' AND m.tool_calls LIKE '%browser_open%' AND m.conversation_id != ?
    AND (c.tainted = 0 OR (c.tainted_from_seq > 0 AND m.seq < c.tainted_from_seq))`).iterate(except)
  const result = raw.prepare(`SELECT seq FROM messages WHERE conversation_id = ? AND role = 'tool'
    AND tool_call_id = ? AND content NOT LIKE 'Error%' LIMIT 1`)
  for (const r of rows) {
    for (const callId of callsFor(r.calls, host)) {
      const found = result.get(r.conv!, callId)
      if (found) return { callSeq: Number(r.seq), resultSeq: Number(found.seq), callId }
    }
  }
}

/** A worker's snapshot cannot authorize an opening that was edited, erased or tainted while it was reading. */
export function stillOpenedHost(raw: DatabaseSync, proof: OpenedHost, host: string, except: string): boolean {
  const row = raw.prepare(`SELECT m.tool_calls AS calls, m.conversation_id AS conv FROM messages m
    JOIN conversations c ON c.id = m.conversation_id WHERE m.seq = ? AND m.role = 'assistant'
    AND m.conversation_id != ? AND (c.tainted = 0 OR (c.tainted_from_seq > 0 AND m.seq < c.tainted_from_seq))`).get(proof.callSeq, except)
  if (!row || !callsFor(row.calls, host).includes(proof.callId)) return false
  return !!raw.prepare(`SELECT 1 FROM messages WHERE seq = ? AND conversation_id = ? AND role = 'tool'
    AND tool_call_id = ? AND content NOT LIKE 'Error%'`).get(proof.resultSeq, row.conv!, proof.callId)
}

if (!isMainThread && workerData?.openedHost) {
  let raw: DatabaseSync | undefined
  try {
    raw = new DatabaseSync(workerData.file, { readOnly: true })
    raw.exec('BEGIN')
    const proof = findOpenedHost(raw, workerData.host, workerData.except)
    parentPort!.postMessage({ proof })
  } catch {
    parentPort!.postMessage({ failed: true })
  } finally { raw?.close() }
}
