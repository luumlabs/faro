import { ImapFlow, type SearchObject } from 'imapflow'
import nodemailer from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { simpleParser } from 'mailparser'
import { pinnedTls, type CertPin } from './pin.ts'
import { buildInvite } from './invite.ts'

/*
 * Proton Mail through Proton Mail Bridge, which runs on this Mac and offers IMAP and SMTP on 127.0.0.1 with
 * its own password (not the Proton password). Bridge encrypts and decrypts; nothing here talks to Proton's
 * servers directly. Its certificate is self-signed: Faro pins it during setup (see pin.ts) and passes it in
 * PROTON_BRIDGE_CERT_PEM / PROTON_BRIDGE_CERT_SHA256, so TLS completes only against that certificate. Without
 * a pin (configured before pinning existed) verification is relaxed for loopback only.
 */

export interface BridgeConfig {
  host: string
  imapPort: number
  smtpPort: number
  user: string
  pass: string
  from: string
  pin?: CertPin
}

export function bridgeConfig(env = process.env): BridgeConfig | null {
  const user = env.PROTON_BRIDGE_USER ?? ''
  const pass = env.PROTON_BRIDGE_PASS ?? ''
  if (!user || !pass) return null
  const pem = env.PROTON_BRIDGE_CERT_PEM ?? ''
  const sha256 = env.PROTON_BRIDGE_CERT_SHA256 ?? ''
  return {
    host: env.PROTON_BRIDGE_HOST || '127.0.0.1',
    imapPort: Number(env.PROTON_IMAP_PORT || 1143),
    smtpPort: Number(env.PROTON_SMTP_PORT || 1025),
    user,
    pass,
    from: env.PROTON_EMAIL || user,
    pin: pem && sha256 ? { pem: pem.replace(/\\n/g, '\n'), sha256 } : undefined,
  }
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|::1)$/

export function tlsFor(cfg: Pick<BridgeConfig, 'host' | 'pin'>) {
  if (cfg.pin) return pinnedTls(cfg.pin)
  return { rejectUnauthorized: !LOOPBACK.test(cfg.host) }
}

const MAX_BODY = 20_000

/**
 * A date as ISO text, or null when it is not one. imapflow hands back the header's own text when it cannot parse it
 * (spam with «Date: Tue, 45 Foo 2026»), and one such message must not stop the rest from being listed.
 */
export function isoDate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  const d = value instanceof Date ? value : new Date(value as string | number)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/**
 * What Bridge's refusal to connect means for her. A refused password is what ImapFlow marks with
 * `authenticationFailed` (its message is only «Command failed») and nodemailer with the code EAUTH.
 */
export function bridgeFailure(e: any): Error {
  const text = String(e?.message ?? e)
  if (/ECONNREFUSED/.test(String(e?.code ?? text))) return new Error('Proton Mail Bridge no está abierto en esta Mac. Ábrelo y vuelve a intentarlo.')
  if (e?.authenticationFailed === true || e?.code === 'EAUTH' || /auth/i.test(text)) return new Error('Bridge rechazó la contraseña. Copia de nuevo la contraseña de Bridge en Faro.')
  return new Error(`No pude conectar con Bridge: ${text}`)
}

const addressOf = (a: unknown): string => (typeof a === 'string' ? a : String((a as { address?: unknown } | null)?.address ?? ''))

/**
 * Who SMTP took the message for and who it refused. nodemailer resolves as soon as one recipient is accepted and
 * lists the others in `rejected`: the agent has to be told, or it reports a mail that one person never got.
 */
export function deliveredTo(info: { accepted?: unknown[]; rejected?: unknown[] }): { accepted: string[]; rejected: string[] } {
  const list = (v: unknown[] | undefined) => (Array.isArray(v) ? v.map(addressOf).filter(Boolean) : [])
  return { accepted: list(info.accepted), rejected: list(info.rejected) }
}

const refusedNote = (rejected: string[]) => `El servidor no aceptó a ${rejected.join(', ')}: a esas direcciones no llegó. Díselo a tu persona.`

/** A refused SMTP login is told as the IMAP one is; any other failure of sending keeps its own words. */
function smtpFailure(e: any): never {
  throw e?.code === 'EAUTH' ? bridgeFailure(e) : e
}

export class Mail {
  private cfg: BridgeConfig
  private client?: ImapFlow
  private connecting?: Promise<ImapFlow>

  constructor(cfg: BridgeConfig) {
    this.cfg = cfg
  }

