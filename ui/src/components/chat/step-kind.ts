/*
 * Which small drawing goes beside a step Faro took (art/step-art.ts draws them, chat/WorkLine.tsx places them): one
 * per kind of doing, decided from the step itself. Its icon says the family (steps.ts) and its name tells mail,
 * searching and memory apart. Pure: ui/test/trabajo-de-un-vistazo.test.ts.
 */

export type StepKind = 'think' | 'web' | 'page' | 'tap' | 'search' | 'read' | 'write' | 'mail' | 'mac' | 'time' | 'coin' | 'memory' | 'show' | 'ask' | 'plug'

/** What its hand does on a page in its browser: pressing, writing, choosing, uploading. */
const TAPS = new Set(['browser_actions', 'browser_click', 'browser_key', 'browser_select', 'browser_type', 'browser_upload'])

/** A step's family, from the icon steps.ts gives it; its name tells mail apart. Unknown: a plain doing. */
const BY_ICON: Record<string, StepKind> = {
  globe: 'web',
  handoff: 'web',
  camera: 'web',
  search: 'search',
  book: 'read',
  attach: 'read',
  layers: 'show',
  activity: 'show',
  edit: 'write',
  send: 'write',
  laptop: 'mac',
  wrench: 'mac',
  tasks: 'time',
  bell: 'time',
  sun: 'time',
  card: 'coin',
  vault: 'coin',
  memory: 'memory',
  chat: 'ask',
  person: 'ask',
  team: 'ask',
  approvals: 'ask',
  plug: 'plug',
  spark: 'plug',
}

export function stepKind(step?: { name: string; icon: string }): StepKind {
  if (!step) return 'think'
  if (/(^|_)mail(_|$)|correo/.test(step.name)) return 'mail'
  if (step.name === 'web_search' || step.name === 'web_reddit' || step.name === 'memory_search') return step.name === 'memory_search' ? 'memory' : 'search'
  // On the web, reading a page, going to a site in its browser and acting on it are three different drawings.
  if (step.name === 'web_fetch') return 'page'
  if (TAPS.has(step.name)) return 'tap'
  // Only an icon written in the table: one every object inherits («constructor») is an unknown one, never a function.
  return Object.hasOwn(BY_ICON, step.icon) ? BY_ICON[step.icon]! : 'think'
}
