/*
 * Which pictures of an agent's window are worth showing her (agent-browser.ts, sendFrame). Pure: no Electron here, so
 * it is proved in plain Node (test/live-frame.test.ts).
 *
 * A window that has not drawn its page yet gives a flat picture — white, almost always: a brand-new window, an app
 * that shows an empty shell until its script runs (measured: every picture of such a page for its first second, and
 * `did-finish-load` had already fired). Sent as it is, it wipes the good picture she was looking at and she cannot
 * tell whether Faro broke or the page is slow. So a flat picture is held back for a moment: she keeps the last good
 * one and is told the page is loading. A page that stays flat past that moment really is blank, and is shown.
 */

/** A flat picture of a document this young (or still loading) waits this long before it is believed. */
export const LOADING_HOLD_MS = 5000
/** A document is young for this long after it commits. */
export const YOUNG_MS = 5000
/** A settled page that goes flat (it is redrawing itself) waits this long. */
export const BLINK_HOLD_MS = 1200
/** Captures that fail in a row before she is told the picture cannot be made (until then: «cargando»). */
export const CAPTURE_PATIENCE = 3

/**
 * One flat colour? `bitmap` is BGRA or RGBA, four bytes a pixel (Electron's NativeImage.toBitmap), of a small copy
 * of the picture. Alpha is not looked at. A tolerance of a few levels: JPEG-free, but scaling leaves a little noise.
 */
export function flatBitmap(bitmap: Uint8Array, tolerance = 3): boolean {
  const pixels = Math.floor(bitmap.length / 4)
  if (!pixels) return true
  const min = [255, 255, 255]
  const max = [0, 0, 0]
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) {
      const v = bitmap[i * 4 + c]!
      if (v < min[c]!) min[c] = v
      if (v > max[c]!) max[c] = v
    }
    if (max[0]! - min[0]! > tolerance || max[1]! - min[1]! > tolerance || max[2]! - min[2]! > tolerance) return false
  }
  return true
}

/** How wide the copy that is checked for flatness is: wide enough for a line of small text to leave a mark. */
export const FLAT_SAMPLE_WIDTH = 160

/** Decides, picture after picture of one window, which are shown and which are held back. */
export class FrameGate {
  private flatSince: number | undefined

  /**
   * `flat`: the picture is one flat colour. `loading`: the window says it is still loading. `documentAge`: how long
   * ago its document committed (or the window was made, if it never opened anything), in ms.
   * 'hold': keep her last good picture and say the page is loading. 'send': show this one.
   */
  verdict(i: { flat: boolean; loading: boolean; documentAge: number; now: number }): 'send' | 'hold' {
    if (!i.flat) {
      this.flatSince = undefined
      return 'send'
    }
    this.flatSince ??= i.now
    const limit = i.loading || i.documentAge < YOUNG_MS ? LOADING_HOLD_MS : BLINK_HOLD_MS
    return i.now - this.flatSince < limit ? 'hold' : 'send'
  }

  /** Another window, another stream: nothing is remembered. */
  reset() {
    this.flatSince = undefined
  }
}

/**
 * Is this picture one of a page of `view` size (CSS pixels)? A capture is the page's view at the screen's density, so
 * its shape is the view's. Right after the window changes size (the phone's size while she drives), Chromium can
 * still hand over the frame it had drawn at the old size: published as the new view's, her taps on it would be
 * mapped onto a page of another shape. Such a picture is dropped and the next one taken.
 */
export function pictureFits(image: { width: number; height: number }, view: { w: number; h: number }): boolean {
  if (!(image.width > 0 && image.height > 0 && view.w > 0 && view.h > 0)) return false
  // The same density across and down, a pixel of rounding aside.
  return Math.abs(image.width / view.w - image.height / view.h) <= 1.5 / Math.min(view.w, view.h) + 0.003 * (image.width / view.w)
}

/** How the page was scrolled when a picture of it was taken (agent-page.ts `scrolls`). */
export interface FrameSeen {
  /** The view the picture is of (a document at a size, under one hold). */
  view: string
  /** The page's scroll version right before the picture was taken. */
  n: number
  /**
   * …and right after. The same: the picture shows the page exactly as it was at `n`. Another: something scrolled
   * while it was being taken, and the picture shows the page somewhere between the two.
   */
  to: number
}

/**
 * The pictures sent to a live view she drives, by the name each one went out with. Her tap comes back naming the
 * picture she was looking at: from here the desktop knows how the page was scrolled in it, and puts the tap on the
 * same content if the page has moved since. Names are never reused; only the last few are remembered (a picture
 * older than what her apps accept is of no use).
 */
export class FrameBook {
  private seen = new Map<string, FrameSeen>()
  private count = 0
  private keep: number

  constructor(keep = 64) {
    this.keep = keep
  }

  add(frame: FrameSeen): string {
    const id = `f${++this.count}`
    this.seen.set(id, frame)
    if (this.seen.size > this.keep) this.seen.delete(this.seen.keys().next().value!)
    return id
  }

  /** The picture a tap names, if it is one of `view` that is still remembered. */
  get(id: unknown, view: string | undefined): FrameSeen | undefined {
    const frame = typeof id === 'string' ? this.seen.get(id) : undefined
    return frame && frame.view === view ? frame : undefined
  }
}

/**
 * Does a navigation that is starting leave the document in the window? Only then the view she drives ends (a new
 * picture, her input held until she sees it). A frame inside the page, or the page changing its own address
 * (pushState, a fragment), stays in the same document. Unknown (an older event with no word on it) counts as leaving.
 */
export function leavesDocument(n: { mainFrame?: boolean; sameDocument?: boolean }): boolean {
  return n.mainFrame !== false && n.sameDocument !== true
}