  private async imap(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const client = new ImapFlow({
        host: this.cfg.host,
        port: this.cfg.imapPort,
        secure: false,
        auth: { user: this.cfg.user, pass: this.cfg.pass },
        tls: tlsFor(this.cfg),
        logger: false,
        disableAutoIdle: true,
      })
      client.on('error', () => undefined)
      try {
        await client.connect()
      } catch (e: any) {
        throw bridgeFailure(e)
      }
      this.client = client
      return client
    })().finally(() => (this.connecting = undefined))
    return this.connecting
  }

  async close() {
    await this.client?.logout().catch(() => undefined)
  }

  private async inFolder<T>(folder: string, work: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = await this.imap()
    const lock = await c.getMailboxLock(folder || 'INBOX')
    try {
      return await work(c)
    } finally {
      lock.release()
    }
  }

  async status() {
    const c = await this.imap()
    const inbox = await c.status('INBOX', { messages: true, unseen: true })
    return { account: this.cfg.from, inbox: (inbox && inbox.messages) ?? 0, unread: (inbox && inbox.unseen) ?? 0 }
  }

  async folders() {
    const c = await this.imap()
    const list = await c.list({ statusQuery: { messages: true, unseen: true } })
    return list.map((f) => ({ path: f.path, special: f.specialUse ?? null, messages: f.status?.messages ?? null, unread: f.status?.unseen ?? null }))
  }

  async search(q: { folder?: string; text?: string; from?: string; to?: string; subject?: string; since?: string; before?: string; unread?: boolean; flagged?: boolean; limit?: number }) {
    const folder = q.folder || 'INBOX'
    return this.inFolder(folder, async (c) => {
      const criteria: SearchObject = {}
      if (q.text) criteria.body = q.text
      if (q.from) criteria.from = q.from
      if (q.to) criteria.to = q.to
      if (q.subject) criteria.subject = q.subject
      if (q.since) criteria.since = new Date(q.since)
      if (q.before) criteria.before = new Date(q.before)
      if (q.unread) criteria.seen = false
      if (q.flagged) criteria.flagged = true
      const found = await c.search(Object.keys(criteria).length ? criteria : { all: true }, { uid: true })
      const uids = (found || []).sort((a, b) => b - a).slice(0, Math.min(Math.max(q.limit ?? 20, 1), 100))
      if (!uids.length) return []
      const out: any[] = []
      for await (const m of c.fetch(uids, { envelope: true, flags: true, internalDate: true, size: true }, { uid: true })) {
        out.push({
          uid: m.uid,
          date: isoDate(m.envelope?.date) ?? isoDate(m.internalDate),
          from: m.envelope?.from?.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ') ?? '',
          to: m.envelope?.to?.map((a) => a.address).join(', ') ?? '',
          subject: m.envelope?.subject ?? '',
          unread: !m.flags?.has('\\Seen'),
          flagged: !!m.flags?.has('\\Flagged'),
          size: m.size,
        })
      }
      return out.sort((a, b) => b.uid - a.uid)
    })
  }

  async read(folder: string, uid: number, markRead = false) {
    return this.inFolder(folder || 'INBOX', async (c) => {
      const msg = await c.fetchOne(String(uid), { source: true, flags: true }, { uid: true })
      if (!msg || !msg.source) throw new Error(`No existe el mensaje ${uid} en ${folder || 'INBOX'}`)
      if (markRead) await c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
      const p = await simpleParser(msg.source)
      const text = (p.text || htmlToText(typeof p.html === 'string' ? p.html : '') || '').trim()
      return {
        uid,
        folder: folder || 'INBOX',
        messageId: p.messageId ?? null,
        date: isoDate(p.date),
        from: p.from?.text ?? '',
        // Where a reply goes (Reply-To), when the sender set one other than From.
        ...(p.replyTo?.text && p.replyTo.text !== p.from?.text ? { replyTo: p.replyTo.text } : {}),
        to: (Array.isArray(p.to) ? p.to.map((x) => x.text).join(', ') : p.to?.text) ?? '',
        cc: (Array.isArray(p.cc) ? p.cc.map((x) => x.text).join(', ') : p.cc?.text) ?? '',
        subject: p.subject ?? '',
        body: text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}\n…[${text.length - MAX_BODY} caracteres más]` : text,
        attachments: p.attachments.map((a) => ({ name: a.filename ?? 'sin nombre', type: a.contentType, size: a.size })),
      }
    })
  }

  private smtp() {
    return nodemailer.createTransport({
      host: this.cfg.host,
      port: this.cfg.smtpPort,
      secure: false,
      requireTLS: true,
      auth: { user: this.cfg.user, pass: this.cfg.pass },
      tls: tlsFor(this.cfg),
    })
  }

  private async replyHeaders(reply?: { folder?: string; uid: number }) {
    if (!reply) return {}
    const original = await this.read(reply.folder ?? 'INBOX', reply.uid)
    return {
      inReplyTo: original.messageId ?? undefined,
      references: original.messageId ? [original.messageId] : undefined,
      subject: /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`,
      // As any mail app: to the Reply-To the sender set, else to From (read() shows both).
      to: (original as { replyTo?: string }).replyTo || original.from,
    }
  }

  async send(m: { to?: string; cc?: string; bcc?: string; subject?: string; body: string; reply_to?: { folder?: string; uid: number } }) {
    const reply = await this.replyHeaders(m.reply_to)
    const to = m.to || reply.to
    if (!to) throw new Error('Falta el destinatario')
    const info = await this.smtp()
      .sendMail({
        from: this.cfg.from,
        to,
        cc: m.cc || undefined,
        bcc: m.bcc || undefined,
        subject: m.subject || reply.subject || '(sin asunto)',
        text: m.body,
        inReplyTo: reply.inReplyTo,
        references: reply.references,
      })
      .catch(smtpFailure)
    const { accepted, rejected } = deliveredTo(info)
    if (!rejected.length) return { sent: true, messageId: info.messageId, to }
    return { sent: true, messageId: info.messageId, to: accepted.join(', '), rejected, aviso: refusedNote(rejected) }
  }

  /** Sends an iMIP REQUEST: an email with the event attached that calendars (Proton's included) can add. */
  async invite(m: { title: string; start: string; end?: string; all_day?: boolean; location?: string; description?: string; attendees: string; message?: string }) {
    const inv = buildInvite({ title: m.title, start: m.start, end: m.end, allDay: m.all_day, location: m.location, description: m.description, attendees: m.attendees, organizer: this.cfg.from })
    const when = m.all_day
      ? new Date(`${inv.start}T12:00:00Z`).toLocaleDateString('es', { dateStyle: 'full', timeZone: 'UTC' })
      : new Date(inv.start).toLocaleString('es', { dateStyle: 'full', timeStyle: 'short' })
    const info = await this.smtp()
      .sendMail({
        from: this.cfg.from,
        to: inv.attendees.join(', '),
        subject: `Invitación: ${m.title.trim()}`,
        text: `${m.message?.trim() || `Te invito a «${m.title.trim()}».`}\n\nCuándo: ${when}${m.location ? `\nDónde: ${m.location}` : ''}`,
        icalEvent: { method: 'REQUEST', filename: 'invitacion.ics', content: inv.ics },
      })
      .catch(smtpFailure)
    const { rejected } = deliveredTo(info)
    const refused = new Set(rejected.map((a) => a.toLowerCase()))
    const attendees = inv.attendees.filter((a) => !refused.has(a.toLowerCase()))
    return { sent: true, uid: inv.uid, attendees, start: inv.start, end: inv.end, messageId: info.messageId, ...(rejected.length ? { rejected, aviso: refusedNote(rejected) } : {}) }
  }

  async draft(m: { to?: string; cc?: string; subject?: string; body: string; reply_to?: { folder?: string; uid: number } }) {
    const reply = await this.replyHeaders(m.reply_to)
    const raw = await new MailComposer({
      from: this.cfg.from,
      to: m.to || reply.to,
      cc: m.cc || undefined,
      subject: m.subject || reply.subject || '(sin asunto)',
      text: m.body,
      inReplyTo: reply.inReplyTo,
      references: reply.references,
    })
      .compile()
      .build()
    const c = await this.imap()
    const drafts = (await c.list()).find((f) => f.specialUse === '\\Drafts')?.path ?? 'Drafts'
    const r = await c.append(drafts, raw, ['\\Draft', '\\Seen'])
    return { saved: true, folder: drafts, uid: (r && typeof r === 'object' && 'uid' in r ? r.uid : null) ?? null }
  }

  async move(folder: string, uid: number, to: string) {
    return this.inFolder(folder || 'INBOX', async (c) => {
      const r = await c.messageMove(String(uid), to, { uid: true })
      if (!r) throw new Error('No se pudo mover el mensaje')
      return { moved: true, to }
    })
  }

  async label(folder: string, uid: number, label: string) {
    const target = label.startsWith('Labels/') ? label : `Labels/${label}`
    return this.inFolder(folder || 'INBOX', async (c) => {
      const r = await c.messageCopy(String(uid), target, { uid: true })
      if (!r) throw new Error(`No existe la etiqueta ${label}`)
      return { labeled: true, label: target }
    })
  }

  async mark(folder: string, uid: number, flags: { read?: boolean; flagged?: boolean }) {
    return this.inFolder(folder || 'INBOX', async (c) => {
      const add: string[] = []
      const remove: string[] = []
      if (flags.read !== undefined) (flags.read ? add : remove).push('\\Seen')
      if (flags.flagged !== undefined) (flags.flagged ? add : remove).push('\\Flagged')
      if (add.length) await c.messageFlagsAdd(String(uid), add, { uid: true })
      if (remove.length) await c.messageFlagsRemove(String(uid), remove, { uid: true })
      return { ok: true }
    })
  }

  async trash(folder: string, uid: number) {
    const c = await this.imap()
    const trash = (await c.list()).find((f) => f.specialUse === '\\Trash')?.path ?? 'Trash'
    return this.move(folder, uid, trash)
  }
}

