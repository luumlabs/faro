import type { Db } from '../db.ts'
import { log } from '../util.ts'
import { joinSections, normalize, profileSections, type Entity, type MemoryService, type ProfileSection } from './memory.ts'

/*
 * How memory reads to the person. Facts are stored in the third person ("Vive en Austin"): that is how every
 * agent reads them next to its own "Quién eres". The person reads them addressed to them ("Vives en Austin"),
 * so what she reads of a fact goes through `toSecondPerson`.
 *
 * The profile already speaks to the person, under «Sobre ti» (never «Quién eres», the agent's own heading).
 * `secondPersonProfile` rewrites a profile from before that rule once.
 */

// ── Third person → second person ────────────────────────────────────────────────────────────────────────────

/** Verbs facts usually start with: third person → second person. */
const VERBS: Record<string, string> = Object.fromEntries(
  (
    'es:eres está:estás va:vas ha:has ve:ves hace:haces fue:fuiste era:eras estaba:estabas tenía:tenías vivía:vivías trabajaba:trabajabas ' +
    'hizo:hiciste tuvo:tuviste estuvo:estuviste pudo:pudiste dijo:dijiste quiso:quisiste estudió:estudiaste cambió:cambiaste ' +
    'envió:enviaste inició:iniciaste limpió:limpiaste copió:copiaste anunció:anunciaste ' +
    'pidió:pediste eligió:elegiste siguió:seguiste consiguió:conseguiste prefirió:preferiste sintió:sentiste sirvió:serviste ' +
    'durmió:dormiste repitió:repetiste midió:mediste vistió:vestiste mintió:mentiste divirtió:divertiste convirtió:convertiste ' +
    'sugirió:sugeriste leyó:leíste oyó:oíste creyó:creíste cayó:caíste dio:diste vio:viste puso:pusiste vino:viniste supo:supiste ' +
    'trajo:trajiste condujo:condujiste anduvo:anduviste ' +
    'vive:vives tiene:tienes prefiere:prefieres quiere:quieres trabaja:trabajas estudia:estudias usa:usas habla:hablas viaja:viajas ' +
    'practica:practicas toma:tomas juega:juegas cocina:cocinas necesita:necesitas busca:buscas planea:planeas piensa:piensas ' +
    'espera:esperas odia:odias ama:amas entrena:entrenas camina:caminas cumple:cumples escucha:escuchas lleva:llevas paga:pagas ' +
    'compra:compras evita:evitas detesta:detestas visita:visitas llama:llamas bebe:bebes come:comes lee:lees corre:corres ' +
    'suele:sueles escribe:escribes sigue:sigues pide:pides conoce:conoces debe:debes puede:puedes sabe:sabes duerme:duermes ' +
    'asiste:asistes sufre:sufres comparte:compartes recibe:recibes mide:mides pesa:pesas desayuna:desayunas cena:cenas ' +
    'almuerza:almuerzas maneja:manejas conduce:conduces tiende:tiendes acostumbra:acostumbras celebra:celebras dirige:diriges ' +
    'enseña:enseñas vende:vendes administra:administras cuida:cuidas pertenece:perteneces colabora:colaboras regresa:regresas ' +
    'vuelve:vuelves empieza:empiezas termina:terminas cree:crees siente:sientes vota:votas gana:ganas ahorra:ahorras gasta:gastas'
  )
    .split(' ')
    .map((pair) => pair.split(':') as [string, string]),
)

/** "Le gusta" → "Te gusta": verbs that take the person as an indirect object. */
const DATIVE = new Set(
  'gusta gustan encanta encantan interesa interesan molesta molestan preocupa preocupan cuesta cuestan importa importan duele duelen cae caen apetece apetecen aburre aburren agobia agobian sienta sientan falta faltan toca'.split(
    ' ',
  ),
)

/** Words that can open a clause before the verb and stay as they are ("No vive…", "Ya no come…"). */
const LEAD = /^((?:(?:no|ya|también|tambien|siempre|nunca|casi|todavía|todavia|aún|aun|normalmente|a veces|cada día|cada dia|los \p{L}+)\s+)*)/iu

