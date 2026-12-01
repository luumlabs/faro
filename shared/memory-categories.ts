/** Stable identifiers shared by storage, automatic organization and every client. */
export const MEMORY_CATEGORIES = ['about', 'people', 'pets', 'preferences', 'routines', 'goals', 'work', 'places', 'technology', 'organizations', 'health', 'finance', 'instructions', 'events', 'general'] as const
export type MemoryCategory = typeof MEMORY_CATEGORIES[number]
export const isMemoryCategory = (value: unknown): value is MemoryCategory => typeof value === 'string' && (MEMORY_CATEGORIES as readonly string[]).includes(value)

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, { es: string; en: string }> = {
  about: { es: 'Sobre ti', en: 'About you' },
  people: { es: 'Personas', en: 'People' },
  pets: { es: 'Mascotas', en: 'Pets' },
  preferences: { es: 'Preferencias', en: 'Preferences' },
  routines: { es: 'Rutinas', en: 'Routines' },
  goals: { es: 'Metas y proyectos', en: 'Goals & projects' },
  work: { es: 'Trabajo y estudios', en: 'Work & learning' },
  places: { es: 'Lugares', en: 'Places' },
  technology: { es: 'Tecnología', en: 'Technology' },
  organizations: { es: 'Empresas y servicios', en: 'Companies & services' },
  health: { es: 'Salud', en: 'Health' },
  finance: { es: 'Finanzas', en: 'Finances' },
  instructions: { es: 'Cómo ayudarte', en: 'How to help you' },
  events: { es: 'Eventos y planes', en: 'Events & plans' },
  general: { es: 'Otros recuerdos', en: 'Other memories' },
}
