import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync, type BigIntStats } from 'node:fs'

/*
 * The SHA-256 of a program Faro is about to hand a secret (pass-cli, uv). The file is opened once and everything
 * else (that it is a plain file, its size, its identity for the cache, its bytes) comes from that one descriptor: a
 * path that changes between a look and a read can never pair one file's identity with another file's bytes. Opening
 * never waits, so a FIFO or a device at the path is refused instead of read.
 */

const digests = new Map<string, { key: string; digest: string }>()

/** Which file this is and whether it changed: ctime cannot be set back, so a write or a rename always shows here. */
const identity = (st: BigIntStats) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`

function openRegular(path: string, maxBytes: number): { fd: number; key: string } | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  const st = fstatSync(fd, { bigint: true })
  if (st.isFile() && st.size <= BigInt(maxBytes)) return { fd, key: identity(st) }
  closeSync(fd)
  return null
}

/** Reads the open file to its end, at most `maxBytes`; the digest, or null if it grew past that or changed meanwhile. */
function hashOpen(fd: number, key: string, maxBytes: number, sink?: (chunk: Buffer) => void): string | null {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(1 << 20)
  let total = 0
  for (let n: number; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) {
    total += n
    if (total > maxBytes) return null
    const chunk = buf.subarray(0, n)
    hash.update(chunk)
    sink?.(chunk)
  }
  // Written to while it was read: these bytes are no one file's.
  return identity(fstatSync(fd, { bigint: true })) === key ? hash.digest('hex') : null
}

/**
 * SHA-256 of a regular file of at most `maxBytes`, read again only when the file is another one or changed; null if it
 * is missing, unreadable, too big or not a plain file.
 */
export function fileSha256(path: string, maxBytes: number): string | null {
  let open: { fd: number; key: string } | null = null
  try {
    open = openRegular(path, maxBytes)
    if (!open) return null
    const hit = digests.get(path)
    if (hit?.key === open.key) return hit.digest
    const digest = hashOpen(open.fd, open.key, maxBytes)
    if (digest) digests.set(path, { key: open.key, digest })
    return digest
  } catch {
    return null
  } finally {
    if (open) closeSync(open.fd)
  }
}

/**
 * Copies a regular file to `dest` (created new, owner only) from one descriptor of each. Returns the copy's digest and
 * `intact()`, which says whether `dest` is still exactly that copy: a tool that only takes a path (codesign) then judges
 * the very bytes whose digest Faro keeps. Null if the source is not a plain file of at most `maxBytes`.
 */
export function sealedCopy(src: string, dest: string, maxBytes: number): { digest: string; intact(): boolean; close(): void } | null {
  let from: { fd: number; key: string } | null = null
  let out: number | null = null
  try {
    from = openRegular(src, maxBytes)
    if (!from) return null
    const fd = (out = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o700))
    const digest = hashOpen(from.fd, from.key, maxBytes, (chunk) => {
      for (let off = 0; off < chunk.length; ) off += writeSync(fd, chunk, off)
    })
    if (!digest) return null
    const sealed = identity(fstatSync(fd, { bigint: true }))
    out = null
    return {
      digest,
      intact() {
        try {
          const now = fstatSync(fd, { bigint: true })
          const there = lstatSync(dest, { bigint: true })
          return identity(now) === sealed && there.dev === now.dev && there.ino === now.ino
        } catch {
          return false
        }
      },
      close: () => closeSync(fd),
    }
  } catch {
    return null
  } finally {
    if (from) closeSync(from.fd)
    if (out !== null) closeSync(out)
  }
}
