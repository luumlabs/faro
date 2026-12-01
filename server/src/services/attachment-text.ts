import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { readerSandboxed } from '../tools/seatbelt.ts'
import { log } from '../util.ts'
import { tidy } from './attachment-parse.ts'
import { FILE_TEXT_KEPT, type FileRead, type IncomingFile } from './attachments.ts'
import { nativeBin } from './media.ts'

export { decodeText, sheetText, zipEntries, zipRead } from './attachment-parse.ts'

/*
 * The text of an attached document (services/attachments.ts), read without opening it in any app and without any
 * new dependency. A document is whatever someone chose to send her, so none of it is read on the server's thread:
 *
 *   - text, CSV, JSON…, saved web pages and .xlsx: Faro's own readers (services/attachment-parse.ts), in a worker
 *     thread (services/attachment-reader.ts) that is stopped at a time limit and has a memory ceiling;
 *   - .docx, .doc, .odt, .rtf: macOS's /usr/bin/textutil;
 *   - .pdf: native/pdftext (PDFKit).
 *
 * The two programs run on a copy of the file in a folder of its own, inside a box made for them (tools/seatbelt.ts
 * readerProfile): they read that folder and the system's libraries and nothing else, write nothing, start nothing
 * and have no network; with a time limit, a ceiling on what they print, and never through a shell. What fails here
 * never fails her message: the file is kept and the model is told it could not be read.
 */

const RUN_MS = 20_000
const RUN_OUTPUT = 24 * 1024 * 1024
/** The worker's heap: enough for the largest workbook that is read (its parts as text), far from the server's own. */
const WORKER_HEAP_MB = 384
const TEXTUTIL = '/usr/bin/textutil'
/** textutil's own name for each format: said outright, so it never guesses another reader from the bytes. */
const TEXTUTIL_FORMAT: Record<string, string> = { docx: 'docx', doc: 'doc', odt: 'odt', rtf: 'rtf' }

export interface Extracted {
  read: FileRead
  text: string
}

export interface ReadOptions {
  signal?: AbortSignal
  /** How long a reader may take (RUN_MS). */
  timeoutMs?: number
  /** The worker's script, when it is not the one next to this file (a test's stand-in that never ends). */
  reader?: URL
}

/** The worker's script: next to this file as source, next to the bundle once built (package.json `build`). */
const READER = new URL(import.meta.url.endsWith('.ts') ? './attachment-reader.ts' : './attachment-reader.js', import.meta.url)

/**
 * Reads a file with Faro's own readers in a thread of its own and waits for its text. The thread is stopped — in
 * the middle of whatever it is doing — when it takes too long, when its memory ceiling is reached or when the
 * request is cancelled, so the server goes on answering meanwhile and afterwards.
 */
function readOffThread(kind: 'text' | 'web' | 'xlsx', file: IncomingFile, opts: ReadOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    // A copy of the bytes: the worker gets its own, and the file stays whole for storing.
    const worker = new Worker(opts.reader ?? READER, { workerData: { kind, data: new Uint8Array(file.data) }, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 } })
    let settled = false
    const end = (act: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', cancel)
      void worker.terminate()
      act()
    }
    const cancel = () => end(() => reject(new Error('the read was cancelled')))
    const timer = setTimeout(() => end(() => reject(new Error('the reader took too long'))), opts.timeoutMs ?? RUN_MS)
    if (opts.signal?.aborted) cancel()
    else opts.signal?.addEventListener('abort', cancel, { once: true })
    worker.once('message', (m: { text?: unknown; error?: unknown }) => end(() => (typeof m?.text === 'string' ? resolve(m.text.slice(0, FILE_TEXT_KEPT)) : reject(new Error(String(m?.error ?? 'the reader gave no text'))))))
    // Its own message can quote the file (a parse error): the log gets the kind of failure only.
    worker.once('error', (e: any) => end(() => reject(new Error(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'the reader needed too much memory' : 'the reader failed'))))
    worker.once('exit', () => end(() => reject(new Error('the reader ended without an answer'))))
  })
}