const keepCase = (model: string, word: string) => (model[0] && model[0] === model[0].toUpperCase() ? word[0]!.toUpperCase() + word.slice(1) : word)

function verbToSecond(word: string): string | undefined {
  const w = word.toLowerCase()
  if (VERBS[w]) return keepCase(word, VERBS[w]!)
  // Preterite: "Nació" → "Naciste", "Estudió" → "Estudiaste". A capitalized word ending in -ó is a verb.
  if (/^\p{Lu}/u.test(word) && w.length >= 4 && w.endsWith('ió')) return keepCase(word, `${w.slice(0, -2)}iste`)
  if (/^\p{Lu}/u.test(word) && w.length >= 4 && w.endsWith('ó')) return keepCase(word, `${w.slice(0, -1)}aste`)
  return undefined
}

/** The reflexive verb after "Se": "llama" → "llamas", "mudó" → "mudaste". */
function reflexiveToSecond(word: string): string {
  const w = word.toLowerCase()
  if (VERBS[w]) return VERBS[w]!
  if (w.endsWith('ió')) return `${w.slice(0, -2)}iste`
  if (w.endsWith('ó')) return `${w.slice(0, -1)}aste`
  return /[ae]$/.test(w) ? `${w}s` : w
}

/** One sentence. Returns it unchanged unless it clearly opens with the person as its subject. */
function convertSentence(sentence: string): string {
  const lead = sentence.match(LEAD)?.[1] ?? ''
  const rest = sentence.slice(lead.length)
  const m = rest.match(/^(\p{L}+)(\s+(\p{L}+))?/u)
  if (!m) return sentence
  const [first, , second] = [m[1]!, m[2], m[3]]
  const f = first.toLowerCase()
  const cap = (w: string) => (lead ? w : keepCase(first, w))
  let head: string | undefined
  let used = first.length
  let personal = false
  if ((f === 'su' || f === 'sus') && !lead) return `${cap(f === 'su' ? 'tu' : 'tus')}${rest.slice(first.length)}`
  if (f === 'le' && second && DATIVE.has(second.toLowerCase())) (head = `${cap('te')} ${second}`), (used = m[0].length), (personal = true)
  else if (f === 'se' && second) (head = `${cap('te')} ${reflexiveToSecond(second)}`), (used = m[0].length), (personal = true)
  else if ((f === 'ella' || f === 'él') && second && verbToSecond(second)) (head = cap(verbToSecond(second)!.toLowerCase())), (used = m[0].length), (personal = true)
  else if (verbToSecond(first)) (head = lead ? verbToSecond(first)!.toLowerCase() : verbToSecond(first)!), (personal = true)
  if (!personal || head === undefined) return relation(sentence)
  return `${lead}${head}${tail(rest.slice(used))}`
}

/**
 * The rest of a sentence whose subject is the person: possessives follow ("con su pareja" → "con tu pareja"),
 * and so do verbs joined by "y" ("y vive en Valencia" → "y vives en Valencia"). A "le" only when it is clearly the
 * person ("que le hablen", "y le gusta"): elsewhere it is usually someone else ("y le cuenta todo a su madre").
 */
function tail(text: string): string {
  let out = text.replace(/\b(su|sus)\b/g, (w) => (w === 'su' ? 'tu' : 'tus'))
  out = out.replace(/\b(que|no)\s+le\b/g, (_all, w: string) => `${w} te`)
  return out.replace(/(\s(?:y|e|pero|aunque)\s+)(\p{L}+)(\s+(\p{L}+))?/gu, (all, joint: string, word: string, gap: string | undefined, next: string | undefined) => {
    const w = word.toLowerCase()
    if (w === 'le' && next && DATIVE.has(next.toLowerCase())) return `${joint}te${gap}`
    if (w === 'se' && next) return `${joint}te ${reflexiveToSecond(next)}`
    return VERBS[w] ? `${joint}${VERBS[w]}${gap ?? ''}` : all
  })
}

