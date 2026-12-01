import type { Ask } from '../api/asks.ts'
import type { MarkRef } from '../finanzas/marks.ts'
import { list } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { toolName } from '../words.ts'
import { agentMark } from './agent-mark.ts'
import { visible } from './approval-words.ts'

/*
 * The card of an agent Faro proposes («Veo que hablamos mucho de viajes…»), before it is drawn: its emblem, its name
 * and line, what it will be able to use, and what it will not know of a delicate topic she told Faro. Pure, so the
 * words are tested (ui/test/agente-sugerido.test.ts). What every agent has (remembering, telling her) is not news;
 * asking other agents is not offered to one born from a proposal.
 */

export interface SuggestedAgentView {
  mark: MarkRef
  name: string
  line: string
  /** «Lo que podrá usar: buscar en internet, recordatorios y tareas.» */
  can: string
  /** For a delicate topic: what she told Faro it will not know; what she tells it in its chat, it will. */
  delicate: string | null
  /** Its instructions, addressed to it, as it would be born with them. */
  purpose: string
}

const EVERY_AGENT = new Set(['memory', 'notify'])
/** A tool's name inside a sentence: «Buscar en internet» → «buscar en internet». */
const inSentence = (name: string) => name.charAt(0).toLocaleLowerCase() + name.slice(1)

/**
 * «buscar en internet y usar un navegador». A name that already says «y» («recordatorios y tareas») goes last and the
 * list takes commas only: never «buscar en internet y recordatorios y tareas».
 */
function usable(names: string[]): string {
  const and = list(['\u0001', '\u0002']).slice(1, -1)
  const joined = names.filter((n) => n.includes(and))
  return joined.length ? [...names.filter((n) => !joined.includes(n)), ...joined].join(', ') : list(names)
}

export function suggestedAgentView(ask: Pick<Ask, 'agentSuggestion'>): SuggestedAgentView | null {
  const g = ask.agentSuggestion
  if (!g) return null
  const tools = g.tools.filter((x) => x !== 'agents')
  const shown = tools.some((x) => !EVERY_AGENT.has(x)) ? tools.filter((x) => !EVERY_AGENT.has(x)) : tools
  return {
    mark: agentMark(g.glyph),
    name: visible(g.name),
    line: visible(g.tagline),
    can: t('choiceCard.agentUsa', { que: usable(shown.map((x) => inSentence(toolName(x)))) }),
    delicate: g.delicate ? t('choiceCard.agentDelicado', { tema: visible(g.theme) }) : null,
    purpose: visible(g.purpose),
  }
}
