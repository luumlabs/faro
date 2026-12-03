/*
 * An answer taken elsewhere: copied, or handed to what the device shares with (the iPhone's sheet). Asked for: a
 * look at how ChatGPT-like interfaces show things to be looked at; of all they do, this was the one thing
 * Faro's answers lacked: until now her only way to take one out was selecting it with a finger.
 * No React here: what is copied, and whether the device can share (ui/test/llevarse-la-respuesta.test.ts).
 */

/** The answer as she reads it, without what is only there to draw it: bold marks, heading hashes, link addresses kept. */
export function plainAnswer(markdown: string): string {
  return markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|[\s(])\*(?=\S)([^*\n]*\S)\*(?=[\s).,;:!?]|$)/gm, '$1$2')
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * To the clipboard; false when the device would not take it. Where the clipboard itself says no (a web view without
 * the permission, a window that is not the focused one), the older way is tried: a field nobody sees, selected and
 * copied.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const field = document.createElement('textarea')
      field.value = text
      field.setAttribute('readonly', '')
      field.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
      document.body.appendChild(field)
      field.select()
      const done = document.execCommand('copy')
      field.remove()
      return done
    } catch {
      return false
    }
  }
}

/** Whether this device has somewhere to share text to. */
export const canShare = () => typeof navigator !== 'undefined' && typeof navigator.share === 'function'

/** The device's own sheet; closing it without choosing is not a failure. */
export const shareText = (text: string) => navigator.share({ text }).catch(() => undefined)

/**
 * An answer as the pieces it is read in: the first sentence alone (with the next one when it is as short as «Listo.»), so
 * the voice starts as soon as that is made, and the rest in longer pieces. Cut only where a sentence ends and a space
 * follows: «2.418 $» or «p. ej.» never break a word in two.
 */
export function speechChunks(text: string, first = 25, rest = 700): string[] {
  // What the voice would not read anyway (server/src/services/media.ts speak), out before cutting: a piece made only
  // of an address or of code would be refused as empty. And as much as one reading used to take.
  const said = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_`#>|]/g, '')
    .slice(0, 3500)
  const sentences = said
    // A sentence ends where a stop is followed by a space, but not after an abbreviation (Dra., Sr., a. m., p. ej.).
    .split(/(?<=(?<![\s(](?:Sra?|Srta|Dra?|Lic|Ing|Prof|Av|Uds?|Vd|etc|vs|aprox|pág|tel|núm|Mrs?|Ms|St|Jr|ej|[\p{L}]))[.!?…][»”")\]]*)\s+|\n+/u)
    // A list's marks are for the eye: «- uno» is read «uno»; a line that ended without a stop gets one (a pause).
    .map((x) => x.trim().replace(/^(?:[-*•]|\d{1,2}[.)])\s+/, ''))
    .filter((x) => /[\p{L}\p{N}]/u.test(x))
    .map((x) => (/[.!?…:;,»”")\]]$/.test(x) ? x : `${x}.`))
  const out: string[] = []
  let piece = ''
  for (const sentence of sentences) {
    // Pieces grow: the first ends with its first sentence of some length (the voice starts at once), the second at
    // about a third of the rest (made while the first plays), the others before they pass `rest`.
    const room = out.length === 0 ? first : out.length === 1 ? Math.round(rest / 3) : rest
    const full = out.length === 0 ? piece.length >= room : piece.length + 1 + sentence.length > room
    if (piece && full) {
      out.push(piece)
      piece = sentence
    } else piece = piece ? `${piece} ${sentence}` : sentence
  }
  if (piece) out.push(piece)
  // A single sentence longer than a piece is cut at its last comma or space before `rest`.
  return out.flatMap((p) => {
    const parts: string[] = []
    let left = p
    while (left.length > rest) {
      // At a comma when there is one far enough on, else at a space.
      const comma = left.lastIndexOf(', ', rest - 1)
      const cut = comma > rest / 2 ? comma + 1 : left.lastIndexOf(' ', rest)
      const at = cut > rest / 2 ? cut + 1 : rest
      parts.push(left.slice(0, at).trim())
      left = left.slice(at).trim()
    }
    if (left) parts.push(left)
    return parts
  })
}

/**
 * The longest a push-to-talk take runs. A tap leaves the microphone on until the next tap; the server takes a body of
 * at most 30 MB and the speech engines 25 MB, which a 16 kHz mono take reaches a little after eleven minutes. At the
 * limit the take is finished and sent as if she had stopped it, instead of growing until it can no longer be sent.
 */
export const MAX_TAKE_SECONDS = 8 * 60

/** Whether `samples` captured at `rate` Hz make a take of the longest length. */
export function takeIsFull(samples: number, rate: number): boolean {
  return samples >= MAX_TAKE_SECONDS * rate
}

/** A dictation as the recorder hands it over: the WAV in base64, and how long it ran. */
export interface Take {
  audio: string
  seconds: number
}

/**
 * The audio of a dictation whose upload failed, kept so she can try again instead of saying it all over. It lives only
 * in this object (the page's memory): never written to storage, never sent anywhere but to the transcription it was
 * recorded for. It is let go when she retries (the new attempt holds it), discards it, starts another take, or is no
 * longer in the chat it was said in. One at a time: the latest failure replaces the one before.
 */
export class KeptTake {
  private kept: (Take & { where: string | undefined }) | null = null

  /** Holds `take`, said in the conversation `where` (undefined: the quick panel before it has one). */
  keep(take: Take, where: string | undefined) {
    this.kept = { audio: take.audio, seconds: take.seconds, where }
  }

  /** Whether a take is waiting. */
  get held(): boolean {
    return this.kept !== null
  }

  /** Whether a take is waiting that a retry from the conversation `where` would give back (not one kept elsewhere). */
  heldIn(where: string | undefined): boolean {
    return this.kept !== null && this.kept.where === where
  }

  /** Takes it out for another try, only from the conversation it was said in: from anywhere else it is just let go. */
  takeOut(where: string | undefined): Take | null {
    const kept = this.kept
    this.kept = null
    return kept && kept.where === where ? { audio: kept.audio, seconds: kept.seconds } : null
  }

  /** Lets it go. */
  drop() {
    this.kept = null
  }
}

/** What one attempt to write a take down came to: her words, a failure (the take is kept for a retry), or she was gone. */
export type Dictated = { said: string } | { failed: unknown } | { gone: true }

/**
 * Sends a take to be written down. Said: it is let go. Failed and she is still where she said it: it is kept in
 * `keeper`, to be tried again (the caller shows the way to). She left meanwhile (`here()` is false): nothing is kept
 * and nothing is shown. A failure of the upload only: what she said and what is done with it afterwards is not here.
 */
export async function dictate(keeper: KeptTake, take: Take, where: string | undefined, transcribe: (audio: string, where: string | undefined) => Promise<string>, here: () => boolean): Promise<Dictated> {
  let said: string
  try {
    said = await transcribe(take.audio, where)
  } catch (failed) {
    if (!here()) return { gone: true }
    keeper.keep(take, where)
    return { failed }
  }
  if (!here()) return { gone: true }
  keeper.drop()
  return { said }
}
