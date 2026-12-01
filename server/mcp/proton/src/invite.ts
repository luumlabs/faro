import { randomUUID } from 'node:crypto'

/*
 * Calendar invitations (iMIP, RFC 6047): an email carrying a text/calendar part with METHOD:REQUEST. Proton
 * Calendar adds them to the attendees' calendars when they use Proton, and every mail app offers to accept
 * them. It is the only official way to create an event with attendees from outside Proton's apps.
 */

export interface InviteInput {
  title: string
  start: string
  end?: string
  allDay?: boolean
  location?: string
  description?: string
  attendees: string | string[]
  organizer: string
  organizerName?: string
  uid?: string
  now?: Date
}

export interface Invite {
  uid: string
  ics: string
  start: string
  end: string
  attendees: string[]
}

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/

/** A display name and address are accepted together. Duplicate recipient addresses are removed. */
export function parseAttendees(list: string | string[]): string[] {
  const parts = (Array.isArray(list) ? list : String(list ?? '').split(/[,;\n]+/)).map((p) => p.trim()).filter(Boolean)
  const out: string[] = []
  for (const p of parts) {
    const email = (p.match(/<([^>]+)>/)?.[1] ?? p).trim().toLowerCase()
    if (!EMAIL.test(email)) throw new Error(`«${p}» no parece un correo`)
    if (!out.includes(email)) out.push(email)
  }
  return out
}

/** RFC 5545 TEXT escaping. */
export function escapeText(text: string): string {
  return String(text ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
}

/** Lines longer than 75 octets continue on the next line after CRLF + space, never splitting a UTF-8 character. */
export function fold(line: string): string {
  const out: string[] = []
  let current = ''
  let size = 0
  for (const ch of line) {
    const n = Buffer.byteLength(ch)
    if (size + n > (out.length ? 74 : 75)) {
      out.push(current)
      current = ''
      size = 0
    }
    current += ch
    size += n
  }
  out.push(current)
  return out.join('\r\n ')
}

const utc = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
const dateOnly = (s: string) => s.slice(0, 10).replace(/-/g, '')

function parseWhen(s: string, label: string): Date {
  const d = new Date(s)
  if (!s || Number.isNaN(d.getTime())) throw new Error(`La fecha de ${label} no es válida; usa ISO 8601 (por ejemplo 2026-11-20T10:00:00+01:00)`)
  return d
}

export function buildInvite(input: InviteInput): Invite {
  const title = input.title?.trim()
  if (!title) throw new Error('Falta el título del evento')
  const attendees = parseAttendees(input.attendees)
  if (!attendees.length) throw new Error('Falta al menos un invitado')
  if (attendees.length > 50) throw new Error('Demasiados invitados (máximo 50)')
  if (!EMAIL.test(input.organizer)) throw new Error('No sé desde qué correo enviar la invitación')
  const uid = input.uid ?? `${randomUUID()}@faro.local`
  const stamp = utc(input.now ?? new Date())
  let dtStart: string
  let dtEnd: string
  let start: string
  let end: string
  if (input.allDay) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(input.start)) throw new Error('Para un evento de día completo usa una fecha AAAA-MM-DD')
    const s = parseWhen(`${input.start.slice(0, 10)}T00:00:00Z`, 'inicio')
    const e = input.end ? parseWhen(`${input.end.slice(0, 10)}T00:00:00Z`, 'fin') : new Date(s.getTime() + 86_400_000)
    // DTEND is exclusive for dates: an end on the same day means one day.
    const exclusive = e.getTime() <= s.getTime() ? new Date(s.getTime() + 86_400_000) : e
    start = s.toISOString().slice(0, 10)
    end = exclusive.toISOString().slice(0, 10)
    dtStart = `DTSTART;VALUE=DATE:${dateOnly(start)}`
    dtEnd = `DTEND;VALUE=DATE:${dateOnly(end)}`
  } else {
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(input.start.trim())) throw new Error('Incluye la zona horaria en el inicio (por ejemplo 2026-11-20T10:00:00+01:00)')
    const s = parseWhen(input.start, 'inicio')
    const e = input.end ? parseWhen(input.end, 'fin') : new Date(s.getTime() + 3_600_000)
    if (e.getTime() <= s.getTime()) throw new Error('El fin debe ser después del inicio')
    start = s.toISOString()
    end = e.toISOString()
    dtStart = `DTSTART:${utc(s)}`
    dtEnd = `DTEND:${utc(e)}`
  }
  const cn = (name: string) => `"${name.replace(/["\r\n]/g, '')}"`
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Faro//Proton//ES',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    dtStart,
    dtEnd,
    `SUMMARY:${escapeText(title)}`,
    ...(input.location ? [`LOCATION:${escapeText(input.location)}`] : []),
    ...(input.description ? [`DESCRIPTION:${escapeText(input.description.slice(0, 4000))}`] : []),
    `ORGANIZER${input.organizerName ? `;CN=${cn(input.organizerName)}` : ''}:mailto:${input.organizer}`,
    ...attendees.map((a) => `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    'SEQUENCE:0',
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return { uid, ics: `${lines.map(fold).join('\r\n')}\r\n`, start, end, attendees }
}
