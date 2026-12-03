import { releaseCards, releaseKey, requestedRelease, validReleaseKey } from './software-release.ts'
import { newsAgencies, newsAttribution, type NewsAgency } from './news-attribution.ts'
import { newsCardsForMonths, revisionCoverage } from './news-revisions.ts'
import { newsCardsForDay } from './news-editions.ts'
import { isIP } from 'node:net'
import { isPrivateAddress } from './netguard.ts'
import { extractRedditPostId, redditCommentKey } from './reddit.ts'
import type { SearchHit } from './web-research.ts'

export const recoverySources = ['publisher-archive', 'google-news', 'duckduckgo', 'openalex', 'stackoverflow', 'hackernews', 'wikipedia'] as const
export type RecoverySource = (typeof recoverySources)[number]

export interface ResearchSnapshot {
  version: 1
  requestKey: string
  stage: 'discovery' | 'reading'
  resumed: boolean
  questionCount?: number
  newsDay?: string
  newsMonths?: string[]
  requestedAgencies?: NewsAgency[]
  completed?: { source: RecoverySource; question: number }[]
  elapsedMs?: number
  withdrawnReddit?: string[] | 'all'
  redditStatus?: 'matched' | 'empty' | 'unavailable' | 'excluded'
  hits: { hit: SearchHit; questions: number[] }[]
  attempts: { url: string; status: 'started' | 'missed'; detail?: string }[]
  readings: { requestedUrl: string; url: string; title: string; excerpt: string; question: number; verifiedRelease?: string; verifiedForDay?: string; newsAgency?: NewsAgency }[]
}
export interface ResearchRecovery {
  previous?: ResearchSnapshot
  save: (value: ResearchSnapshot) => boolean | void
}
export const MAX_RESEARCH_SNAPSHOT_BYTES = 192 * 1024
// Three community scans of up to 170 records plus a batch hydration fit individually.
const maxWithdrawals = 600
const maxHits = 60
const maxQuestions = 6
const maxReads = 5
const maxAttempts = maxReads + 2
const secret =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:authorization|proxy-authorization)\s*:\s*(?:basic|bearer)\s+\S+|\b(?:cookie|set-cookie)\s*:\s*[^\s;=]+=[^\s;]+|\b(?:Bearer\s+[A-Za-z0-9._~-]{12,}|(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[bprs]-)[A-Za-z0-9_-]{12,})/i

function safeText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !secret.test(value)
}

function safeUrl(value: unknown): value is string {
  if (!safeText(value, 8192)) return false
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return false
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (
    !/^https?:$/.test(u.protocol) ||
    u.username ||
    u.password ||
    /(^|\.)(localhost|local|internal|home\.arpa|ts\.net)$/i.test(host)
  )
    return false
  if (isIP(host) ? isPrivateAddress(host) : !host.includes('.')) return false
  const sensitiveKey =
    /(?:^|[-_])(?:token|sig|signature|apikey|api[-_]?key|awsaccesskeyid|googleaccessid|password|passwd|secret|credential|authorization|code)(?:$|[-_])/i
  return ![...u.searchParams.keys(), ...new URLSearchParams(u.hash.slice(1)).keys()].some((k) => sensitiveKey.test(k))
}

function object(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((k) => keys.includes(k))
}
function question(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < maxQuestions
}

const hitKeys = ['title', 'url', 'snippet', 'source', 'published', 'meta', 'weight', 'redditEvidence', 'evidenceProvider']
function validHit(value: unknown): value is SearchHit {
  return (
    object(value, hitKeys) &&
    safeText(value.title, 400) &&
    safeUrl(value.url) &&
    safeText(value.snippet, 700) &&
    safeText(value.source, 80) &&
    /^[a-z0-9][a-z0-9:_-]*$/i.test(value.source) &&
    (value.meta === undefined || safeText(value.meta, 320)) &&
    (value.evidenceProvider === undefined || safeText(value.evidenceProvider, 100)) &&
    (value.published === undefined || safeText(value.published, 80)) &&
    (value.weight === undefined ||
      (typeof value.weight === 'number' && Number.isFinite(value.weight) && value.weight >= 0 && value.weight <= 10)) &&
    (value.redditEvidence === undefined || value.redditEvidence === 'archive' || value.redditEvidence === 'index')
  )
}

