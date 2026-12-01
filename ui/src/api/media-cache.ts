/*
 * The Mac's images as object URLs (they need the auth header, so they are fetched and handed to <img> as blobs).
 * Pure but for the two URL calls, which the tests replace (ui/test/media-cache.test.ts).
 *
 * The rule (audit of 10 Nov 2026): every object URL made is revoked. An image is fetched once and shared by everyone
 * showing it; each of them holds it and lets go when it leaves the screen; a little after the last one lets go
 * (`graceMs`: a turn that is drawn again takes it back without a second download) its blob is released. Closing the
 * connection releases everything.
 *
 * The bytes behind an address are kept with it while it lives (`blob`): keeping or sharing a picture takes them from
 * here. Reading the address back with fetch is refused by the page's own rules (index.html, connect-src has no
 * `blob:`), and would wait for nothing in the tap that asks for the share sheet.
 */

interface Entry {
  url: Promise<string>
  users: number
  timer?: ReturnType<typeof setTimeout>
}

export class MediaCache {
  private entries = new Map<string, Entry>()
  private blobs = new Map<string, Blob>()
  private load: (id: string) => Promise<Blob>
  private graceMs: number
  private create: (blob: Blob) => string
  private revoke: (url: string) => void

  constructor(load: (id: string) => Promise<Blob>, o: { graceMs?: number; create?: (blob: Blob) => string; revoke?: (url: string) => void } = {}) {
    this.load = load
    this.graceMs = o.graceMs ?? 30_000
    this.create = o.create ?? ((b) => URL.createObjectURL(b))
    this.revoke = o.revoke ?? ((u) => URL.revokeObjectURL(u))
  }

  /** The image's URL, for as long as the caller holds it: every `hold` is paired with one `release`. */
  hold(id: string): Promise<string> {
    let e = this.entries.get(id)
    if (!e) {
      const entry: Entry = {
        url: this.load(id).then((b) => {
          const url = this.create(b)
          this.blobs.set(url, b)
          return url
        }),
        users: 0,
      }
      // A failed load is retried next time instead of being remembered.
      entry.url.catch(() => this.entries.get(id) === entry && this.entries.delete(id))
      this.entries.set(id, (e = entry))
    }
    clearTimeout(e.timer)
    e.timer = undefined
    e.users++
    return e.url
  }

  release(id: string, held?: Promise<string>) {
    const e = this.entries.get(id)
    if (!e || (held && e.url !== held) || --e.users > 0) return
    e.users = 0
    clearTimeout(e.timer)
    e.timer = setTimeout(() => this.entries.get(id) === e && e.users === 0 && this.drop(id, e), this.graceMs)
  }

  /** The picture behind an address this made, while that address lives. */
  blob(url: string): Blob | undefined {
    return this.blobs.get(url)
  }

  /** Everything goes now (the connection closed): also what is still being fetched, as soon as it arrives. */
  clear() {
    for (const [id, e] of [...this.entries]) this.drop(id, e)
  }

  private drop(id: string, e: Entry) {
    clearTimeout(e.timer)
    this.entries.delete(id)
    void e.url.then((url) => {
      this.blobs.delete(url)
      this.revoke(url)
    }, () => undefined)
  }
}

/**
 * Whether a picture that failed to load is held again: once per change of the connection, and only when it is
 * online. A failure while the tunnel was still coming back (the app resumed from the background) is not permanent.
 * `failedAt` is the connection epoch the failure happened in (api/store.ts connectionEpoch).
 */
export function retryMedia(failedAt: number | undefined, epoch: number, online: boolean): boolean {
  return failedAt !== undefined && online && failedAt !== epoch
}
