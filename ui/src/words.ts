/*
 * The words of the surface (DISENO.md §2.10). One glossary for the whole app: no internal ids, acronyms or
 * server logs reach the person. What is technical lives in «Para curiosos».
 */

import { clock } from './fmt.ts'
import { t } from './i18n/index.ts'

/** `t` for scrubTitle, whose own `t` is the title being cleaned. */
const tr_ = t

/** Place names and the words that replace the old ones. */
export const PLACES = {
  today: t('words.hoy'),
  finance: t('banking.title'),
  faro: 'Faro',
  team: t('words.equipo'),
  memory: t('words.memoria'),
  settings: t('words.ajustes'),
  bitacora: t('words.bitacora'),
  portrait: t('words.perfil'),
} as const

/** «Hoy» greets by the hour: días 6–13, tardes 13–21, noches 21–6. */
export function greeting(hour = new Date().getHours(), name?: string): string {
  const base = hour >= 6 && hour < 13 ? t('words.buenosDias') : hour >= 13 && hour < 21 ? t('words.buenasTardes') : t('words.buenasNoches')
  return name ? t('words.saludoNombre', { saludo: base, name }) : t('words.saludo', { saludo: base })
}

/** The plate's time band (§2.3): alba 6–9, día 9–18, tarde 18–21, noche 21–6. */
export type Hora = 'alba' | 'dia' | 'tarde' | 'noche'
export function hora(hour = new Date().getHours()): Hora {
  if (hour >= 6 && hour < 9) return 'alba'
  if (hour >= 9 && hour < 18) return 'dia'
  if (hour >= 18 && hour < 21) return 'tarde'
  return 'noche'
}

/**
 * How this Mac confirms a sensitive action, as the desktop app tells it (desktop/src/main.ts, strongConfirm): Touch ID
 * when the Mac has it, otherwise the login password through macOS (a Mac mini without a Touch ID keyboard). Without
 * that answer: both.
 */
export function macProof(kind: unknown = (globalThis as { faroDesktop?: { strongProof?: unknown } }).faroDesktop?.strongProof): string {
  return kind === 'touchid' ? 'Touch ID' : kind === 'password' ? t('words.tuContrasenaDelMac') : t('words.touchIdOContrasena')
}
export const MAC_PROOF = macProof()

/** The five groups of hands (§3.6), with the human name of each tool id. `shell` and `mcp` are for the curious. */
export const TOOL_GROUPS: { id: string; title: string; tools: string[] }[] = [
  { id: 'organize', title: t('words.recordarYOrganizar'), tools: ['memory', 'tasks', 'notify', 'agents'] },
  { id: 'internet', title: t('words.internet'), tools: ['web', 'browser'] },
  { id: 'mac', title: t('words.tuMacYTusApps'), tools: ['mac', 'apps', 'mail', 'contacts', 'notes', 'messages', 'shortcuts'] },
  { id: 'money', title: t('words.dineroYCofre'), tools: ['payments', 'credentials', 'finance'] },
  { id: 'make', title: t('words.crearCosas'), tools: ['images', 'visuals', 'plugins'] },
]

export const TOOL_NAME: Record<string, string> = {
  memory: t('words.recordarCosasDeTi'),
  tasks: t('words.recordatoriosYTareas'),
  notify: t('words.avisarte'),
  agents: t('words.pedirAyudaAOtrosAgentes'),
  web: t('words.buscarEnInternet'),
  browser: t('words.usarUnNavegador'),
  mac: t('words.usarTuMac'),
  apps: t('words.abrirTusApps'),
  mail: t('words.correo'),
  contacts: t('words.contactos'),
  notes: t('words.notas'),
  messages: t('words.mensajes'),
  shortcuts: t('words.atajos'),
  payments: t('words.pagar'),
  credentials: t('words.usarElCofre'),
  finance: t('words.tusCuentas'),
  images: t('words.hacerImagenes'),
  visuals: t('words.tablasYGraficas'),
  plugins: t('words.crearHerramientas'),
  shell: t('words.terminal'),
  mcp: t('words.conexionesAvanzadas'),
}

export const toolName = (id: string) => TOOL_NAME[id] ?? id

/**
 * A conversation's title as a person would write it: no «[n caracteres más]», no markdown, no quotes, cut at
 * a word by 56 characters. Empty, «Sin título» or a repeat of `previous` becomes «Conversación de las 20:30».
 */
export function scrubTitle(title: string | null | undefined, at?: Date | string | number, previous?: string): string {
  let t = (title ?? '')
    .replace(/\[\s*\d+\s*caracteres? más\s*\]|\[\+\d+\]|\[\s*\d+\s*more characters?\s*\]/gi, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_#>~]+/g, '')
    .replace(/^["'«“‘\s]+|["'»”’\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (/^(sin t[ií]tulo|untitled)$/i.test(t)) t = ''
  if (t.length > 56) {
    const cut = t.slice(0, 56)
    const space = cut.lastIndexOf(' ')
    t = `${(space > 30 ? cut.slice(0, space) : cut).replace(/[,.;:\s]+$/, '')}…`
  }
  if (!t || (previous && t === previous)) return at !== undefined ? tr_('words.conversacionDeLas', { clock: clock(at instanceof Date || typeof at === 'number' ? at : new Date(at)) }) : tr_('words.conversacion')
  return t.charAt(0).toUpperCase() + t.slice(1)
}

// ── «Mientras tanto»: the day's done things as one sentence (§3.3) ──

/** Per kind: singular and plural noun phrases (the bold, linked part). `n` is how many. */
const done = (kind: string) => ({
  verb: t(`words.done_${kind}_verb` as 'words.done_answer_verb'),
  one: t(`words.done_${kind}` as 'words.done_answer', { n: 1 }),
  many: (n: number) => t(`words.done_${kind}` as 'words.done_answer', { n }),
})
export const DONE_PHRASES: Record<string, { verb: string; one: string; many: (n: number) => string }> = {
  answer: done('answer'),
  task: done('task'),
  table: done('table'),
  memory: done('memory'),
  image: done('image'),
  plugin: done('plugin'),
  reminder: done('reminder'),
  message: done('message'),
}

/** «terminé tu tabla, aprendí cinco cosas sobre ti y te hice una imagen». Parts: [verb, noun] in order. */
export function doneParts(counts: { kind: string; n: number }[]): { verb: string; noun: string; kind: string }[] {
  return counts
    .filter((c) => c.n > 0 && DONE_PHRASES[c.kind])
    .map((c) => {
      const p = DONE_PHRASES[c.kind]!
      return { kind: c.kind, verb: p.verb, noun: c.n === 1 ? p.one : p.many(c.n) }
    })
}

/** «Faro anotó una cosa sobre ti» · «Faro anotó 3 cosas sobre ti» (never «recuerdo(s)»). */
export function learnedLine(agent: string, n: number): string {
  return t('words.anoto', { agent, n })
}