function boundedHit(raw: SearchHit): SearchHit | undefined {
  const hit: SearchHit = { title: raw.title.slice(0, 400), url: raw.url, snippet: raw.snippet.slice(0, 700), source: raw.source }
  if (raw.published) hit.published = raw.published
  if (raw.meta) hit.meta = raw.meta.slice(0, 320)
  if (raw.weight !== undefined) hit.weight = raw.weight
  if (raw.evidenceProvider) hit.evidenceProvider = raw.evidenceProvider
  if (raw.redditEvidence) hit.redditEvidence = raw.redditEvidence
  return validHit(hit) ? hit : undefined
}

export function withdrawnRedditUrl(withdrawn: ResearchSnapshot['withdrawnReddit'] | ReadonlySet<string>, url: string): boolean {
  if (!withdrawn) return false
  const postId = extractRedditPostId(url)
  if (!postId) return false
  if (withdrawn === 'all') return true
  const contains = (key: string) => Array.isArray(withdrawn) ? withdrawn.includes(key) : withdrawn.has(key)
  if (contains(postId)) return true
  try {
    const comment = redditCommentKey(new URL(url))
    return !!comment && contains(comment)
  } catch {
    return false
  }
}

export function parseResearchSnapshot(input: unknown): ResearchSnapshot | undefined {
  if (
    !object(input, [
      'version',
      'requestKey',
      'stage',
      'resumed',
      'questionCount',
      'newsDay',
      'newsMonths',
      'requestedAgencies',
      'completed',
      'elapsedMs',
      'redditStatus',
      'withdrawnReddit',
      'hits',
      'attempts',
      'readings',
    ]) ||
    input.version !== 1 ||
    (input.requestedAgencies !== undefined && (!Array.isArray(input.requestedAgencies) || input.requestedAgencies.length > newsAgencies.length ||
      !input.requestedAgencies.every(a => newsAgencies.some(agency => a === agency)) || new Set(input.requestedAgencies).size !== input.requestedAgencies.length)) ||
    (input.newsMonths !== undefined && (input.newsDay !== undefined || input.questionCount !== 1 || !Array.isArray(input.newsMonths) ||
      input.newsMonths.length !== 2 || !input.newsMonths.every(m => typeof m === 'string' && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(m)) ||
      input.newsMonths[0] >= input.newsMonths[1])) ||
    (input.newsDay !== undefined && (typeof input.newsDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.newsDay) || input.questionCount !== 1)) ||
    !safeText(input.requestKey, 64) ||
    !/^[a-f0-9]{64}$/.test(input.requestKey) ||
    (input.stage !== 'discovery' && input.stage !== 'reading') ||
    typeof input.resumed !== 'boolean' ||
    (input.elapsedMs !== undefined &&
      !(
        typeof input.elapsedMs === 'number' &&
        Number.isInteger(input.elapsedMs) &&
        input.elapsedMs >= 0 &&
        input.elapsedMs <= 30_000
      )) ||
    (input.withdrawnReddit !== undefined && input.withdrawnReddit !== 'all' &&
      (!Array.isArray(input.withdrawnReddit) || input.withdrawnReddit.length > maxWithdrawals ||
        !input.withdrawnReddit.every(id => typeof id === 'string' && /^[a-z0-9]{5,10}(?:\/[a-z0-9]{1,32})?$/.test(id)) ||
        new Set(input.withdrawnReddit).size !== input.withdrawnReddit.length)) ||
    (input.redditStatus !== undefined &&
      (typeof input.redditStatus !== 'string' ||
        !['matched', 'empty', 'unavailable', 'excluded'].includes(input.redditStatus))) ||
    (input.questionCount !== undefined && (typeof input.questionCount !== 'number' || !question(input.questionCount - 1))) ||
    !Array.isArray(input.hits) ||
    input.hits.length > maxHits ||
    !Array.isArray(input.attempts) ||
    input.attempts.length > maxAttempts ||
    !Array.isArray(input.readings) ||
    input.readings.length > maxReads
  )
    return
  const inRange = (n: unknown) => question(n) && n < Number(input.questionCount ?? maxQuestions)
  if (
    input.completed !== undefined &&
    (!Array.isArray(input.completed) ||
      input.completed.length > maxQuestions * recoverySources.length ||
      !input.completed.every(
        (row) => object(row, ['source', 'question']) && recoverySources.some((s) => row.source === s) && inRange(row.question),
      ))
  )
    return
  if (
    !input.hits.every(
      (row) =>
        object(row, ['hit', 'questions']) &&
        validHit(row.hit) &&
        Array.isArray(row.questions) &&
        row.questions.length <= maxQuestions &&
        row.questions.every(inRange),
    )
  )
    return
  if (
    !input.attempts.every(
      (row) =>
        object(row, ['url', 'status', 'detail']) &&
        safeUrl(row.url) &&
        (row.status === 'started' || row.status === 'missed') &&
        (row.detail === undefined || (safeText(row.detail, 80) && /^lectura sin pasaje(?: · (?:(?:ruta abreviada del editor · )?HTTP [1-5]\d\d|acceso limitado por el editor|artículo sin confirmar|edición del archivo sin confirmar|edición de software sin confirmar|no se pudo confirmar la fecha solicitada))?$/.test(row.detail))),
    )
  )
    return
  if (
    !input.readings.every(
      (row) =>
        object(row, ['requestedUrl', 'url', 'title', 'excerpt', 'question', 'verifiedForDay', 'newsAgency', 'verifiedRelease']) &&
        (row.verifiedRelease === undefined || validReleaseKey(row.verifiedRelease)) &&
        (row.newsAgency === undefined || newsAgencies.some(agency => agency === row.newsAgency)) &&
        (row.verifiedForDay === undefined || (typeof row.verifiedForDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.verifiedForDay))) &&
        safeUrl(row.requestedUrl) &&
        safeUrl(row.url) &&
        safeText(row.title, 240) &&
        safeText(row.excerpt, 2_800) &&
        !!row.excerpt &&
        inRange(row.question),
    )
  )
    return
  if (input.stage === 'discovery' && input.attempts.length) {
    // Only curated documentation can be read while the other discovery sources are still running.
    const docs = new Set(input.hits.filter(row => (row.hit as SearchHit).source.startsWith('official-docs:')).map(row => (row.hit as SearchHit).url))
    if (input.attempts.some(row => !docs.has(row.url))) return
  }
  const urls = new Set(input.hits.map((row) => (row.hit as SearchHit).url))
  const attempted = new Set(input.attempts.map((row) => row.url))
  if (input.attempts.some((row) => !urls.has(row.url)) || input.readings.some((row) => !attempted.has(row.requestedUrl))) return
  const withdrawn = input.withdrawnReddit as ResearchSnapshot['withdrawnReddit']
  if (withdrawn && ([...urls].some(url => withdrawnRedditUrl(withdrawn, url)) ||
    input.readings.some(row => withdrawnRedditUrl(withdrawn, String(row.url))))) return
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_RESEARCH_SNAPSHOT_BYTES) return
  return input as unknown as ResearchSnapshot
}