/** "Ana es su hermana", "Luis, su hermano, vive en Lima": the possessive is the person's. */
function relation(sentence: string): string {
  return sentence.replace(/^(\p{Lu}\p{L}+(?:\s+\p{Lu}\p{L}+)?(?:\s+(?:es|son|era|fue|fueron)\s+|,\s+))(su|sus)\b/u, (_all, head: string, p: string) => `${head}${p === 'su' ? 'tu' : 'tus'}`)
}

/** "Vive en Austin con su pareja" → "Vives en Austin con tu pareja". Text that is not about the person stays. */
export function toSecondPerson(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const bullet = line.match(/^(\s*(?:[-*•]|\d+[.)])\s+)/)?.[1] ?? ''
      const body = line.slice(bullet.length)
      // Sentences: split after . ! ? or ; and keep the separators.
      const parts = body.split(/((?<=[.!?;])\s+)/)
      return bullet + parts.map((p, i) => (i % 2 ? p : convertSentence(p))).join('')
    })
    .join('\n')
}

/** Straight quotes become «». Inline code (`…`) is left alone. */
export function guillemets(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/"([^"\n]+)"/g, '«$1»').replace(/[“]([^”\n]+)[”]/g, '«$1»')))
    .join('')
}

/** Internal ids (mem_…, tsk_…) never reach the person. */
const stripIds = (text: string) => text.replace(/\s*[([]?\b(?:mem|tsk|cnv|epi|ent|apr|act)_[a-z0-9]{6,}\b[)\]]?/g, '').replace(/\s+([.,;:])/g, '$1')

/** What Memoria shows for a fact. */
export const displayText = (content: string) => guillemets(toSecondPerson(stripIds(content.trim())))

/** A fact about someone else as the profile says it, but for their name (memoryText). */
export const aboutText = (content: string) => guillemets(stripIds(content.trim()))

