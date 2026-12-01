import { parentPort, workerData } from 'node:worker_threads'
import { decodeText, sheetText, tidy } from './attachment-parse.ts'

/*
 * The worker thread that reads one attached document with Faro's own readers (services/attachment-parse.ts), so
 * that no file, however it was made, holds the server's thread: the server waits for its answer with a time limit
 * and a memory ceiling, and stops the thread when either is passed (services/attachment-text.ts readOffThread).
 *
 * One file per thread: it gets the bytes and the kind in `workerData`, posts the text (or why not) and ends.
 */

interface Job {
  kind: 'text' | 'web' | 'xlsx'
  data: Uint8Array
}

async function read(job: Job): Promise<string> {
  const data = Buffer.from(job.data.buffer, job.data.byteOffset, job.data.byteLength)
  if (job.kind === 'xlsx') return tidy(sheetText(data))
  if (job.kind === 'text') return tidy(decodeText(data))
  // Loaded only for a saved page: the linear-time HTML walker without pulling in web search tools.
  const { htmlToText } = await import('./html-text.ts')
  const page = htmlToText(decodeText(data))
  return tidy(page.title ? `# ${page.title}\n\n${page.text}` : page.text)
}

try {
  parentPort!.postMessage({ text: await read(workerData as Job) })
} catch (e: any) {
  parentPort!.postMessage({ error: String(e?.message ?? e).slice(0, 200) })
}
