/*
 * The emblems an agent of her team can have: a word on the server (agents.glyph), a drawing in the app
 * (ui/src/art/marks-data.ts AGENT_ART, in the same hand as the lighthouse). One list for both, so a new emblem is
 * never chosen on one side and missing on the other. The lighthouse is Faro's own.
 */

export const AGENT_GLYPHS = ['lighthouse', 'compass', 'book', 'leaf', 'coin', 'basket', 'heart', 'house', 'globe', 'feather', 'bird', 'sun', 'moon', 'star', 'eye', 'bolt', 'mountain', 'flower', 'wave', 'cloud', 'key', 'hand', 'sprout', 'spiral'] as const

export type AgentGlyph = (typeof AGENT_GLYPHS)[number]

/** What Faro may give an agent it proposes: every emblem but its own lighthouse. */
export const SUGGEST_GLYPHS: readonly Exclude<AgentGlyph, 'lighthouse'>[] = AGENT_GLYPHS.filter((g): g is Exclude<AgentGlyph, 'lighthouse'> => g !== 'lighthouse')

export function isAgentGlyph(x: unknown): x is AgentGlyph {
  return typeof x === 'string' && (AGENT_GLYPHS as readonly string[]).includes(x)
}