export class ResearchJournal {
  readonly state: ResearchSnapshot
  readonly opened: boolean
  private readonly store: ResearchRecovery['save']
  private readonly start = performance.now()
  private readonly priorMs: number
  constructor(requestKey: string, total: number, store: ResearchRecovery['save'], previous?: ResearchSnapshot, newsDay?: string, months?: string[], requestedAgencies: NewsAgency[] = []) {
    this.state = previous
      ? structuredClone(previous)
      : { version: 1, requestKey, stage: 'discovery', resumed: false, hits: [], attempts: [], readings: [] }
    this.state.questionCount = Math.max(1, total)
    if (requestedAgencies.length) this.state.requestedAgencies = requestedAgencies
    if (newsDay && total === 1) this.state.newsDay = newsDay
    else if (months && total === 1) this.state.newsMonths = months
    if (previous) this.state.resumed = true
    this.store = store
    this.priorMs = previous?.elapsedMs ?? 0
    this.opened = this.publish()
  }
  private publish() {
    this.state.elapsedMs = Math.min(30_000, this.priorMs + Math.floor(performance.now() - this.start))
    return this.store(structuredClone(this.state)) !== false
  }

  remember(hits: SearchHit[], questionIndex: number, completed?: RecoverySource) {
    if (this.state.stage !== 'discovery') return
    let changed = false
    if (completed) {
      const sources = (this.state.completed ??= [])
      if (!sources.some((row) => row.question === questionIndex && row.source === completed)) {
        sources.push({ question: questionIndex, source: completed })
        changed = true
      }
    }
    for (const raw of hits) {
      const hit = boundedHit(raw)
      if (!hit) continue
      // Unverified index links can be disproved by the archive while discovery is still running.
      if (/(^|\.)(reddit\.com|redd\.it)$/.test(new URL(hit.url).hostname)) continue
      const prior = this.state.hits.find((row) => row.hit.url === hit.url && row.hit.source === hit.source)
      if (prior) {
        if (!prior.questions.includes(questionIndex)) {
          prior.questions.push(questionIndex)
          changed = true
        }
      } else if (this.state.hits.length < maxHits) {
        this.state.hits.push({ hit, questions: [questionIndex] })
        // Reserve room for the requested and final URLs of seven attempts and five excerpts.
        if (Buffer.byteLength(JSON.stringify(this.state)) > MAX_RESEARCH_SNAPSHOT_BYTES / 2) this.state.hits.pop()
        else changed = true
      }
    }
    if (changed) this.publish()
  }

