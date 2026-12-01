/*
 * A site that asks for a TLS client certificate. Electron's default, when nothing handles the event, is to use the
 * first certificate in the Mac's keychain that the site accepts, with no question and no record. Faro's own windows
 * (its interface, Actual, the Tailscale sign-in) never need one: they get none. In the agents' browser signing in to a
 * site with a certificate (a public administration, a bank) is something an agent does, so the site is asked about
 * first: a card asks her (the server shows it as any permission), the request waits for her answer, and her yes is
 * remembered for that site (like a browser's own choice). Until she answers, and when she does not, nothing is sent.
 */
// `callback` takes Electron's Certificate (the one chosen), which this file only passes on.
export type ClientCertificateEvent = (event: { preventDefault(): void }, contents: unknown, url: string, list: unknown[], callback: (certificate?: any) => void) => void

export function declineClientCertificate(event: { preventDefault(): void }, _contents: unknown, _url: string, _list: unknown, callback: () => void): void {
  event.preventDefault()
  callback()
}

/** Asks about one site's request for a certificate: true only when she allowed it. */
export type CertificateAsk = (url: string, list: unknown[]) => Promise<boolean>

/**
 * The app-level handler. `agents` gives the question for a web view of the agents' browser, or nothing for any other:
 * those get no certificate. The certificate sent is the one Electron would have taken (the first the site accepts), now
 * only once she said yes.
 */
export function clientCertificateHandler(agents: (contents: unknown) => CertificateAsk | undefined): ClientCertificateEvent {
  return (event, contents, url, list, callback) => {
    const ask = agents(contents)
    if (!ask || !Array.isArray(list) || !list.length) return declineClientCertificate(event, contents, url, list, callback)
    event.preventDefault()
    void ask(url, list).then((allow) => (allow ? callback(list[0]) : callback()), () => callback())
  }
}

/** The name a card gives a certificate: who it was issued to, else who issued it. */
export function certificateName(certificate: unknown): string {
  const c = (certificate ?? {}) as { subjectName?: unknown; issuerName?: unknown }
  return String(c.subjectName || c.issuerName || '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** The site a request is for (what the card says), from the address Electron gives. */
export function certificateHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * The questions about client certificates that wait for her answer, and what she already allowed. The question goes
 * to the server as a message (`send`), which shows the card and answers with `answer`. A site she allowed is not
 * asked about again (per agent profile, `scope`) until that profile is cleared (`forget`) or Faro restarts. Two
 * requests of one site meanwhile (a page and its images) share one question.
 */
export class CertificateAsks {
  private waiting = new Map<string, { id: string; done: Promise<boolean>; settle: (allow: boolean) => void }>()
  private allowed = new Set<string>()
  private recent = new Map<string, number[]>()
  private seq = 0
  private send: (message: Record<string, unknown>) => boolean
  private waitMs: number
  private now: () => number

  /**
   * `send` returns false when the question cannot reach the server (nobody can answer: the request then fails);
   * `waitMs` is how long the desktop waits for an answer that never comes.
   */
  constructor(send: (message: Record<string, unknown>) => boolean, waitMs = 150_000, now: () => number = Date.now) {
    this.send = send
    this.waitMs = waitMs
    this.now = now
  }

  ask(scope: string, sessionKey: string, host: string, name: string): Promise<boolean> {
    if (!host || !sessionKey) return Promise.resolve(false)
    const at = `${scope}|${host}`
    if (this.allowed.has(at)) return Promise.resolve(true)
    const pending = this.waiting.get(at)
    if (pending) return pending.done
    // These are unsolicited page requests, including subresources; an allowed site and a shared question bypass this.
    if ([...this.waiting.keys()].filter(key => key.startsWith(`${scope}|`)).length >= 3) return Promise.resolve(false)
    const window = `${scope}|${sessionKey}`, now = this.now()
    const recent = (this.recent.get(window) ?? []).filter(at => now - at < 60_000)
    if (recent.length >= 5) return Promise.resolve(false)
    this.recent.set(window, [...recent, now])
    for (const [key, times] of this.recent) if (!times.some(at => now - at < 60_000)) this.recent.delete(key)
    const id = `cert_${Date.now().toString(36)}_${++this.seq}`
    let settle!: (allow: boolean) => void
    const done = new Promise<boolean>((resolve) => (settle = resolve))
    const timer = setTimeout(() => this.answer({ id, allow: false }), this.waitMs)
    timer.unref?.()
    const entry = {
      id,
      done,
      settle: (allow: boolean) => {
        clearTimeout(timer)
        if (this.waiting.get(at) === entry) this.waiting.delete(at)
        if (allow) this.allowed.add(at)
        settle(allow)
      },
    }
    this.waiting.set(at, entry)
    if (!this.send({ type: 'certificate', id, sessionKey, host, name })) entry.settle(false)
    return done
  }

  /** The server's answer to a question (her card). An answer for a question that is not waiting any more changes nothing. */
  answer(p: { id?: unknown; allow?: unknown }): { ok: boolean } {
    for (const entry of this.waiting.values()) {
      if (entry.id !== p.id) continue
      entry.settle(p.allow === true)
      return { ok: true }
    }
    return { ok: false }
  }

  /** Her profile was cleared: what she allowed there is asked again. */
  forget(scope: string) {
    const prefix = `${scope}|`
    for (const [at, entry] of this.waiting) if (at.startsWith(prefix)) entry.settle(false)
    for (const at of this.recent.keys()) if (at.startsWith(prefix)) this.recent.delete(at)
    for (const at of this.allowed) if (at.startsWith(prefix)) this.allowed.delete(at)
  }
}