// ── The two programs ──

/** Runs a reader on a copy of the file in a folder of its own, boxed, and returns what it printed. */
function boxed(file: IncomingFile, opts: ReadOptions, argv: (input: string) => string[]): Promise<{ stdout: string; code: number }> {
  const box = mkdtempSync(join(tmpdir(), 'faro-adjunto-'))
  const input = join(box, `entrada.${file.ext}`)
  const done = () => rmSync(box, { recursive: true, force: true })
  return new Promise((resolve, reject) => {
    try {
      writeFileSync(input, file.data, { mode: 0o600 })
      const spec = readerSandboxed(argv(input), box)
      execFile(spec.command, spec.args, { cwd: box, timeout: opts.timeoutMs ?? RUN_MS, killSignal: 'SIGKILL', maxBuffer: RUN_OUTPUT, env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, signal: opts.signal }, (error, stdout) => {
        done()
        // A reader that says why it failed exits with its own code and its answer on stdout (faro-pdftext).
        // (Its own message would repeat the whole command line, the box's profile included: the log gets the reason.)
        if (error && typeof (error as { code?: unknown }).code !== 'number') return reject(new Error(error.killed ? 'the reader took too long or printed too much' : `the reader did not run (${String((error as { code?: unknown }).code ?? error.name)})`))
        resolve({ stdout, code: error ? Number((error as { code?: unknown }).code) : 0 })
      })
    } catch (e) {
      done()
      reject(e)
    }
  })
}

async function pdfText(file: IncomingFile, opts: ReadOptions): Promise<Extracted> {
  const bin = nativeBin('faro-pdftext', 'pdftext')
  if (!bin) throw new Error('faro-pdftext is not built (native/pdftext/build.sh)')
  const { stdout } = await boxed(file, opts, (input) => [bin, input, '--max-chars', String(FILE_TEXT_KEPT)])
  let said: { text?: unknown; error?: unknown }
  try {
    said = JSON.parse(stdout)
  } catch {
    // Its own message would quote what was printed: words of the file, which never go to the log.
    throw new Error('faro-pdftext printed no answer')
  }
  if (said.error === 'locked') return { read: 'locked', text: '' }
  if (said.error || typeof said.text !== 'string') throw new Error(`faro-pdftext: ${String(said.error ?? 'no text')}`)
  return { read: 'ok', text: tidy(said.text) }
}

async function wordText(file: IncomingFile, opts: ReadOptions): Promise<Extracted> {
  const { stdout, code } = await boxed(file, opts, (input) => [TEXTUTIL, '-convert', 'txt', '-stdout', '-encoding', 'UTF-8', '-format', TEXTUTIL_FORMAT[file.ext]!, input])
  if (code !== 0) throw new Error(`textutil exited with ${code}`)
  return { read: 'ok', text: tidy(stdout) }
}

/**
 * The text of one checked file. Never throws: a file that cannot be read is `failed` (the reason goes to the log,
 * without a word of the file), one with nothing to read is `empty`.
 */
export async function extractText(file: IncomingFile, opts: ReadOptions = {}): Promise<Extracted> {
  try {
    let got: Extracted
    if (file.ext === 'pdf') got = await pdfText(file, opts)
    else if (TEXTUTIL_FORMAT[file.ext]) got = await wordText(file, opts)
    else got = { read: 'ok', text: await readOffThread(file.ext === 'xlsx' ? 'xlsx' : file.kind === 'web' ? 'web' : 'text', file, opts) }
    if (got.read !== 'ok') return got
    return got.text ? got : { read: 'empty', text: '' }
  } catch (e: any) {
    log.warn(`could not read an attached .${file.ext} file:`, String(e?.message ?? e).slice(0, 200))
    return { read: 'failed', text: '' }
  }
}