  archiveBatch(rows: { id: string; removed?: boolean; hit?: SearchHit; questions: number[] }[], limit = 20) {
    if (this.state.stage !== 'discovery' || !rows.length) return
    const withdrawn = new Set(this.state.withdrawnReddit === 'all' ? [] : this.state.withdrawnReddit)
    const affected = new Set<string>()
    const ineligible = new Set<string>()
    for (const row of rows) {
      affected.add(row.id)
      if (!row.hit) ineligible.add(row.id)
      if (row.removed) withdrawn.add(row.id)
    }
    const previous = this.state.withdrawnReddit
    if (previous !== 'all' && withdrawn.size) {
      // If a malformed oversized archive response exhausts the budget, fail closed for Reddit only.
      this.state.withdrawnReddit = withdrawn.size > maxWithdrawals ? 'all' : [...withdrawn]
    }
    const retained = this.state.hits.filter(({ hit }) => {
      const id = extractRedditPostId(hit.url)
      if (!id) return true
      const key = redditCommentKey(new URL(hit.url)) ?? id
      return !affected.has(key) && !ineligible.has(id) && !withdrawnRedditUrl(this.state.withdrawnReddit, hit.url)
    })
    const changed = retained.length !== this.state.hits.length ||
      (previous !== 'all' && withdrawn.size !== (previous?.length ?? 0))
    const archive = retained.filter(row => row.hit.redditEvidence === 'archive')
    const known = archive.length
    for (const row of rows) {
      if (!row.hit || row.hit.redditEvidence !== 'archive' ||
        withdrawnRedditUrl(this.state.withdrawnReddit, row.hit.url)) continue
      const hit = boundedHit(row.hit)
      if (!hit) continue
      const key = redditCommentKey(new URL(hit.url)) ?? extractRedditPostId(hit.url)
      if (key === row.id) archive.push({hit, questions: row.questions})
    }
    if (changed || archive.length !== known) {
      // Under the same result budget, a recovered passage is more useful than a title-only card.
      const value = (hit: SearchHit) => !hit.snippet ? 0 : redditCommentKey(new URL(hit.url)) ? 2 : 1
      archive.sort((a, b) => value(b.hit) - value(a.hit))
      this.state.hits = retained.filter(row => row.hit.redditEvidence !== 'archive')
      for (const row of archive.slice(0, limit)) {
        if (this.state.hits.length >= maxHits) break
        this.state.hits.push(row)
        if (Buffer.byteLength(JSON.stringify(this.state)) > MAX_RESEARCH_SNAPSHOT_BYTES / 2) this.state.hits.pop()
      }
      this.state.redditStatus = this.state.hits.some(row => row.hit.redditEvidence === 'archive') ? 'matched' : 'unavailable'
      this.publish()
    }
  }

