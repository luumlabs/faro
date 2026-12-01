/**
 * The sessions sheet's sections (chat/Sessions.tsx). With the trunk: her branches awake, then the ones asleep
 * (server/src/memory/branches.ts sleepIdle: unwritten in for a long while; naming or opening one wakes it), the tasks'
 * conversations and the incognito ones. Without it, one list. The trunk itself is its own row above them.
 */
export type SheetSection<C> = { kind: 'branch' | 'dormant' | 'task' | 'private' | 'all'; rows: C[] }

/**
 * The branches asleep, from what the Mac says of its tree (GET /api/branches): all of them when it names them
 * (`dormantIds`), or, from an older Mac, those among the most recent branches it lists, the only ones it says.
 */
export function asleepIn(tree: { branches?: unknown; dormantIds?: unknown } | null | undefined): Set<string> {
  if (Array.isArray(tree?.dormantIds)) return new Set(tree.dormantIds.filter((x): x is string => typeof x === 'string'))
  const listed: unknown[] = Array.isArray(tree?.branches) ? tree.branches : []
  return new Set(listed.flatMap((b) => (b && typeof b === 'object' && (b as { status?: unknown }).status === 'dormant' && typeof (b as { id?: unknown }).id === 'string' ? [(b as { id: string }).id] : [])))
}

export function sheetSections<C extends { id: string; incognito?: boolean; kind?: string }>(shown: readonly C[] | null | undefined, trunkId: string | undefined, dormant: ReadonlySet<string>): SheetSection<C>[] {
  const rows = (shown ?? []).filter((c) => c.id !== trunkId)
  if (!trunkId) return [{ kind: 'all', rows }]
  const chats = rows.filter((c) => !c.incognito && (!c.kind || c.kind === 'chat'))
  return [
    { kind: 'branch', rows: chats.filter((c) => !dormant.has(c.id)) },
    { kind: 'dormant', rows: chats.filter((c) => dormant.has(c.id)) },
    { kind: 'task', rows: rows.filter((c) => !c.incognito && !!c.kind && c.kind !== 'chat') },
    { kind: 'private', rows: rows.filter((c) => !!c.incognito) },
  ]
}
