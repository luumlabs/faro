/** Presentation data only. No DOM text, input values, selectors or permissions belong here. */
export interface LiveCursor { x: number; y: number; pressed: boolean; sequence: number }

export function liveCursor(value: unknown): LiveCursor | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  if (typeof v.x !== 'number' || typeof v.y !== 'number' || !Number.isFinite(v.x) || !Number.isFinite(v.y) || v.x < 0 || v.x > 1 || v.y < 0 || v.y > 1) return undefined
  if (typeof v.sequence !== 'number' || !Number.isSafeInteger(v.sequence) || v.sequence < 0) return undefined
  return { x: v.x, y: v.y, pressed: v.pressed === true, sequence: v.sequence }
}