  ranked(ranked: SearchHit[], origins: (hit: SearchHit) => number[], redditStatus: ResearchSnapshot['redditStatus']) {
    this.state.redditStatus = redditStatus
    this.state.stage = 'reading'
    this.state.hits = []
    for (const raw of ranked.slice(0, maxHits)) {
      if (withdrawnRedditUrl(this.state.withdrawnReddit, raw.url)) continue
      const hit = boundedHit(raw)
      if (!hit) continue
      this.state.hits.push({ hit, questions: origins(hit) })
      if (Buffer.byteLength(JSON.stringify(this.state)) > MAX_RESEARCH_SNAPSHOT_BYTES / 2) this.state.hits.pop()
    }
    const selected = new Set(this.state.hits.map(row => row.hit.url))
    this.state.attempts = this.state.attempts.filter(row => selected.has(row.url))
    this.state.readings = this.state.readings.filter(row => selected.has(row.requestedUrl))
    this.publish()
  }

  attempt(url: string) {
    if (
      this.state.attempts.some((row) => row.url === url) ||
      !this.state.hits.some((row) => row.hit.url === url) ||
      this.state.attempts.length >= maxAttempts
    )
      return
    this.state.attempts.push({ url, status: 'started' })
    if (Buffer.byteLength(JSON.stringify(this.state)) > MAX_RESEARCH_SNAPSHOT_BYTES - 1024) this.state.attempts.pop()
    else this.publish()
  }
  miss(url: string, detail: string) {
    const row = this.state.attempts.find((row) => row.url === url)
    if (row) {
      row.status = 'missed'
      row.detail = detail
      this.publish()
    }
  }
  read(requestedUrl: string, page: { url: string; title: string; excerpt: string; verifiedRelease?: string; verifiedForDay?: string; newsAgency?: NewsAgency }, question: number) {
    if (
      !this.state.attempts.some((row) => row.url === requestedUrl) ||
      !safeUrl(page.url) || withdrawnRedditUrl(this.state.withdrawnReddit, page.url) ||
      !safeText(page.excerpt, 2800) ||
      !page.excerpt ||
      !safeText(page.title.slice(0, 240), 240)
    )
      return
    const row = { requestedUrl, url: page.url, title: page.title.slice(0, 240), excerpt: page.excerpt, question, ...(page.verifiedRelease ? {verifiedRelease: page.verifiedRelease} : {}), ...(page.newsAgency ? {newsAgency: page.newsAgency} : {}), ...(page.verifiedForDay ? { verifiedForDay: page.verifiedForDay } : {}) }
    if (this.state.readings.length >= maxReads || this.state.readings.some((r) => r.url === page.url)) return
    this.state.readings.push(row)
    if (Buffer.byteLength(JSON.stringify(this.state)) > MAX_RESEARCH_SNAPSHOT_BYTES - 1024) this.state.readings.pop()
    else this.publish()
  }
}

/** A previous Faro may have recorded a different release as a deep reading. Revalidate before resuming or showing an interrupted search. */
export function snapshotForSoftwareRelease(snapshot: ResearchSnapshot, topics: string[]): ResearchSnapshot {
  const releases = topics.map(requestedRelease)
  if (!releases.some(Boolean)) return snapshot
  const readings = snapshot.readings.filter(r => !releases[r.question] || r.verifiedRelease === releaseKey(releases[r.question]!))
  const missed = new Map(snapshot.attempts.flatMap(a => a.detail ? [[a.url, a.detail] as const] : []))
  const hits = snapshot.hits.flatMap(row => {
    const indices = row.questions.length ? row.questions : topics.map((_, i) => i)
    const choices = indices.flatMap(i => releases[i] ? releaseCards([row.hit], readings.filter(r => r.question === i), releases[i]!, missed, topics[i]!) : [row.hit])
    return choices.length ? [{ ...row, hit: { ...choices[0]!, url: row.hit.url } }] : []
  })
  const kept = new Set(hits.map(r => r.hit.url))
  const stale = new Set(snapshot.readings.filter(r => !readings.includes(r)).map(r => r.requestedUrl))
  return { ...snapshot, hits, readings, attempts: snapshot.attempts.filter(a => kept.has(a.url) && !stale.has(a.url)) }
}

