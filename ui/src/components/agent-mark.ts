import { isAgentGlyph } from '../../../shared/agent-glyphs.ts'
import type { MarkRef } from '../finanzas/marks.ts'

/**
 * The drawing beside an agent's name: its emblem (agents.glyph), drawn in the hand of the lighthouse (art/marks-data.ts
 * AGENT_ART). An emblem this app does not know yet (a newer Faro on the Mac) is the compass, never an empty space.
 */
export function agentMark(glyph: unknown): MarkRef {
  return { kind: 'agent', id: isAgentGlyph(glyph) ? glyph : 'compass' }
}
