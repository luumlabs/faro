import type { SearchHit } from './web-research.ts'

export const newsAgencies = ['Reuters', 'Associated Press', 'AFP', 'EFE'] as const
export type NewsAgency = (typeof newsAgencies)[number]
type Reading = { url: string; excerpt: string; newsAgency?: NewsAgency }

function agencyName(value: string): NewsAgency | undefined {
  switch (value.trim().toLowerCase()) {
    case 'reuters': return 'Reuters'
    case 'ap': case 'associated press': case 'the associated press': return 'Associated Press'
    case 'afp': case 'agence france-presse': return 'AFP'
    case 'efe': case 'agencia efe': return 'EFE'
  }
}

/** Only the publisher’s byline and the opening of the story may identify its wire service. */
export function articleAgency(byline: string | undefined, body: string): NewsAgency | undefined {
  const credit = (byline ?? '').trim().replace(/^(?:by|por)\s+/i, '')
  let signed = agencyName(credit)
  if (credit && !signed) {
    const byReporter = /^([\p{Lu}][\p{L}’'-]+(?:\s+[\p{Lu}][\p{L}’'-]+){1,3})(?:,\s*|\s+[|/]\s+)(.+)$/u.exec(credit)
    if (!byReporter || /photo|image|picture|foto|imagen|credit|crédito|\b(?:AFP|EFE|AP|Reuters)\b/i.test(byReporter[1]!)) return
    signed = agencyName(byReporter[2]!)
    if (!signed) return
  }
  const lead = body.slice(0, 1600).split(/\n+/).map(line => line.trim()).filter(line =>
    line && !/^(?:#|Autor:|Fecha:|\d+ min de lectura|\[Imagen:)/.test(line))
  let agency = signed
  for (const line of lead.slice(0, 2)) {
    const lineCredit = /^(?:by|por)\s+(Reuters|(?:the )?Associated Press|AFP|EFE)$/i.exec(line)
    const dateline = /^(?:(?:[\p{Lu}][\p{Lu}\p{M} .,/'’-]{1,55})(?:,?\s+[A-Z][a-z]{2,8}\.?\s+\d{1,2})?\s*)?\((Reuters|AP|AFP|EFE)\)\s*[-–—]/u.exec(line)
    const stated = agencyName((lineCredit ?? dateline)?.[1] ?? '')
    if (stated && agency && stated !== agency) return
    agency ??= stated
    if (!lineCredit) break
  }
  return agency
}

const gatePrompt = /^(?:(?:please )?(?:log in|sign in|subscribe) to (?:see licensed content|continue reading|read (?:(?:the |this )?(?:full )?)?(?:article|story))|(?:suscr[ií]bete|inicia sesi[oó]n) para (?:seguir leyendo|continuar leyendo|leer (?:este |el )(?:art[ií]culo|reportaje)))(?:[.!?:]|$)/i

export function newsAccessGate(title: string, text: string): boolean {
  if (/^(?:access denied|just a moment(?:…|\.{3})?|sign in to continue|acceso denegado|inicia sesi[oó]n para continuar)[.!]?$/i.test(title.trim())) return true
  const lines = text.slice(0, 5000).split(/\n+/).map(line => line.replace(/^#{1,6}\s+/, '').trim())
    .filter(line => line && line !== title.trim() && !/^(?:Autor:|Fecha:|\d+ min de lectura|(?:by|por)\s+\S+(?:\s+\S+){0,4}$)/i.test(line))
  if (gatePrompt.test(title.trim()) || gatePrompt.test(lines[0] ?? '')) return true
  // A short teaser followed by a subscription form still gives no access to the article.
  return (lines[0]?.length ?? 0) < 200 && gatePrompt.test(lines[1] ?? '') &&
    /\b(?:subscriber|subscription|membership|billing|suscripci[oó]n|suscriptor|facturaci[oó]n)\b/i.test(lines.slice(1, 4).join(' '))
}

function proseSentences(text: string): Set<string> {
  const prose = text.replace(/“[^”]*”|«[^»]*»|‘[\s\S]*?’(?!\p{L})|"[^"]*"|(?<![\p{L}\p{N}])'[^']+'(?![\p{L}\p{N}])/gu, ' ')
    .split(/\n+/).filter(line => !/^\s*(?:>|#|Autor:|Fecha:|\[Imagen:|©|Copyright|Read more|All rights reserved)/i.test(line))
  const sentences = prose.flatMap(line => line.split(/(?<=[.!?])\s+/u))
  return new Set(sentences.map(sentence => (sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' '))
    .filter(sentence => sentence.split(' ').length >= 10))
}

function sharedProse(left: Set<string>, right: Set<string>): boolean {
  const same = [...left].filter(line => right.has(line))
  return same.length >= 2 && same.length >= Math.min(left.size, right.size) / 2 && same.join(' ').split(' ').length >= 40
}

export function agenciesInQuery(query: string): NewsAgency[] {
  return newsAgencies.filter(agency => new RegExp('\\b' + agency + '\\b', 'i').test(query) ||
    (agency === 'Associated Press' && /\bAP\b/.test(query)))
}

export function newsAttribution(readings: Reading[], hits: SearchHit[], requested: readonly NewsAgency[] = []): string[] {
  const notes: string[] = []
  for (const agency of newsAgencies) {
    const stories = readings.filter(r => r.newsAgency === agency)
      .map(r => ({host: new URL(r.url).hostname, sentences: proseSentences(r.excerpt)}))
    if (stories.length) {
      const hosts = [...new Set(stories.map(story => story.host))]
      notes.push('Crédito editorial en las páginas leídas · ' + agency + ' · ' + hosts.join(', '))
      const pairs = new Set<string>()
      for (const [i, left] of stories.entries()) {
        for (const right of stories.slice(i + 1)) {
          if (left.host !== right.host && sharedProse(left.sentences, right.sentences)) {
            pairs.add([left.host, right.host].sort().join(' y '))
          }
        }
      }
      for (const pair of pairs) {
        notes.push('El texto atribuido a ' + agency + ' se reproduce en ' + pair + '. Cuenta como una sola fuente para el pasaje compartido.')
      }
    } else if (requested.includes(agency)) {
      const indexed = hits.some(h => h.source === 'google-news' && agencyName(/^Fuente:\s*(.+)$/i.exec(h.snippet)?.[1] ?? '') === agency)
      notes.push(agency + (indexed ? ' · atribución del índice. Sin pasaje leído con crédito confirmado.' : ' · sin pasaje leído con crédito confirmado.'))
    }
  }
  return notes
}