/** A fact about someone else must never turn into «you …» or lose the identity it belongs to. */
export function memoryText(content: string, subject?: Pick<Entity, 'name'>): string {
  if (!subject) return displayText(content)
  const text = aboutText(content)
  const name = normalize(subject.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = new RegExp(`(?:^|[^\\p{L}\\p{N}])${name}(?:$|[^\\p{L}\\p{N}])`, 'u').test(normalize(text))
  return named ? text.replace(/^Su\b/, 'Tu').replace(/^Sus\b/, 'Tus') : `${subject.name}: ${text}`
}

// ── The profile, in the second person ───────────────────────────────────────────────────────────────────────

export interface Person {
  name: string
  city: string
}

const HEADINGS: [RegExp, string][] = [
  [/^qui[eé]n (es|eres)$/i, 'Sobre ti'],
  [/^sobre (mi|tu|su|la) persona$/i, 'Sobre ti'],
  [/^sobre (él|ella)$/i, 'Sobre ti'],
  [/^sus personas$/i, 'Tus personas'],
  [/^lo que prefiere$/i, 'Lo que prefieres'],
  [/^c[oó]mo ayudarl[ea]$/i, 'Cómo ayudarte'],
  [/^sus rutinas y metas$/i, 'Rutinas y metas'],
  [/^sus (gustos|preferencias|metas|rutinas)$/i, 'Tus $1'],
]

const renameHeading = (title: string) => {
  for (const [re, to] of HEADINGS) if (re.test(title.trim())) return title.trim().replace(re, to)
  return title
}

const TIME_ZONE = /zona horaria|huso horario/i

/** One profile line: the time zone goes (it is not about the person), the rest turns to «tú». */
function voiceLine(line: string): string | null {
  if (/^\s*(?:[-*•]\s+)?(?:(?:tu|su)\s+)?(?:zona horaria|huso horario)\b/i.test(line)) return null
  let out = line
    .replace(/\s*\((?:[^()]*(?:zona horaria|huso horario)[^()]*|\p{Lu}\p{L}+\/[\p{L}_]+(?:\/[\p{L}_]+)?)\)/giu, '')
    .replace(/\s*[,;]?\s*(?:con |en (?:la )?|y )?(?:tu |su )?(?:zona horaria|huso horario)\s*:?\s*(?:es\s+)?[\p{L}_]+\/[\p{L}_/+-]+/giu, '')
  if (TIME_ZONE.test(out) && out.replace(/[\s\-*•.]/g, '').length < 4) return null
  out = toSecondPerson(out)
  return out
}

/**
 * A profile written before «Sobre ti»: the old H1 goes, headings speak to the person, third-person lines
 * become second person and the time zone leaves. Sections the person wrote keep their words; only their
 * heading may be renamed, and `locked` follows the new name.
 */
export function secondPersonProfile(content: string, locked: string[] = []): { content: string; locked: string[] } {
  const out: ProfileSection[] = []
  const nextLocked = new Set(locked)
  for (const s of profileSections(content)) {
    const title = s.title ? renameHeading(s.title) : ''
    const mine = !!s.title && locked.includes(s.title)
    if (mine && title !== s.title) (nextLocked.delete(s.title), nextLocked.add(title))
    const body = mine
      ? s.body
      : s.body
          .split('\n')
          .map(voiceLine)
          .filter((l): l is string => l !== null)
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
    const same = title ? out.find((o) => o.title === title) : undefined
    if (same) {
      const seen = new Set(same.body.split('\n').map(normalize))
      same.body = [same.body, ...body.split('\n').filter((l) => !seen.has(normalize(l)))].join('\n').trim()
    } else out.push({ title, body })
  }
  return { content: joinSections(out.filter((s) => s.title || s.body)), locked: [...nextLocked] }
}

/**
 * The name and the city go under «Sobre ti», in one sentence: «Te llamas Ana y vives en Madrid.» Older lines
 * (including third-person ones) are replaced, and an old «Quién es»/«Quién eres» heading becomes «Sobre ti».
 */
export function withPerson(profile: { content: string; version: number }, p: Person): string {
  const line = p.city ? `Te llamas ${p.name} y vives en ${p.city}.` : `Te llamas ${p.name}.`
  if (!profile.version) return `## Sobre ti\n${line}`
  const sections: ProfileSection[] = []
  for (const s of profileSections(profile.content.replace(/^#\s+Sobre (?:mi|tu|su|la) persona\s*$/im, ''))) {
    const title = s.title && renameHeading(s.title) === 'Sobre ti' ? 'Sobre ti' : s.title
    let body = s.body.replace(/^(?:[-*]\s+)?(?:Se llama|Te llamas)\b.*(?:\n|$)/gm, '')
    if (p.city) body = body.replace(/^(?:[-*]\s+)?(?:Vive|Vives) en\b.*(?:\n|$)/gm, '')
    body = body.trim()
    const same = title ? sections.find((x) => x.title === title) : undefined
    if (same) same.body = [same.body, body].filter(Boolean).join('\n')
    else if (body || title === 'Sobre ti') sections.push({ title, body })
  }
  const about = sections.find((s) => s.title === 'Sobre ti')
  if (about) about.body = [line, about.body].filter(Boolean).join('\n')
  else sections.unshift({ title: 'Sobre ti', body: line })
  return joinSections(sections)
}

/**
 * Once per install: a profile written before «Sobre ti» (an H1 «Sobre mi persona», «Quién es», «Se llama…»,
 * the time zone) is rewritten in the second person. Sections the person wrote keep their words.
 */
export function migrateProfileVoice(app: { db: Db; memory: MemoryService }) {
  if (app.db.setting('upgrade.profile.v2', false)) return
  try {
    const profile = app.memory.profile()
    if (profile.version) {
      const next = secondPersonProfile(profile.content, profile.locked)
      if (next.content.trim() && next.content !== profile.content) app.memory.setProfile(next.content)
      if (next.locked.join('\n') !== profile.locked.join('\n')) app.db.setSetting('memory.profileLocked', next.locked)
    }
  } catch (e: any) {
    log.warn('profile voice:', e.message)
  }
  app.db.setSetting('upgrade.profile.v2', true)
}
