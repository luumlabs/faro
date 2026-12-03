import type { Message } from '../../api/store.ts'

export interface StreamPage {
  messages: (Message & { branchTitle?: string })[]
  branches: { id: string; title: string }[]
  trunkId: string
  hasMore: boolean
}
type Group = { id: string; title?: string; rows: Message[] }

/** How long after its turn's last row a row still belongs to it: later (Faro writing on its own, hours after) it begins one. */
const TURN_GAP = 10 * 60_000

/**
 * The rows as the trunk shows them: each turn together (her words, or a note of Faro's, and what came of it), the
 * turns in the order of their latest row. Two branches at work at once no longer cut each other into alternating
 * stretches, and what moved last is always at the bottom, where she reads and writes: the Mac weighs her trunk words
 * against the newest message she has there (trunkSeen; server/src/memory/branch-router.ts trunkContext). `rows` in seq
 * order.
 */
export function byTurn(rows: Message[]): Message[] {
  const open = new Map<string, { seq: number; at: number }>()
  const keyed = rows.map((m) => {
    const at = Date.parse(m.createdAt) || 0
    const current = open.get(m.conversationId)
    const opens = m.role === 'user' && !m.hidden
    const turn = !opens && current && at - current.at <= TURN_GAP ? current.seq : m.seq
    open.set(m.conversationId, { seq: turn, at })
    return { m, turn }
  })
  const last = new Map<number, number>()
  for (const { m, turn } of keyed) last.set(turn, Math.max(last.get(turn) ?? 0, m.seq))
  return keyed.sort((a, b) => last.get(a.turn)! - last.get(b.turn)! || a.m.seq - b.m.seq).map((k) => k.m)
}

/**
 * The newest message on her trunk (stored ones; her bubbles on their way are not something she read): with it the Mac
 * decides which branch she answers from the trunk (memory/branch-router.ts trunkContext), the same for every screen.
 */
export function trunkSeen(groups: Group[] | undefined): number | undefined {
  let top: number | undefined
  for (const group of groups ?? []) for (const m of group.rows) if (!m.id.startsWith('local:') && (top === undefined || m.seq > top)) top = m.seq
  return top
}

/**
 * The conversations on her trunk: the trunk itself, its branches, every conversation with a row on it, and the one on
 * screen (`current`), which is all there is before the trunk's page arrives.
 */
export function trunkIds(page: StreamPage | undefined, groups: Group[] | undefined, current?: string): Set<string> {
  const ids = new Set((groups ?? []).map((g) => g.id))
  if (current) ids.add(current)
  if (page) for (const id of [page.trunkId, ...page.branches.map((b) => b.id), ...page.messages.map((m) => m.conversationId)]) ids.add(id)
  return ids
}

/** Of the trunk's branches at work, the one lowest on her trunk: what «Detener» stops from there. */
export function runningOnTrunk(groups: Group[] | undefined, ids: Set<string>, running: Record<string, unknown>): string | undefined {
  const order = (groups ?? []).map((g) => g.id)
  return Object.keys(running).filter((id) => ids.has(id)).sort((a, b) => order.lastIndexOf(b) - order.lastIndexOf(a))[0]
}

/**
 * The latest page of the trunk, read again after a reconnect, with as much of what came before as she had opened
 * (`earliest`: the first message she had on screen), each page read again from the Mac: «Mensajes anteriores» is not
 * lost on every reconnect, and nothing kept from before the gap stays unchecked. Undefined when a read was given up.
 */
export async function readBackTo(latest: StreamPage, earliest: number | undefined, before: (seq: number) => Promise<StreamPage | undefined>, pages = 10): Promise<StreamPage | undefined> {
  let page = latest
  for (let i = 0; earliest !== undefined && page.hasMore && (page.messages[0]?.seq ?? 0) > earliest && i < pages; i++) {
    const prev = await before(page.messages[0]!.seq)
    if (!prev) return undefined
    page = { ...page, messages: [...prev.messages, ...page.messages], hasMore: prev.hasMore }
  }
  return page
}

/** The events after which the trunk may show something new. */
const PAGE_EVENTS = new Set(['conversation.updated', 'run.finished', 'message.created', 'message.updated', 'message.mark'])

/**
 * Whether an event needs the trunk's page read again (chat/useTrunk.ts). A message of a conversation already on the page
 * whose rows this screen holds live (`live`: in the store and read under this connection) reaches the trunk through
 * those rows (trunkGroups): reading the whole page again for it cost a full page per step of a turn. Anything else that
 * changes what the trunk shows (a new branch or title, a turn that ended, a message in a conversation not held here)
 * still asks for the page.
 */
export function trunkNeedsPage(e: { type?: string; message?: { conversationId?: string; hidden?: boolean } }, page: StreamPage | undefined, current: string, live: (conversationId: string) => boolean): boolean {
  if (!e.type || !PAGE_EVENTS.has(e.type)) return false
  if (!e.type.startsWith('message.')) return true
  // A message taken back (hers withdrawn from the queue, one hidden after the fact) leaves the store's rows, but the
  // page still has it and the rows only add to the page: the page is read again.
  if (e.type === 'message.updated' && e.message?.hidden) return true
  const cid = e.message?.conversationId
  if (!page || !cid || !live(cid)) return true
  const onPage = cid === page.trunkId || cid === current || page.branches.some((b) => b.id === cid) || page.messages.some((m) => m.conversationId === cid)
  return !onPage
}

/**
 * The Mac owns the chronological order. Only supplement its public chat branches with live store rows.
 * `behind`: conversations a reconnect did not read again (api/store.ts `leftBehind`). What this screen holds of them
 * is from before the gap and may be older than the page (a message that changed, or was taken back, meanwhile), so
 * there the page is the truth and only her own bubbles still on their way are added.
 */
export function trunkGroups(page: StreamPage, cached: Record<string, Message[]>, current: string, behind: (conversationId: string) => boolean = () => false): Group[] {
  const visible = new Set([page.trunkId, current, ...page.branches.map(b => b.id), ...page.messages.map(m => m.conversationId)])
  const floor = page.hasMore ? page.messages[0]?.seq ?? 0 : 0
  const titles = new Map<string, string>()
  for (const row of page.messages) if (row.branchTitle) titles.set(row.conversationId, row.branchTitle)
  for (const branch of page.branches) titles.set(branch.id, branch.title)
  const rows = new Map<string, Message>()
  for (const m of page.messages) if (m.source !== 'task-result') rows.set(m.id, m)
  const local: Message[] = []
  for (const cid of visible) {
    const old = behind(cid)
    for (const m of cached[cid] ?? []) {
      // A completed task appears when its branch is opened. Reading that branch must never import its result here.
      if (m.source === 'task-result') continue
      if (m.id.startsWith('local:')) local.push(m)
      else if (!old && m.seq >= floor) rows.set(m.id, m)
    }
  }
  const ordered = byTurn([...rows.values()].sort((a, b) => a.seq - b.seq))
  const requests = new Set(ordered.map(m => m.requestId).filter(Boolean))
  const groups: Group[] = []
  for (const m of [...ordered, ...local.filter(m => !(m.storedId && rows.has(m.storedId)) && !(m.requestId && requests.has(m.requestId)))]) {
    const last = groups.at(-1)
    if (last?.id === m.conversationId) last.rows.push(m)
    else groups.push({ id: m.conversationId, title: titles.get(m.conversationId), rows: [m] })
  }
  if (groups.at(-1)?.id !== current) groups.push({ id: current, rows: [] })
  return groups
}
