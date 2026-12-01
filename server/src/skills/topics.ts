import { isCategory, type SensitiveTopic } from '../memory/sensitive.ts'

/** Existing single labels stay unchanged; a consolidated package can carry several of those same topics. */
export function topics(value?: string | null): SensitiveTopic[] {
  if (!value) return []
  if (value === 'otro' || isCategory(value)) return [value]
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed) && parsed.length && parsed.every(x => x === 'otro' || isCategory(x))) return [...new Set(parsed)]
  } catch {}
  return ['otro']
}

export function joinTopics(...values: (string | null | undefined)[]): string | null {
  const all = [...new Set(values.flatMap(topics))].sort()
  return all.length > 1 ? JSON.stringify(all) : all[0] ?? null
}
