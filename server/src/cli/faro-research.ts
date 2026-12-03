#!/usr/bin/env node
/*
 * Standalone fast terminal CLI for Faro's Reddit & multi-scale web research engine.
 *
 * Usage:
 *   faro-research reddit search "<query>" [--sub mac,apple] [--sort relevance|top|new|comments] [--time day|week|month|year|all] [--min-score 10] [--comments] [--limit 10] [--json]
 *   faro-research reddit thread <url-or-id> [--limit 20] [--json]
 *   faro-research reddit sub <subreddit> [--sort hot|top|new|comments] [--time week] [--limit 15] [--json]
 *   faro-research reddit comments "<query>" --sub <subreddit> [--time month] [--limit 10] [--json]
 *   faro-research reddit find-subs "<prefix>" [--limit 10] [--json]
 *   faro-research web "<query>" [--query "<additional question>"]... [--scale quick|standard|deep|exhaustive] [--focus general|news|community|reddit|academic|code|reference] [--recency day|week|month|year|any] [--lang auto|es|en] [--json]
 */

import { runRedditResearch, type RedditAction, type RedditSort, type RedditTime } from '../tools/reddit.ts'
import { makeRedditDiscoverer, runWebResearch, type SearchFocus, type SearchLang, type SearchRecency, type SearchScale } from '../tools/web-research.ts'

const HELP = `Faro Research CLI — búsqueda web multi-escala y motor rápido de Reddit

Uso:
  faro-research reddit search "<consulta>" [--sub mac,apple] [--sort relevance|top|new|comments] [--time day|week|month|year|all] [--min-score N] [--comments] [--limit N] [--json]
  faro-research reddit thread <url-o-id> [--limit N] [--json]
  faro-research reddit sub <subreddit> [--sort hot|top|new|comments] [--time week] [--limit N] [--json]
  faro-research reddit comments "<consulta>" --sub <subreddit> [--time month] [--limit N] [--json]
  faro-research reddit find-subs "<prefijo>" [--limit N] [--json]

  faro-research web "<consulta>" [--query "<pregunta adicional>"]... [--scale quick|standard|deep|exhaustive] [--focus general|news|community|reddit|academic|code|reference] [--recency day|week|month|year|any] [--lang auto|es|en] [--extract N] [--json]
`

function parseFlags(argv: string[]) {
  const positional: string[] = []
  const queries: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i]!
    if (cur === '--query' || cur.startsWith('--query=')) {
      const next = argv[i + 1]
      if (cur.startsWith('--query=')) queries.push(cur.slice('--query='.length).trim())
      else if (next && !next.startsWith('--')) { queries.push(next.trim()); i++ }
      else queries.push('')
      continue
    }
    if (cur === '--json' || cur === '--comments' || cur === '-h' || cur === '--help') {
      flags[cur.replace(/^-+/, '')] = true
      continue
    }
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=')
      if (eq !== -1) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1)
      } else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[cur.slice(2)] = next
          i++
        } else {
          flags[cur.slice(2)] = true
        }
      }
      continue
    }
    positional.push(cur)
  }
  return { positional, flags, queries }
}

