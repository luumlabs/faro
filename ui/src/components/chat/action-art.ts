/*
 * Which small painting goes with what Faro is doing right now (art/ActionArt.tsx). One per kind of doing, decided
 * from the step under way: its icon says the family (steps.ts) and its name tells mail apart. Nothing under way —
 * it is thinking, or writing its answer — is the lighthouse.
 */
export type ActionKind = 'think' | 'sail' | 'read' | 'write' | 'look' | 'mail' | 'mac' | 'time' | 'coin' | 'memory'

const BY_ICON: Record<string, ActionKind> = {
  globe: 'sail',
  handoff: 'sail',
  camera: 'sail',
  search: 'look',
  book: 'read',
  attach: 'read',
  layers: 'read',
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
}

/** The step the line is about (or none while it only thinks) → its painting. */
export function actionKind(step?: { name: string; icon: string }): ActionKind {
  if (!step) return 'think'
  if (/(^|_)mail(_|$)|correo/.test(step.name)) return 'mail'
  // Reading a page is reading, not sailing: its line says «Leyendo…» (step-kind.ts draws it apart as well).
  if (step.name === 'web_fetch') return 'read'
  return BY_ICON[step.icon] ?? 'think'
}
