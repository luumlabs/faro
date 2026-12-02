import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/*
 * Writing Faro's own files in the data folder from the main process, which runs outside every box. Something boxed
 * that may write in that folder (the terminal in «Automático» may) can put a link, a pipe or a device where one of
 * these files goes; the main process must never write through it to what it points to (faro.db, secrets.enc, her
 * Keychain), nor hang on a pipe. A whole file is written beside the name and renamed over it, which replaces the
 * link itself; an append opens only a plain file, never through a link. No Electron here: the tests use it as is.
 */

const { O_WRONLY, O_RDONLY, O_CREAT, O_EXCL, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants

function writeAll(fd: number, data: string | Uint8Array) {
  const buf = typeof data === 'string' ? Buffer.from(data) : data
  let off = 0
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off)
}

/**
 * Replaces `file` with `data`: a new file beside it (created, never opened through a link), renamed over the name.
 * `durable`: the bytes reach the disk before the rename and the rename before this returns (a power cut never leaves
 * the name with an empty or half-written file); for files a later start must be able to read.
 */
export function writeFileReplacing(file: string, data: string | Uint8Array, mode = 0o644, o: { durable?: boolean } = {}): void {
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString('hex')}.tmp`)
  const fd = openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode)
  try {
    writeAll(fd, data)
    if (o.durable) fsyncSync(fd)
  } catch (e) {
    closeSync(fd)
    rmSync(tmp, { force: true })
    throw e
  }
  closeSync(fd)
  try {
    renameSync(tmp, file)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
  if (o.durable) syncFolder(dirname(file))
}

/** Makes a rename in `dir` reach the disk. Best effort: a folder that cannot be opened is left to the system. */
export function syncFolder(dir: string): void {
  try {
    const fd = openSync(dir, O_RDONLY)
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {}
}

/**
 * Opens `file` to append to it, only as a plain file: never through a link, never a pipe or a device (an open of a
 * pipe for writing would wait for a reader forever). Whatever else is at that name is removed first (a link goes,
 * not what it points to) and the file is made anew. Throws when that cannot be done (a folder there, say).
 */
export function openAppendNoFollow(file: string, mode = 0o644): number {
  const flags = O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK
  try {
    const fd = openSync(file, flags | O_CREAT, mode)
    if (fstatSync(fd).isFile()) return fd
    closeSync(fd)
  } catch (e) {
    // A link (ELOOP), a pipe nobody reads (ENXIO), a socket: anything but a plain file or a folder is replaced below.
    const st = lstatSync(file, { throwIfNoEntry: false })
    if (!st || st.isFile() || st.isDirectory()) throw e
  }
  // A link, a pipe or a device where the file should be: the name goes, the file is made again.
  if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`${file} is a folder`), { code: 'EISDIR' })
  unlinkSync(file)
  return openSync(file, flags | O_CREAT | O_EXCL, mode)
}

/** Appends `data` to `file` (see openAppendNoFollow). */
export function appendFileNoFollow(file: string, data: string | Uint8Array, mode = 0o644): void {
  const fd = openAppendNoFollow(file, mode)
  try {
    writeAll(fd, data)
  } finally {
    closeSync(fd)
  }
}

/** The bytes of `file` when it is a plain file of its own; undefined for a link, a pipe, a folder or nothing. */
export function readPlainBytes(file: string): Buffer | undefined {
  let fd: number
  try {
    fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch {
    return undefined
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** The text of `file` when it is a plain file of its own; undefined for a link, a pipe, a folder or nothing. */
export function readPlainFile(file: string): string | undefined {
  return readPlainBytes(file)?.toString('utf8')
}

/**
 * readPlainBytes without holding the main process: `file`'s bytes in pieces of at most `piece` bytes, each one valid
 * only until the next is asked for. Nothing for a link, a pipe, a folder, nothing there, or a file over `max` bytes.
 */
export async function* readPlainPieces(file: string, piece = 1 << 20, max = Number.POSITIVE_INFINITY): AsyncGenerator<Buffer> {
  let handle: FileHandle
  try {
    handle = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch {
    return
  }
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.size > max) return
    const buf = Buffer.alloc(Math.max(1, Math.min(piece, st.size)))
    for (let at = 0; at < max; ) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, at)
      if (!bytesRead) return
      yield buf.subarray(0, bytesRead)
      at += bytesRead
    }
  } finally {
    await handle.close()
  }
}
