import { lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/*
 * The copies browser_upload makes (browser.ts sealUploads), one folder per upload in <data>/runtimes/subidas. The page
 * reads them when it sends its form, which can be well after the step, so a folder stays for a while. They go with
 * «Borrar todo», with the incognito chat they were made for, and once they are older than UPLOAD_COPY_KEEP_MS (at the
 * next upload, when Faro starts and every few minutes while it runs), unless the conversation they were made for is
 * still at work: a step of it waits for her, waits its turn approved or runs (the send she approves hours later
 * reads the copy then).
 */

export const UPLOAD_COPY_KEEP_MS = 3 * 3600_000

/** Where the copies to upload go: under Faro's runtimes, which every box (the terminal in «Automático» too) only reads. */
export const uploadRoot = (dataDir: string) => join(dataDir, 'runtimes', 'subidas')

/** In an upload's folder: the incognito chat it was made for. */
export const CHAT_MARK = 'chat'

/** In an upload's folder: the conversation it was made for, incognito or not. */
export const OWNER_MARK = 'conversation'

/** runtimes/subidas when it and runtimes are real folders of Faro's own (never a link), or undefined. */
function ownRoot(dataDir: string): string | undefined {
  for (const p of [join(dataDir, 'runtimes'), uploadRoot(dataDir)]) {
    const st = lstatSync(p, { throwIfNoEntry: false })
    if (!st || !st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) return undefined
  }
  return uploadRoot(dataDir)
}

/** What a mark in an upload's folder says (the incognito chat, or the conversation, it was made for), if it is there. */
function markOf(folder: string, name: string): string | undefined {
  const mark = join(folder, name)
  const st = lstatSync(mark, { throwIfNoEntry: false })
  if (!st?.isFile()) return undefined
  return readFileSync(mark, 'utf8').trim() || undefined
}

/**
 * Removes upload copies: all of them (`all`), those older than `olderThanMs` whose conversation is not `busy`, those
 * made for the incognito chat `conversationId`, and those of an incognito chat that is `gone`. Never through a link:
 * an entry that is one goes itself.
 */
export function dropUploadCopies(dataDir: string, which: { all?: boolean; olderThanMs?: number; conversationId?: string; gone?: (conversationId: string) => boolean; busy?: (conversationId: string) => boolean }) {
  let names: string[]
  let root: string | undefined
  try {
    root = ownRoot(dataDir)
    if (!root) return
    names = readdirSync(root)
  } catch {
    return
  }
  for (const name of names) {
    const at = join(root, name)
    try {
      const st = lstatSync(at, { throwIfNoEntry: false })
      if (!st) continue
      const folder = st.isDirectory() && !st.isSymbolicLink()
      let drop = !!which.all
      if (!drop && folder && (which.conversationId || which.gone)) {
        const chat = markOf(at, CHAT_MARK)
        drop = !!chat && (chat === which.conversationId || !!which.gone?.(chat))
      }
      if (!drop && which.olderThanMs !== undefined && Date.now() - st.mtimeMs > which.olderThanMs) {
        const owner = folder && which.busy ? markOf(at, OWNER_MARK) : undefined
        drop = !(owner && which.busy!(owner))
      }
      if (!drop) continue
      if (folder) rmSync(at, { recursive: true, force: true })
      else unlinkSync(at)
    } catch {}
  }
}
