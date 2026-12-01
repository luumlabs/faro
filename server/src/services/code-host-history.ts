import { Worker } from 'node:worker_threads'
import { findOpenedHost, stillOpenedHost, type OpenedHost } from './opened-host.ts'

const READER = new URL(import.meta.url.endsWith('.ts') ? './opened-host.ts' : './opened-host.js', import.meta.url)
// Only the most recent lookup is memoized: describe/run commonly ask the same question. Eviction only means
// searching again, never losing an authorized site or retaining an ever-growing list of destinations/chats.
let kept = new WeakMap<object, { key: string; proof?: OpenedHost; revision: string; edits: number }>()
export function forgetCodeHostHistory() { kept = new WeakMap() }

function revision(db: any): string {
  return `${db.get('SELECT total_changes() AS n')?.n}:${db.get('PRAGMA data_version')?.data_version}:${db.messageEdits ?? 0}`
}

function read(file: string, host: string, except: string, signal?: AbortSignal): Promise<OpenedHost | undefined> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const worker = new Worker(READER, { workerData: { openedHost: true, file, host, except } })
    let done = false
    const end = (act: () => void) => {
      if (done) return
      done = true
      signal?.removeEventListener('abort', cancel)
      void worker.terminate()
      act()
    }
    const cancel = () => end(() => reject(signal?.reason ?? new Error('cancelled')))
    signal?.addEventListener('abort', cancel, { once: true })
    worker.once('message', (m: { proof?: OpenedHost; failed?: boolean }) => end(() => m.failed ? reject(new Error('history unavailable')) : resolve(m.proof)))
    worker.once('error', e => end(() => reject(e)))
    worker.once('exit', () => end(() => reject(new Error('history reader ended'))))
  })
}

/** Only the history search leaves the server thread. Cache hits recheck two indexed rows, including current taint. */
export async function openedCodeHost(db: any, host: string, except: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  const raw = db.raw
  // Lightweight stand-ins have no database, while an in-memory database or a synchronous transaction cannot be
  // opened by another connection. Production tool checks happen outside transactions on Faro's on-disk database.
  if (!raw) return false
  try {
    const file = db.get("SELECT file FROM pragma_database_list WHERE name = 'main'")?.file
    if (!file || raw.isTransaction) return !!findOpenedHost(raw, host, except)
    const key = JSON.stringify([host, except])
    let before = revision(db)
    // Capture this generation: a concurrent privacy cleanup replaces it, so an older reader cannot refill it.
    const cache = kept, hit = cache.get(db), edits = db.messageEdits ?? 0
    if (hit?.key === key && hit.edits === edits) {
      if (hit.proof && stillOpenedHost(raw, hit.proof, host, except)) return true
      if (!hit.proof && hit.revision === before) return false
    }
    cache.delete(db)
    for (;;) {
      const proof = await read(file, host, except, signal)
      signal?.throwIfAborted()
      // Do not retain a negative snapshot across intervening writes. A positive one is always checked against the
      // live rows, even after unrelated settings/messages changed, so those writes never force another full scan.
      const after = revision(db)
      if (proof) {
        if (stillOpenedHost(raw, proof, host, except)) {
          cache.set(db, { key, proof, revision: after, edits: db.messageEdits ?? 0 })
          return true
        }
        // That opening was revoked while the snapshot was being read. Another opening of the same host may
        // still authorize it: look again rather than treating the obsolete proof as an absent history.
        before = after
        continue
      }
      if (before === after) cache.set(db, { key, revision: after, edits: db.messageEdits ?? 0 })
      return false
    }
  } catch {
    signal?.throwIfAborted()
    return false
  }
}
