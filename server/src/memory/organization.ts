import { MEMORY_CATEGORIES, MEMORY_CATEGORY_LABELS, type MemoryCategory } from '../../../shared/memory-categories.ts'
import type { Entity, Memory } from './memory.ts'

export const ENTITY_KINDS = ['person', 'place', 'pet', 'organization', 'thing'] as const
export type EntityKind = typeof ENTITY_KINDS[number]
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’']/g, ' ')
/** Equality is deliberately stricter than search: punctuation, case and internal spacing may name different files. */
export const memoryClaimKey = (s: string) => s.normalize('NFC').trim()
const PET = /\b(perr[oa]|gat[oa]|mascota|cachorr[oa]|dog|cat|pet|puppy|kitten|parrot|loro|hamster)\b/
const HUMAN = /\b(madre|padre|mama|papa|herman[oa]|hij[oa]|abuel[oa]|ti[oa]|prim[oa]|novi[oa]|pareja|espos[oa]|amig[oa]|jef[ea]|colega|reclutador[ae]?|reclutadora|mother|father|mom|dad|sister|brother|daughter|son|wife|husband|girlfriend|boyfriend|partner|friend|colleague|recruiter|manager|grandmother|grandfather|aunt|uncle|cousin)\b/
const PLACE = /\b(ciudad|pais|pueblo|barrio|provincia|region|city|country|town|neighborhood|state|county)\b/
const ORG = /\b(empresa|banco|empleador|universidad|organizacion|plataforma|company|bank|employer|university|organization|platform|utility)\b/
const THING = /\b(app|aplicacion|carpeta|archivo|navegador|coche|software|folder|file|browser|car|device|dispositivo|proyecto|project)\b/
const TECH = /\b(mac|macbook|imac|macos|iphone|ipad|safari|chrome|firefox|finder|terminal|browser|navegador|software|carpeta|folder|proton pass|app|aplicacion)\b/
const WORK = /\b(empleo|trabajo|profesion|estudios|certificacion|universidad|reclutadora?|job|career|employer|recruiter|degree|technician|certification|university)\b/
const SELF = /\b(se llama|te llamas|mi nombre|my name|your name|is named|nacio|naciste|born|habla (espanol|ingles)|speak[s]? (spanish|english)|nacionalidad|nationality)\b/
const MONEY = /\b(banco|bancari[oa]|presupuesto|finanzas|gastos|saldo|factura|bank|budget|finances|expenses|balance|bill|account number|numero de cuenta)\b/

/** A missing kind is unknown, never an implicit person. Strong relational evidence repairs old defaults. */
export function entityKind(subject: { name?: string; relation?: string | null; kind?: string }, facts: Pick<Memory, 'kind' | 'content'>[] = []): EntityKind {
  const relation = plain(subject.relation ?? '')
  if (PET.test(relation)) return 'pet'
  if (subject.kind && subject.kind !== 'person' && ENTITY_KINDS.includes(subject.kind as EntityKind)) return subject.kind as EntityKind
  if (PLACE.test(relation)) return 'place'
  if (ORG.test(relation)) return 'organization'
  if (THING.test(relation)) return 'thing'
  if (HUMAN.test(relation)) return 'person'
  const name = plain(subject.name ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = (pattern: string) => !!name && facts.some(f => new RegExp(pattern.replaceAll('{name}', `(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])`), 'u').test(plain(f.content)))
  if (named('(?:vive[sn]? en|lives? in|reside[sn]? en|located in|ubicad[oa] en|ciudad es|city is)\\s+{name}(?:\\b|$)')) return 'place'
  if (named('(?:perr[oa]|gat[oa]|mascota|dog|cat|pet)\\s+(?:llamad[oa] |named |called )?{name}(?:\\b|$)') || named('{name}\\s+(?:es|is)\\s+(?:(?:su|tu|my|her|his|your|a|una?) )?(?:perr[oa]|gat[oa]|mascota|dog|cat|pet)\\b')) return 'pet'
  if (named('(?:app|aplicacion|carpeta|archivo|folder|file|browser|navegador|dispositivo|device)\\s+(?:llamad[oa] |named |called )?{name}(?:\\b|$)')) return 'thing'
  if (named('{name}\\s+(?:es|is)\\s+(?:(?:la|una|su|tu|a|the|my|his|her|your) )?(?:empresa|banco|compania|company|bank|organization)\\b') || named('(?:empresa|compania|company|banco|bank)\\s+(?:llamada |named |called )?{name}(?:\\b|$)')) return 'organization'
  if (subject.kind === 'person' || facts.some(f => f.kind === 'person')) return 'person'
  return 'thing'
}

/** One organization policy. Pinning and privacy are independent of what a memory is about. */
export function memoryCategory(m: Pick<Memory, 'kind' | 'content' | 'sensitiveCategory'>, subject?: Pick<Entity, 'kind' | 'name' | 'relation'>): MemoryCategory {
  const text = plain(m.content)
  const kind = subject ? entityKind(subject, [m]) : undefined
  if (m.kind === 'health' || m.sensitiveCategory === 'salud') return 'health'
  if (m.sensitiveCategory === 'dinero' || MONEY.test(text)) return 'finance'
  if (m.kind === 'instruction') return 'instructions'
  if (m.kind === 'work') return 'work'
  if (m.kind === 'goal') return 'goals'
  if (m.kind === 'routine') return 'routines'
  if (m.kind === 'event') return 'events'
  if (m.kind === 'preference') return 'preferences'
  if (kind === 'person') return 'people'
  if (kind === 'pet') return 'pets'
  if (kind === 'place' || m.kind === 'place') return 'places'
  if (WORK.test(text)) return 'work'
  if (TECH.test(text)) return 'technology'
  if (kind === 'organization') return 'organizations'
  if (m.kind === 'person' && !subject && HUMAN.test(text)) return 'people'
  if (SELF.test(text)) return 'about'
  return 'general'
}

/** The profile is a compact projection of sourced facts, not a second store of model-written facts. */
export function organizedProfile(facts: Memory[], entities: Entity[], format: (s: string, subject?: Entity) => string, locale: string, overrides: Record<string, MemoryCategory> = {}): string {
  const byId = new Map(entities.map(e => [e.id, e]))
  const groups = new Map<MemoryCategory, string[]>()
  let words = 0
  const seen = new Set<string>()
  for (const m of [...facts].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt))) {
    const subject = m.subjectId ? byId.get(m.subjectId) : undefined
    const automatic = memoryCategory(m, subject)
    const category = overrides[m.id] ?? automatic
    if (m.agentId || m.audience || m.sensitive || automatic === 'finance' || automatic === 'health' || m.volatility === 'volatile' || m.kind === 'event') continue
    const line = format(m.content, subject).replace(/\s+/g, ' ').trim()
    const key = JSON.stringify([subject?.id ?? null, memoryClaimKey(m.content), category])
    const size = line.split(/\s+/).length
    if (seen.has(key) || words + size > 350) continue
    seen.add(key); words += size
    groups.set(category, [...(groups.get(category) ?? []), line])
  }
  return MEMORY_CATEGORIES.filter(c => groups.has(c)).map(c => `## ${MEMORY_CATEGORY_LABELS[c][locale.startsWith('en') ? 'en' : 'es']}\n${groups.get(c)!.map(s => `- ${s}`).join('\n')}`).join('\n\n')
}