/*
 * A mail's HTML is whatever its sender chose, and the fallback below reads it when the parser found no text (a part made
 * only of <head>, <script> or <style> openings is enough). A pattern that looks for «<script … </script>» or «<tag … >»
 * starts over at every opening that never closes: 1 MB of «<head>» held this single-threaded connector for 13 s, and no
 * timer interrupts a regex. So every step here moves forward through the text once, and a closing that does not exist is
 * looked for once, not per opening (the same walk as the server's own page reader, tools/web.ts, which this bundle
 * cannot import).
 */

/** ASCII letters lowered, so every index stays where it was (toLowerCase() can change the length of a string). */
const lowerAscii = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

/** Drops each `<name … </name>` block (the nearest closing), for the names given; an opening never closed stays. */
function dropBlocks(html: string, names: string[]): string {
  const lower = lowerAscii(html)
  // Where each name closes for the last time: an opening after it has no closing, and is not looked for.
  const last = new Map(names.map((n) => [n, lower.lastIndexOf(`</${n}>`)]))
  const out: string[] = []
  let kept = 0
  let from = 0
  for (let lt = lower.indexOf('<', from); lt !== -1; lt = lower.indexOf('<', from)) {
    const name = names.find((n) => lower.startsWith(n, lt + 1))
    if (!name || last.get(name)! <= lt) {
      from = lt + 1
      continue
    }
    const end = lower.indexOf(`</${name}>`, lt + 1 + name.length) + name.length + 3
    out.push(html.slice(kept, lt), ' ')
    from = kept = end
  }
  out.push(html.slice(kept))
  return out.join('')
}