const strFlag = (flags: Record<string, string | boolean>, k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined)
const numFlag = (flags: Record<string, string | boolean>, k: string) => {
  const v = strFlag(flags, k)
  if (!v) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

async function main(): Promise<number> {
  const { positional, flags, queries } = parseFlags(process.argv.slice(2))
  if (flags.help || flags.h || !positional.length) {
    process.stdout.write(HELP)
    return 0
  }

  const domain = positional[0]!.toLowerCase()
  const asJson = flags.json === true

  if (domain === 'reddit') {
    const subcmd = (positional[1] ?? 'search').toLowerCase()
    const rest = positional.slice(2).join(' ').trim()
    const actionMap: Record<string, RedditAction> = {
      search: 'search',
      thread: 'thread',
      sub: 'subreddit',
      subreddit: 'subreddit',
      comments: 'comments',
      'find-subs': 'subreddits',
      subreddits: 'subreddits',
    }
    const action = actionMap[subcmd]
    if (!action) {
      process.stderr.write(`Subcomando Reddit desconocido: ${subcmd}\n\n${HELP}`)
      return 2
    }
    const res = await runRedditResearch({
      action,
      archiveKeywordSearch: true,
      query: action === 'subreddit' || action === 'thread' ? undefined : rest,
      subreddit: action === 'subreddit' ? rest || strFlag(flags, 'sub') : strFlag(flags, 'sub') ?? strFlag(flags, 'subreddit'),
      thread: action === 'thread' ? rest : strFlag(flags, 'thread'),
      sort: strFlag(flags, 'sort') as RedditSort | undefined,
      time: strFlag(flags, 'time') as RedditTime | undefined,
      minScore: numFlag(flags, 'min-score'),
      includeComments: flags.comments === true,
      limit: numFlag(flags, 'limit'),
      discoverUrls: makeRedditDiscoverer(undefined),
    })
    process.stdout.write(asJson ? `${JSON.stringify({ ok: true, ...res }, null, 2)}\n` : `${res.markdown}\n`)
    return 0
  }

  if (domain === 'web') {
    const query = positional.slice(1).join(' ').trim()
    if (!query) {
      process.stderr.write(`Falta la consulta.\n\n${HELP}`)
      return 2
    }
    if (queries.some(value => !value) || queries.length > 5) {
      process.stderr.write('Indica de una a cinco preguntas adicionales usando --query seguido de texto.\n')
      return 2
    }
    const validScales: readonly SearchScale[] = ['quick', 'standard', 'deep', 'exhaustive']
    const validFocus: readonly SearchFocus[] = ['general', 'news', 'community', 'reddit', 'academic', 'code', 'reference']
    const validRecency: readonly SearchRecency[] = ['day', 'week', 'month', 'year', 'any']
    const validLang: readonly SearchLang[] = ['es', 'en', 'auto']
    const rawScale = strFlag(flags, 'scale')
    const rawFocus = strFlag(flags, 'focus')
    const rawRecency = strFlag(flags, 'recency')
    const rawLang = strFlag(flags, 'lang')
    if (rawScale && !validScales.includes(rawScale as SearchScale)) {
      process.stderr.write(`Escala desconocida: ${rawScale} (usa: ${validScales.join(', ')})\n`)
      return 2
    }
    const res = await runWebResearch({
      query, queries,
      scale: (rawScale as SearchScale | undefined) ?? 'standard',
      focus: (rawFocus && validFocus.includes(rawFocus as SearchFocus) ? (rawFocus as SearchFocus) : 'general'),
      recency: (rawRecency && validRecency.includes(rawRecency as SearchRecency) ? (rawRecency as SearchRecency) : 'any'),
      lang: (rawLang && validLang.includes(rawLang as SearchLang) ? (rawLang as SearchLang) : 'auto'),
      domains: strFlag(flags, 'domains')?.split(',').map((s) => s.trim()).filter(Boolean),
      excludeDomains: strFlag(flags, 'exclude')?.split(',').map((s) => s.trim()).filter(Boolean),
      maxResults: numFlag(flags, 'limit'),
      extractTop: numFlag(flags, 'extract'),
    })
    process.stdout.write(asJson ? `${JSON.stringify({ ok: true, ...res }, null, 2)}\n` : `${res.content}\n`)
    return 0
  }

  process.stderr.write(`Comando desconocido: ${domain}\n\n${HELP}`)
  return 2
}

// The command has finished once its result is written. Provider lookup and keep-alive
// timers may otherwise keep a standalone CLI alive long after the last byte of JSON.
main().catch(err => {
  process.stderr.write(`Error: ${String(err?.message ?? err)}\n`)
  return 1
}).then(async code => {
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => stream.write('', () => resolve()))))
  process.exit(code)
})
