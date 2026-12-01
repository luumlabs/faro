/**
 * Non-secret, server-owned changes shown before a vault decision: names or sites that change, and entries that are
 * deleted (with when each was saved, day and hour, so two alike can be told apart). A card with `pick` asks her which of
 * several entries to delete: each has its own button (`vault-pick-<n>`, n its place in `changes`), and none is chosen
 * for her.
 */
export interface VaultEditReview {
  token: string
  changes: {
    itemId: string
    name: string
    username: string | null
    currentSites: string[]
    newName?: string
    sites?: string[]
    /** The entry leaves Faro's Cofre for good, with its secret and its grants. */
    remove?: true
    /** It comes from Proton Pass: only Faro's own entry goes; Proton Pass keeps it. */
    pass?: true
    /** When it was saved (ISO). */
    savedAt?: string
  }[]
  pick?: true
}

/** A button that changes the Cofre: «Aplicar», or one entry of a card that asks her to pick. Only a word counts. */
export const vaultApplies = (option: unknown): boolean => option === 'vault-apply' || (typeof option === 'string' && /^vault-pick-\d{1,2}$/.test(option))

export function readVaultEditReview(raw: unknown): VaultEditReview | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as VaultEditReview
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 20 && v.every(s => typeof s === 'string' && s.length <= 253)
  if (typeof r.token !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.token) || !Array.isArray(r.changes) || !r.changes.length || r.changes.length > 10) return undefined
  if (r.pick !== undefined && (r.pick !== true || r.changes.length < 2)) return undefined
  // Existing labels may predate the editor's name limit. Show them completely so they can be corrected.
  if (!r.changes.every(c => c && typeof c.itemId === 'string' && !!c.itemId && c.itemId.length <= 100 && typeof c.name === 'string' && (c.username === null || typeof c.username === 'string') && strings(c.currentSites) && (c.newName === undefined || typeof c.newName === 'string' && !!c.newName.trim() && c.newName.length <= 120 && !/[\u0000-\u001f\u007f]/.test(c.newName)) && (c.sites === undefined || strings(c.sites) && c.sites.length > 0) && changeShape(c, !!r.pick))) return undefined
  if (new Set(r.changes.map(c => c.itemId)).size !== r.changes.length) return undefined
  return r
}

/** A change renames or re-sites an entry, or deletes it; never both. On a card that asks her to pick, each one deletes. */
function changeShape(c: VaultEditReview['changes'][number], pick: boolean): boolean {
  const edits = c.newName !== undefined || c.sites !== undefined
  if (c.remove === undefined) return edits && !pick && c.pass === undefined && c.savedAt === undefined
  return c.remove === true && !edits && (c.pass === undefined || c.pass === true) && (c.savedAt === undefined || typeof c.savedAt === 'string' && c.savedAt.length <= 40 && Number.isFinite(Date.parse(c.savedAt)))
}
