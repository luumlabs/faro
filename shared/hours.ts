/*
 * An hour as a person or a model writes it, read as the hour it is: «9:30», «09:30», «14h», «14.30», «14 h 30»,
 * «2:00 p. m.», «2 PM», «12:15 a.m.». The server keeps a calendar's hours as HH:MM whichever way they came
 * (server/src/tools/visual-schema.ts); the chat writes an hour of a journey or of a line of time the way her clock
 * writes hours, whichever way the model wrote it (ui/src/components/chat/visual). Anything else (a range, «al
 * mediodía», «Semana 1») is not an hour and is left as it was written.
 */

const HOUR = /^(\d{1,2})(?:\s*(?:[:.]|h)\s*(\d{2}))?\s*(?:h|hs|horas?)?\.?\s*(?:(a|p)\.?\s?m\.?)?$/

/** The hour and minute of `text`, or undefined when it is not one hour. */
export function readHour(text: unknown): { h: number; m: number } | undefined {
  if (typeof text !== 'string') return undefined
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ')
  const hit = HOUR.exec(s)
  if (!hit) return undefined
  let h = Number(hit[1])
  const m = hit[2] === undefined ? 0 : Number(hit[2])
  // A bare number is no hour («3» could be anything): it needs its minutes, an «h» or a half of the day.
  if (hit[2] === undefined && hit[3] === undefined && !/h|hora/.test(s)) return undefined
  if (hit[3]) {
    if (h < 1 || h > 12) return undefined
    h = (h % 12) + (hit[3] === 'p' ? 12 : 0)
  }
  if (h > 23 || m > 59) return undefined
  return { h, m }
}

/** «14:05» for an hour, as the server keeps one. */
export const hhmm = ({ h, m }: { h: number; m: number }) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
