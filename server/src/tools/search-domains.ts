/** Search scopes are hostnames. Keep a requested subdomain at every layer, including "www". */
function hostname(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return
  const host = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '')
  if (!/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+$/.test(host)) return
  if (/^[\d.]+$/.test(host) || /(^|\.)(localhost|local|internal|home\.arpa|ts\.net)$/.test(host)) return
  return host
}

/** Compatibility with the domain displayed in the tool description. Routing uses the original hostname. */
export function cleanDomainFilter(raw: unknown): string | undefined {
  return hostname(raw)?.replace(/^www\./,'')
}

export const withinDomain = (host: string, domain: string) => host === domain || host.endsWith('.' + domain)

export function matchesDomains(url: string, domains?: string[], excluded?: string[]): boolean {
  let host: string
  try { host = new URL(url).hostname } catch { return false }
  return (!domains?.length || domains.some(d => withinDomain(host,d))) && !excluded?.some(d => withinDomain(host,d))
}

export function searchDomainScope(query: string, allowed: string[] = [], denied: string[] = []) {
  let invalid = false
  const hosts = (raw: string[]) => raw.flatMap(value => {
    const host = hostname(value)
    if (!host) invalid = true
    return host ? [host] : []
  })
  const includes: string[] = [], excludes: string[] = []
  const topic = query.replace(/(^|[\s(])(-?)site:([^\s()]+)(?:\s+OR(?=\s+-?site:))?/gi, (_all, prefix: string, minus: string, value: string) => {
    const list = minus ? excludes : includes
    list.push(...hosts([value]))
    return prefix
  }).replace(/\(\s*(?:OR\s*)*\)/gi,' ').replace(/\s+/g,' ').trim()
  const requested = hosts(allowed)
  const excludeDomains = [...new Set([...hosts(denied), ...excludes])]
  // Each group is a union. Intersecting two suffixes selects their narrower subtree, or no host at all.
  const overlap = requested.length && includes.length
    ? requested.flatMap(left => includes.flatMap(right => withinDomain(left,right) ? [left] : withinDomain(right,left) ? [right] : []))
    : [...requested, ...includes]
  const domains = [...new Set(overlap)].filter(host => !excludeDomains.some(d => withinDomain(host,d)))
  const empty = invalid || (!!(requested.length || includes.length) && !domains.length)
  return { topic, domains, excludeDomains, empty, accept: (url: string) => !empty && matchesDomains(url,domains,excludeDomains) }
}

/** Keep question indices identical in a running search and in the receipt recovered after a restart. */
export function researchQueryScopes(query: string, extra: unknown[], allowed: string[], denied: string[], maxQueries: number) {
  const scope = searchDomainScope(query, allowed, denied)
  const allQueries = [query, ...extra.map(q => String(q ?? ''))].map(q => q.trim())
    .filter((q, i, rows) => q && rows.findIndex(s => s.toLowerCase() === q.toLowerCase()) === i)
    .slice(0, maxQueries)
  const localScopes = allQueries.map((q, i) => i === 0 ? scope : searchDomainScope(q, scope.domains, scope.excludeDomains))
    .filter(s => !s.empty)
  return { scope, allQueries, localScopes }
}