/**
 * Walks the tags of `html` once: the text between them is kept, and `tag` says what stands for each one. A tag is «<»
 * followed by a letter, «/», «!» or «?», up to the next «>»; a «<» in running text («3 < 5») is text. After the last «>»
 * nothing is a tag.
 */
function walkTags(html: string, tag: (name: string) => string): string {
  const out: string[] = []
  let at = 0
  // The next «>», looked for again only once the walk has passed it: a run of «<» never searches the same stretch twice.
  let gt = -2
  let from = 0
  for (let lt = html.indexOf('<', from); lt !== -1; lt = html.indexOf('<', from)) {
    if (gt !== -1 && gt < lt) gt = html.indexOf('>', lt + 1)
    if (gt === -1) break
    if (!/[a-zA-Z/!?]/.test(html[lt + 1] ?? '')) {
      from = lt + 1
      continue
    }
    out.push(html.slice(at, lt), tag(lowerAscii(html.slice(lt + 1, Math.min(gt, lt + 40)))))
    from = at = gt + 1
  }
  out.push(html.slice(at))
  return out.join('')
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }

export function htmlToText(html: string): string {
  const body = walkTags(dropBlocks(html, ['script', 'style', 'head']), (tag) =>
    /^br(?![a-z0-9])|^\/(?:p|div|tr|li|h\d)(?![a-z0-9])/.test(tag) ? '\n' : ' ',
  )
  return body
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_m, e: string) => ENTITIES[e]!)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