/** Old entries have no record of an edition check. Keep their cards available and read again when time allows. */
export function snapshotForNewsEditions(snapshot: ResearchSnapshot, day = snapshot.newsDay, months = snapshot.newsMonths): ResearchSnapshot {
  if ((!day && !months) || (snapshot.questionCount ?? 1) !== 1) return snapshot
  const readings = snapshot.readings.filter(r => r.verifiedForDay && (day ? r.verifiedForDay === day : months?.includes(r.verifiedForDay.slice(0, 7))))
  const selected = newsCardsForMonths(newsCardsForDay(snapshot.hits.map(row => row.hit), readings, day), readings, months)
  const key = (hit: SearchHit) => hit.source + '\n' + hit.url
  const cards = new Map(selected.map(hit => [key(hit), hit]))
  const urls = new Set(selected.map(hit => hit.url))
  const hits = snapshot.hits.flatMap(row => {
    const hit = cards.get(key(row.hit))
    return hit ? [{...row, hit}] : []
  })
  return {...snapshot, ...(day ? {newsDay: day} : {newsMonths: months}), hits, readings, attempts: snapshot.attempts.filter(attempt => urls.has(attempt.url))}
}

/** A stopped/uncertain tool can close its original message with what it actually observed. */
function renderPartial(snapshot: ResearchSnapshot): { content: string; urls: string[] } {
  const limit = 12_000
  const headings = ['Investigación parcial recuperada.']
  const parsed = parseResearchSnapshot(snapshot)
  const verified = parsed && snapshotForNewsEditions(parsed)
  if (!verified) return { content: headings[0]! + ' Sin evidencia recuperable.', urls: [] }
  const urls = new Set<string>()
  const total = verified.questionCount ?? Math.max(1, ...verified.hits.flatMap((row) => row.questions.map((i) => i + 1)))
  const blocks: string[] = []
  const cited = new Set<number>()
  const known = new Set<string>()
  const displayed: ResearchSnapshot['readings'] = []
  const creditRoom = newsAttribution(verified.readings, verified.hits.map(row => row.hit), verified.requestedAgencies).reduce((n,line) => n + line.length + 2, 0)
  let left = limit - creditRoom - headings[0]!.length - total * 100 - (verified.newsMonths ? 240 : 0) - 10
  for (const r of verified.readings) {
    const prefix = 'Pasaje · consulta ' + (r.question + 1) + ' · ' + r.url + '\n' + (r.title ? r.title + '\n' : '')
    const room = verified.newsMonths || verified.newsDay ? Math.floor(left / Math.max(1, verified.readings.length - displayed.length)) : 1100
    const excerpt = r.excerpt.slice(0, Math.max(0, Math.min(room, left - prefix.length - 2)))
    if (!excerpt) continue
    const block = prefix + excerpt
    blocks.push(block)
    left -= block.length + 2
    displayed.push({...r, excerpt})
    cited.add(r.question)
    known.add(r.requestedUrl)
    known.add(r.url)
    urls.add(r.url)
  }
  headings.push(...newsAttribution(displayed, verified.hits.map(row => row.hit), verified.requestedAgencies))
  if (verified.newsMonths) headings.push(...revisionCoverage(verified.newsMonths, verified.hits.map(row => row.hit), displayed))
  for (let i = 0; i < total; i++) if (!cited.has(i)) headings.push('Consulta ' + (i + 1) + ' pendiente de pasaje.')
  for (const { hit } of verified.hits) {
    if (known.has(hit.url)) continue
    const status = verified.attempts.find((row) => row.url === hit.url && row.status === 'missed')?.detail
    const labels = [hit.title, hit.published, hit.meta, status].filter(Boolean)
    const header = 'Ficha de ' + (hit.evidenceProvider ?? hit.source) + ' · ' + labels.join(' · ') + ' — ' + hit.url
    if (header.length + 2 > left) continue
    const snippet = hit.snippet.slice(0, Math.max(0, Math.min(420, left - header.length - 3)))
    const line = snippet ? header + '\n' + snippet : header
    blocks.push(line)
    left -= line.length + 2
    urls.add(hit.url)
  }
  return { content: [...headings, ...blocks].join('\n\n'), urls: [...urls] }
}

export const partialResearchContent = (snapshot: ResearchSnapshot): string => renderPartial(snapshot).content
export const partialResearchUrls = (snapshot: ResearchSnapshot): string[] => renderPartial(snapshot).urls
