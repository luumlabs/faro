import { truncate } from '../util.ts'
import { decodeEntities } from '../services/html-text.ts'
import { parseResetAt } from '../services/model-usage-state.ts'
import type { SearchHit } from './web-research.ts'
import { withinBudget } from './search-budget.ts'
import { searchPassage } from './search-passage.ts'
import { searchDomainScope } from './search-domains.ts'

/*
 * Fast, advanced Reddit research engine for Faro and its terminal CLI.
 *
 * Results come from public search indexes and the independent Arctic Shift archive.
 * A link to a Reddit thread can be returned even when only an index entry was read.
 *   1. Arctic Shift (https://arctic-shift.photon-reddit.com/api):
 *      - `/api/posts/search?subreddit=...&limit=50&sort=desc` (compact listing ranked locally, with optional scoped keyword search);
 *      - `/api/posts/ids?ids=...` (single-call batch hydration of threads discovered globally);
 *      - `/api/comments/tree?link_id=...` (nested human comment trees, filtering bots and deleted entries);
 *      - `/api/comments/search?subreddit=...&body=...` (direct comment search);
 *      - `/api/subreddits/search?subreddit_prefix=...` (community discovery with subscriber counts).
 *   2. Global `site:reddit.com` thread discovery via Faro's multi-source web engine (Tavily / Brave / Exa / SearXNG /
 *      Gemini / Venice / sandboxed `ddgs` / Google & Bing News), hydrated in one batch through Arctic Shift.
 */

const ARCTIC_BASE = 'https://arctic-shift.photon-reddit.com/api'
const RESEARCH_USER_AGENT = 'FaroResearch/1.0 (+https://luumlabs.com)'

const BOT_AUTHORS = new Set([
  'automoderator',
  'remindmebot',
  'repostsleuthbot',
  'sneakpeekbot',
  'savevideo',
  'videodownloadbot',
  'totesmessenger',
  'b0trank',
  'amputatorbot',
  'stabbot',
  'gifreversingbot',
  'haikubotinaction',
  'imagesofnetwork',
  'botdefense',
  'pixel-counter-bot',
  'downloadvideo',
  'sub_doesnt_exist_bot',
  'stylome-ai-detection',
  '[deleted]',
])

/** Polite rate-limit state for Arctic Shift (exported for tests). */
export const arctic = {
  gapMs: 320,
  restMs: 20_000,
  restsUntil: 0,
  turn: Promise.resolve() as Promise<unknown>,
}

export type RedditAction = 'search' | 'subreddit' | 'thread' | 'comments' | 'subreddits'
export type RedditSort = 'relevance' | 'top' | 'new' | 'comments' | 'hot'
export type RedditTime = 'day' | 'week' | 'month' | 'year' | 'all'

export interface RedditPost {
  evidence: 'archive' | 'index'
  /** Redacted archive record used only to invalidate copies of a removed post. */
  removed?: true
  indexProvider?: string
  id: string
  subreddit: string
  title: string
  author?: string
  score?: number
  numComments?: number
  createdUtc: number
  selftext: string
  excerpt?: string
  permalink: string
  url: string
  flair?: string
  externalUrl?: string
  topComments?: RedditComment[]
  relevance?: number
}

export interface RedditComment {
  id: string
  author: string
  score: number
  createdUtc: number
  body: string
  depth: number
  subreddit?: string
  linkId?: string
  permalink?: string
  replies?: RedditComment[]
}

export interface RedditSubredditInfo {
  name: string
  title: string
  subscribers: number
  description: string
  url: string
}

export interface RedditSearchOptions {
  action?: RedditAction
  query?: string
  /** Angles already supplied by the caller (including another language); matched locally against the same public listing. */
  queries?: string[]
  subreddit?: string
  thread?: string
  sort?: RedditSort
  time?: RedditTime
  minScore?: number
  includeComments?: boolean
  limit?: number
  signal?: AbortSignal
  /** False keeps topic words out of archive discovery. True also permits one scoped keyword lookup. */
  archiveKeywordSearch?: boolean
  /** Archive metadata can rule out an index hit even when the archive row is outside the requested window. */
  onArchivedPost?: (post: RedditPost, matchesTopic: boolean) => void
  /** One notification per archive response, after reconciling duplicate records and applying search scope. */
  onArchiveBatch?: (rows: { post: RedditPost; eligible: boolean; queries: number[] }[]) => void
  /** Selected, bounded comments and explicit removals from this single archived tree. */
  onCommentBatch?: (post: RedditPost, removed: ReadonlySet<string>) => void
  onWithdrawal?: (id: string) => void
  withdrawnIds?: ReadonlySet<string> | 'all'
  acceptUrl?: (url: string) => boolean
  discoverUrls?: (query: string, opts: { recency?: RedditTime; limit?: number; signal?: AbortSignal; onUnavailable?: () => void }) => Promise<SearchHit[]>
}

export interface RedditResult {
  action: RedditAction
  posts: RedditPost[]
  comments: RedditComment[]
  subreddits: RedditSubredditInfo[]
  urls: string[]
  sourcesUsed: string[]
  markdown: string
  note?: string
  limited?: boolean
}

/** Valid subreddit name (`r/LocalLLaMA` or `LocalLLaMA` -> `LocalLLaMA`). Returns undefined if unsafe/invalid. */
export function cleanSubreddit(raw: string): string | undefined {
  const s = String(raw ?? '').trim().replace(/^\/?r\//i, '').replace(/\/+$/, '')
  return /^[A-Za-z0-9_]{2,24}$/.test(s) ? s : undefined
}

/** Splits comma/space-separated subreddits into up to 4 validated unique names. */
export function parseSubreddits(raw?: string): string[] {
  if (!raw?.trim()) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[\s,]+/)) {
    const clean = cleanSubreddit(part)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(clean)
      if (out.length >= 4) break
    }
  }
  return out
}

/** Extracts a base36 Reddit post ID from a Reddit URL (`reddit.com/r/sub/comments/<id>/...`, `redd.it/<id>`) or bare ID. */
export function extractRedditPostId(raw: string): string | undefined {
  const s = String(raw ?? '').trim()
  if (!s) return undefined
  if (/^[a-z0-9]{5,10}$/i.test(s) && !/^https?$/i.test(s)) return s.toLowerCase()
  try {
    const u = new URL(s, 'https://www.reddit.com')
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return undefined
    if (u.hostname === 'redd.it') return /^\/([a-z0-9]{5,10})\/?$/i.exec(u.pathname)?.[1]?.toLowerCase()
    if (u.hostname !== 'reddit.com' && !u.hostname.endsWith('.reddit.com')) return undefined
    return /^\/(?:r\/[A-Za-z0-9_]+\/)?comments\/([a-z0-9]{5,10})(?:\/|$)/i.exec(u.pathname)?.[1]?.toLowerCase()
  } catch {
    return undefined
  }
}

/** Extracts any explicit `r/<name>` mentions embedded in a query. */
export function extractSubredditsFromQuery(query: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const m of query.matchAll(/(?:^|\s)\/?r\/([A-Za-z0-9_]{2,24})\b/gi)) {
    const sub = m[1]!
    const key = sub.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(sub)
      if (out.length >= 3) break
    }
  }
  return out
}

function timeToAfterEpoch(time: RedditTime | undefined, nowSec = Math.floor(Date.now() / 1000)): number | undefined {
  switch (time) {
    case 'day':
      return nowSec - 86_400
    case 'week':
      return nowSec - 7 * 86_400
    case 'month':
      return nowSec - 30 * 86_400
    case 'year':
      return nowSec - 365 * 86_400
    default:
      return undefined
  }
}

function isBotAuthor(author: string | undefined): boolean {
  const a = String(author ?? '').trim().toLowerCase()
  if (!a) return true
  if (BOT_AUTHORS.has(a)) return true
  return /(?:^|[-_])bot$/.test(a)
}

const removedMarker = /^\[\s*(?:deleted|removed(?: by (?:reddit|moderators?))?)\s*\]$/i

function removedText(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text.startsWith('[')) return removedMarker.test(text)
  return text.startsWith('&') && removedMarker.test(decodeEntities(text).trim())
}

function archiveRemoved(raw: any, ...texts: unknown[]): boolean {
  return raw.removed === true || Boolean(raw.removed_by_category) || texts.some(removedText)
}

function cleanBody(text: unknown, maxLen: number): string {
  const s = decodeEntities(String(text ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!s || removedMarker.test(s)) return ''
  return s.length > maxLen ? `${s.slice(0, maxLen - 1).trimEnd()}…` : s
}

function formatDate(utc: number): string {
  if (!Number.isFinite(utc) || utc <= 0) return ''
  try {
    return new Date(utc * 1000).toISOString().slice(0, 10)
  } catch {
    return ''
  }
}

// Archived links are optional. Keep a slug only when its thread, community and comment agree with the record.
function archivePath(raw: unknown) {
  if (typeof raw !== 'string') return undefined
  return /^\/(?:r\/([a-z0-9_]{2,24})\/)?comments\/([a-z0-9]{5,10})(?:\/([a-z0-9_%~-]+)(?:\/([a-z0-9]+))?)?\/?$/i.exec(raw)
}

/** Stable across the title slug and tracking parameters on a Reddit comment link. */
export function redditCommentKey(url: URL): string | undefined {
  if (!/(^|\.)reddit\.com$/i.test(url.hostname)) return
  const path = archivePath(url.pathname)
  return path?.[4] ? path[2]!.toLowerCase() + '/' + path[4].toLowerCase() : undefined
}

function canonicalRedditUrl(permalink: string | undefined, subreddit: string | undefined, id: string): string {
  const path = archivePath(permalink)
  if (path && path[2]!.toLowerCase() === id && path[1]?.toLowerCase() === subreddit?.toLowerCase() && !path[4]) {
    return `https://www.reddit.com${path[0].replace(/\/+$/, '')}/`
  }
  if (subreddit) return `https://www.reddit.com/r/${subreddit}/comments/${id}/`
  return `https://www.reddit.com/comments/${id}/`
}

function normalizePost(raw: any): RedditPost | undefined {
  const id = String(raw?.id ?? '').trim().toLowerCase()
  const subreddit = cleanSubreddit(raw?.subreddit)
  if (!/^[a-z0-9]{5,10}$/.test(id) || !subreddit) return undefined
  if (archiveRemoved(raw, raw.title, raw.selftext)) {
    const url = canonicalRedditUrl(undefined, subreddit, id)
    return {evidence:'archive', removed:true, id, subreddit, title:'', selftext:'', createdUtc:0, url, permalink:new URL(url).pathname}
  }
  const title = cleanBody(raw.title, 300)
  if (!title) return undefined
  const permalink = typeof raw?.permalink === 'string' ? raw.permalink : undefined
  const url = canonicalRedditUrl(permalink, subreddit, id)
  const rawExternal = typeof raw?.url === 'string' && /^https?:\/\//i.test(raw.url) && !/^https?:\/\/([a-z0-9-]+\.)?reddit\.com\//i.test(raw.url) ? raw.url : undefined
  return {
    evidence: 'archive',
    id,
    subreddit,
    title,
    author: typeof raw.author === 'string' && raw.author !== '[deleted]' ? raw.author : undefined,
    score: typeof raw?.score === 'number' && Number.isFinite(raw.score) ? raw.score : undefined,
    numComments: typeof raw?.num_comments === 'number' && Number.isFinite(raw.num_comments) ? raw.num_comments : undefined,
    createdUtc: Number.isFinite(Number(raw?.created_utc)) ? Number(raw.created_utc) : 0,
    selftext: cleanBody(raw?.selftext, 1800),
    permalink: new URL(url).pathname,
    url,
    ...(typeof raw?.link_flair_text === 'string' && raw.link_flair_text.trim() ? { flair: raw.link_flair_text.trim().slice(0, 40) } : {}),
    ...(rawExternal ? { externalUrl: rawExternal } : {}),
  }
}

/** Polite queued GET to Arctic Shift API with automatic backoff on HTTP 429. Never throws on HTTP errors. */
async function arcticGet(path: string, params: Record<string, string | number | undefined>, signal?: AbortSignal): Promise<{ ok: boolean; data: any[]; rateLimited?: boolean; status?: number }> {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, String(v))
  }
  const url = `${ARCTIC_BASE}${path}?${qs.toString()}`
  let went = false
  const task = arctic.turn.then(async () => {
    signal?.throwIfAborted()
    if (Date.now() < arctic.restsUntil) return { ok: false, data: [], rateLimited: true, status: 429 }
    went = true
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(9_000)]) : AbortSignal.timeout(9_000)
    const res = await fetch(url, {
      headers: { 'user-agent': RESEARCH_USER_AGENT, accept: 'application/json' },
      redirect: 'error',
      signal: reqSignal,
    })
    const overloaded = res.status === 422 && /slow down|rate limit/i.test(await res.text())
    const limited = res.status === 429 || overloaded
    if (limited || res.headers.get('x-ratelimit-remaining') === '0') {
      const now = Date.now()
      const resets = ['retry-after', 'x-ratelimit-reset', 'x-ratelimit-reset-at']
        .map(name => Date.parse(parseResetAt(res.headers.get(name), now) ?? ''))
        .filter(Number.isFinite)
      arctic.restsUntil = Math.max(arctic.restsUntil, now + arctic.restMs, ...resets)
    }
    if (limited) {
      return { ok: false, data: [], rateLimited: true, status: res.status }
    }
    if (!res.ok) return { ok: false, data: [], status: res.status }
    const json: any = await res.json().catch(() => null)
    if (!Array.isArray(json?.data)) return { ok: false, data: [], status: res.status }
    return { ok: true, data: json.data, status: res.status }
  })
  arctic.turn = task
    .catch(() => undefined)
    .then(() => (went && arctic.gapMs > 0 ? new Promise((r) => setTimeout(r, arctic.gapMs)) : undefined))
  try {
    return await task
  } catch {
    return { ok: false, data: [] }
  }
}

/** Batch-hydrate Reddit base36 post IDs via Arctic Shift `/api/posts/ids`. */
export async function hydrateRedditPosts(ids: string[], signal?: AbortSignal, onUnavailable?: () => void): Promise<RedditPost[]> {
  const clean = [...new Set(ids.map((id) => id.trim().toLowerCase()).filter((id) => /^[a-z0-9]{5,10}$/.test(id)))].slice(0, 25)
  if (!clean.length) return []
  const res = await arcticGet('/posts/ids', { ids: clean.join(',') }, signal)
  if (!res.ok) { onUnavailable?.(); return [] }
  const posts = new Map<string, RedditPost>()
  for (const row of res.data) {
    const post = normalizePost(row)
    if (!post || !clean.includes(post.id)) continue
    const previous = posts.get(post.id)
    if (!previous || (!previous.removed && (post.removed || post.selftext.length > previous.selftext.length))) {
      posts.set(post.id, post)
    }
  }
  return [...posts.values()]
}

/** Parse Arctic Shift `/api/comments/tree` nested structure cleanly, dropping bots and deleted nodes. */
interface CommentScope {
  postId: string
  subreddit?: string
  now: number
  after?: number
  forSearch?: boolean
}

function commentInThread(raw: any, postId: string, subreddit?: string): boolean {
  if (raw.link_id != null && String(raw.link_id).toLowerCase().replace(/^t3_/, '') !== postId) return false
  if (raw.subreddit != null && subreddit && String(raw.subreddit).toLowerCase() !== subreddit.toLowerCase()) return false
  if (raw.permalink != null) {
    const path = archivePath(raw.permalink)
    if (!path || path[2]!.toLowerCase() !== postId) return false
    const expectedSub = subreddit ?? raw.subreddit
    if (path[1] && expectedSub && path[1].toLowerCase() !== String(expectedSub).toLowerCase()) return false
    if (path[4] && raw.id != null && path[4].toLowerCase() !== commentId(raw)) return false
  }
  return true
}

function commentInWindow(raw: any, { now, after }: CommentScope): boolean {
  const stamp = Number(raw.created_utc)
  if (raw.created_utc != null && (!Number.isFinite(stamp) || stamp < 0 || stamp > now)) return false
  return !after || stamp >= after
}

function commentId(raw: any): string | undefined {
  const id = raw.id ?? archivePath(raw.permalink)?.[4]
  if (typeof id !== 'string') return
  // Arctic Shift accepts base-36 IDs and comment fullnames; the permalink carries the bare ID.
  return /^(?:t1_)?([a-z0-9]{1,32})$/i.exec(id)?.[1]?.toLowerCase()
}

function commentThread(raw: any): string | undefined {
  const id = String(raw.link_id ?? archivePath(raw.permalink)?.[2] ?? '').toLowerCase().replace(/^t3_/, '')
  return /^[a-z0-9]{5,10}$/.test(id) ? id : undefined
}

function commentChildren(raw: any): any[] {
  const children = raw.replies?.data?.children ?? raw.replies
  return Array.isArray(children) ? children : []
}

// The archive can return an old body and its later removal in either order.
// Check the whole scoped response before truncating, ranking or filtering on time.
function removedCommentKeys(rows: any[], subreddit?: string, thread?: string): Set<string> {
  const removed = new Set<string>()
  const pending = rows.slice()
  while (pending.length) {
    const row = pending.pop()
    const raw = row?.data ?? row
    if (!raw || typeof raw !== 'object') continue
    const postId = thread ?? commentThread(raw)
    if (!postId || !commentInThread(raw, postId, subreddit)) continue
    if (archiveRemoved(raw, raw.body)) {
      const id = commentId(raw)
      if (id) removed.add(postId + '/' + id)
    }
    if (thread) {
      for (const child of commentChildren(raw)) pending.push(child)
    }
  }
  return removed
}

function commentPermalink(raw: any, postId: string, id: string | undefined, subreddit?: string): string | undefined {
  if (!id) return
  if (archivePath(raw.permalink)?.[4]?.toLowerCase() === id) return raw.permalink
  return subreddit ? `/r/${subreddit.toLowerCase()}/comments/${postId}/_/${id}/` : `/comments/${postId}/_/${id}/`
}

function parseCommentNodes(nodes: any[], scope: CommentScope, removed: Set<string>, depth = 0): RedditComment[] {
  const out: RedditComment[] = []
  for (const row of nodes) {
    const raw = row?.data ?? row
    if (!raw || typeof raw !== 'object' || !commentInThread(raw, scope.postId, scope.subreddit)) continue
    const id = commentId(raw)
    const hidden = archiveRemoved(raw, raw.body) || (id !== undefined && removed.has(scope.postId + '/' + id))
    if (!hidden && !commentInWindow(raw, scope)) continue
    const replies = depth < (scope.forSearch ? 7 : 2)
      ? parseCommentNodes(commentChildren(raw), scope, removed, depth + 1) : []
    const author = String(raw.author ?? '')
    const body = hidden ? '' : cleanBody(raw.body, scope.forSearch ? 10_000 : depth === 0 ? 700 : 420)
    if (!body || isBotAuthor(author)) {
      for (const reply of scope.forSearch ? replies : replies.slice(0, 2)) out.push(reply)
      continue
    }
    const subreddit = cleanSubreddit(raw.subreddit) ?? scope.subreddit ?? archivePath(raw.permalink)?.[1]
    const permalink = commentPermalink(raw, scope.postId, id, subreddit)
    out.push({
      id: id ?? '',
      author,
      score: Number.isFinite(Number(raw.score)) ? Number(raw.score) : 0,
      createdUtc: Number.isFinite(Number(raw.created_utc)) ? Number(raw.created_utc) : 0,
      body,
      depth,
      linkId: scope.postId,
      ...(subreddit ? { subreddit } : {}),
      ...(permalink ? { permalink } : {}),
      ...(replies.length ? { replies: scope.forSearch ? replies : replies.slice(0, depth === 0 ? 3 : 2) } : {}),
    })
  }
  return out.sort((a, b) => b.score - a.score)
}

/** Fetch top nested comments of a Reddit thread via Arctic Shift `/api/comments/tree`. */
export async function fetchRedditCommentTree(
  postId: string, limit = 80, signal?: AbortSignal, subreddit?: string, onUnavailable?: () => void, after?: number, forSearch = false,
  recovery?: { withdrawn?: ReadonlySet<string> | 'all'; observed: (removed: ReadonlySet<string>) => void },
): Promise<RedditComment[]> {
  const id = extractRedditPostId(postId)
  if (!id) return []
  const res = await arcticGet('/comments/tree', { link_id: id, limit: Math.min(200, Math.max(10, limit)) }, signal)
  if (!res.ok) { onUnavailable?.(); return [] }
  const removed = removedCommentKeys(res.data, subreddit, id)
  recovery?.observed(new Set(removed))
  if (recovery?.withdrawn === 'all' || recovery?.withdrawn?.has(id)) return []
  for (const key of recovery?.withdrawn ?? []) {
    if (key.startsWith(id + '/')) removed.add(key)
  }
  return parseCommentNodes(res.data, { postId: id, subreddit, after, forSearch, now: Math.floor(Date.now() / 1000) }, removed)
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had', 'not', 'but',
  'what', 'when', 'where', 'who', 'why', 'how', 'best', 'vs', 'about', 'into', 'your', 'you', 'can', 'will',
  'que', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'del', 'de', 'en', 'la', 'el', 'como', 'sobre', 'mas',
  'más', 'pero', 'son', 'esta', 'este', 'esto', 'hay', 'reddit', 'subreddit', 'thread', 'post', 'posts',
])

// Asking for opinions describes the kind of source, not the subject it needs to discuss.
const opinionWords = new Set(['experience','experiences','experiencia','experiencias','opinion','opinions','opiniones','review','reviews','resena','resenas','testimonio','testimonios'])

// Resolve an exact subject label, including redirects and language links supplied by its publisher.
// A missing or ambiguous title cannot establish that two queries mean the same thing.
async function englishTopicLabel(query: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!/[áéíóúñü]|\b(?:de|del|las|para|experiencias?|opiniones|testimonios)\b/i.test(query)) return
  const subject = query.split(/\s+/).filter(word => !opinionWords.has(searchableText(word))).join(' ')
    .replace(/^(?:sobre|de)\s+/i, '').trim()
  if (!/^[\p{L}\p{N}-]+(?: [\p{L}\p{N}-]+){0,5}$/u.test(subject) || subject.length > 80) return
  // Product names and version identifiers already give the archive a language-independent search term.
  if (/[a-z][A-Z]|[A-Z]{2}|\d/.test(subject)) return
  try {
    const url = new URL('https://es.wikipedia.org/w/api.php')
    url.search = new URLSearchParams({action:'query', format:'json', titles:subject, prop:'langlinks|pageprops',
      lllang:'en', lllimit:'1', ppprop:'disambiguation', redirects:'1'}).toString()
    const timeout = AbortSignal.timeout(800)
    const response = await fetch(url, {
      headers: { 'user-agent': RESEARCH_USER_AGENT, accept: 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) return
    const data = await response.json()
    const pages = Object.values(data?.query?.pages ?? {}) as {
      ns?: number
      title?: string
      pageid?: number
      pageprops?: object
      langlinks?: {lang?: string; '*'?: string}[]
    }[]
    const [page] = pages
    if (pages.length !== 1 || page?.ns !== 0 || !(Number(page.pageid) > 0) || (page.pageprops && 'disambiguation' in page.pageprops)) return
    const titleKey = (s: unknown) => typeof s === 'string' ? s.normalize('NFC').replaceAll('_', ' ').toLowerCase() : ''
    let expected = titleKey(subject)
    for (const redirect of data.query.redirects ?? []) {
      if (titleKey(redirect.from) !== expected || redirect.tofragment) return
      expected = titleKey(redirect.to)
    }
    if (!expected || titleKey(page.title) !== expected) return
    const simpleWords = (s: string) => titleKey(s).split(/[ -]+/)
    const original = simpleWords(subject)
    const canonical = simpleWords(expected)
    if (original.length !== canonical.length || !original.every((word, i) => {
      const target = canonical[i]
      return word === target || word === target + 's' || word === target + 'es'
    })) return
    const label = page.langlinks?.find(link => link.lang === 'en')?.['*']
    if (typeof label === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} -]{1,79}$/u.test(label)) return label
  } catch { /* The original subject and supplied query variants remain usable. */ }
}

// Keep the original words for remote searches. Canonicalize common inflections solely for local matching.
function searchableText(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(?:sincroni(?:z(?:ar|a|ado|ada|acion|aciones|ando)|smo)|sync(?:s|ed|ing|hroni[sz](?:e|ed|ing|ation))?)\b/g, 'sync')
}

function tokenize(text: string): string[] {
  return searchableText(text)
    .replace(/r\/[a-z0-9_]+/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
}

function containsTopicLabel(post: RedditPost, label: string): boolean {
  const normalized = (text: string) => ' ' + searchableText(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' '
  const phrase = normalized(label).trim()
  const concepts = phrase.split(' ')
  const finalPair = concepts.slice(-2).join(' ')
  const has = (words: string, term: string) => words.includes(' ' + term + ' ') || words.includes(' ' + term + 's ')
  return [post.title, post.selftext, post.flair ?? ''].some(text => {
    return text.split(/[.!?;\n]/).some(sentence => {
      const words = normalized(sentence)
      if (has(words, phrase)) return true
      if (concepts.length < 3 || sentence.length > 220) return false
      return has(words, finalPair) && concepts.slice(0, -2).every(term => has(words, term))
    })
  })
}

function topicExcerpt(text: string, queries: string[]): string {
  const prose = text.replace(/\s+/g, ' ').trim()
  if (prose.length <= 240) return prose
  const terms = new Set(queries.flatMap(tokenize).filter(t => !opinionWords.has(t)))
  const matches = [...prose.matchAll(/[\p{L}\p{N}]+/gu)].filter(match => {
    const word = searchableText(match[0])
    return terms.has(word) || terms.has(word.replace(/s$/, '')) || terms.has(word + 's')
  })
  if (!matches.length) return searchPassage(prose, queries.join(' '), 240)
  const excerpt = searchPassage(prose, [...new Set(matches.map(m => m[0]))].join(' '), 240)
  if (matches.some(m => excerpt.includes(m[0]))) return excerpt
  const at = matches[0]!.index
  const start = Math.max(0, at - 70)
  return (start ? '…' : '') + prose.slice(start, start + 235).trim() + (start + 235 < prose.length ? '…' : '')
}

// First-person wording affects ranking only. A quotation, proposal or recommendation may use the same verbs.
const accountOfUse = /\b(?:(?:i|we) (?:personally |actually |usually |regularly )?(?:used?|tried|tested|built|installed|configured|restored|repaired|switched|ran|run|set up|keep|sync(?:ed)?|back(?:ed)? up)|(?:i|we)(?:'ve| have) (?:been (?:using|testing)|used|tried|tested|restored)|(?:probé|usé|instalé|configuré|restauré|reparé|monté|llevo usando))(?=$|[^\p{L}])/iu
const presentInSpanish = /(?:^|[,;:]\s*|\byo\s+)(?:(?:también|normalmente|personalmente)\s+)*(?:uso|utilizo)\s+/iu
const promotion = /\b(?:affiliate|sponsored|promo code|discount code|buy now|c[oó]digo de descuento|patrocinad[oa])\b/i
const describesOwnUse = (s: string) => accountOfUse.test(s.replace(/[‘’]/g, "'")) || presentInSpanish.test(s)
const uncertainOrIndirect = /\b(?:would|should|might|could|want to|plan to|going to|wish|recommend|(?:someone|they|she|he|friend|author|op) (?:said|wrote)|podria|deberia|quiero|planeo|recomiendo|dijo|affiliate|sponsored|patrocinad[oa])\b/

// Compare statements within one contribution. The original words go to the model.
function queryPassage(body: string, subjects: string[][], reporting: boolean, matchesDevice: (text: string) => boolean) {
  const canReport = reporting && !promotion.test(body)
  let best = { excerpt: '', rank: 0, reported: false }
  // Preserve the separators so an outcome or qualification after the matching sentence stays a literal passage.
  const parts = body.split(/((?<=[.!?;])\s+|\n+)/u)
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i]!.trim()
    if (!text || /^(?:>|&gt;|[“"«]|https?:\/\/)/i.test(text)) continue
    const words = new Set(tokenize(text))
    const normalized = searchableText(text)
    for (const terms of subjects) {
      const matched = terms.filter(term => words.has(term) || words.has(term + 's') || (term.endsWith('s') && words.has(term.slice(0, -1))))
      if (!matched.length) continue
      const reported = canReport && matched.length >= Math.ceil(terms.length / 2) && matchesDevice(normalized) &&
        !/[?¿]/.test(text) && !uncertainOrIndirect.test(normalized) && describesOwnUse(text)
      const rank = matched.length / terms.length + Math.min(matched.length, 4) / 10 + (reported ? 2 : 0)
      if (rank > best.rank) {
        let excerpt = text.length > 260 ? topicExcerpt(text, matched) : text
        for (let next = i + 2; next < parts.length; next += 2) {
          const separator = parts[next - 1]!
          const following = parts[next]!.trimEnd()
          if (text.length > 260 || separator.includes('\n') || !following || /^(?:>|&gt;)/i.test(following) ||
            excerpt.length + separator.length + following.length > 260) break
          excerpt += separator + following
        }
        best = {excerpt, rank, reported: reported && describesOwnUse(excerpt)}
      }
    }
  }
  return best
}

function selectComments(tree: RedditComment[], subjects: string[][], reporting: boolean, matchesDevice: (text: string) => boolean) {
  const candidates: { comment: RedditComment; rank: number; reported: boolean }[] = []
  const visit = (nodes: RedditComment[]) => {
    for (const { replies, ...comment } of nodes) {
      const passage = queryPassage(comment.body, subjects, reporting, matchesDevice)
      if (passage.rank && comment.permalink) {
        candidates.push({comment: {...comment, body: passage.excerpt}, rank: passage.rank, reported: passage.reported})
      }
      if (replies) visit(replies)
    }
  }
  visit(tree)
  candidates.sort((a, b) => b.rank - a.rank || b.comment.score - a.comment.score)
  const seen = new Set<string>()
  return candidates.filter(({comment}) => {
    if (seen.has(comment.permalink!)) return false
    seen.add(comment.permalink!)
    return true
  }).slice(0, 3)
}

/** Local BM25-inspired relevance + engagement + recency scoring on subreddit posts. */
function scorePost(post: RedditPost, query: string, sort: RedditSort, nowSec: number): number {
  const tokens = [...new Set(tokenize(query))]
  const titleLow = searchableText(post.title)
  const bodyLow = searchableText(post.selftext)
  let textScore = 0
  let matched = 0
  const phrase = tokens.join(' ')
  if (phrase.length >= 4 && titleLow.includes(phrase)) textScore += 4.5
  for (const tok of tokens) {
    const inTitle = titleLow.includes(tok)
    const inBody = !inTitle && bodyLow.includes(tok)
    if (inTitle) {
      textScore += 2.2
      matched++
    } else if (inBody) {
      textScore += 1.0
      matched++
    }
  }
  const coverage = tokens.length ? matched / tokens.length : 1
  const engagement = Math.log1p(Math.max(0, post.score ?? 0)) * 0.65 + Math.log1p(Math.max(0, post.numComments ?? 0)) * 0.55
  const ageDays = post.createdUtc > 0 ? Math.max(0, (nowSec - post.createdUtc) / 86_400) : 365
  const freshness = 1 / (1 + ageDays / 45)
  if (sort === 'top') return (post.score ?? 0) + (tokens.length ? textScore * 20 : 0)
  if (sort === 'new') return post.createdUtc + (tokens.length ? coverage * 86_400 * 7 : 0)
  if (sort === 'comments') return (post.numComments ?? 0) + (tokens.length ? textScore * 10 : 0)
  if (sort === 'hot') return engagement * 2.5 + freshness * 6 + textScore
  // relevance
  return textScore * (0.6 + coverage) + engagement * 0.45 + freshness * 1.2
}

function matchesQuery(post: RedditPost, query: string): boolean {
  const words = [...new Set(tokenize(query))]
  const specific = words.filter((token) => token !== post.subreddit.toLowerCase())
  const available = specific.length ? specific : words
  const subjects = available.filter(word => !opinionWords.has(word))
  const tokens = subjects.length ? subjects : available
  if (!tokens.length) return true
  const hay = searchableText(`${post.title} ${post.selftext} ${post.flair ?? ''}`)
  const hits = tokens.filter((t) => hay.includes(t)).length
  return hits >= Math.min(tokens.length, Math.max(1,Math.ceil(available.length * 0.45)))
}

export function redditPostStats(post: RedditPost): string[] {
  return [
    ...(post.score !== undefined ? [`▲${post.score}`] : []),
    ...(post.numComments !== undefined ? [`💬${post.numComments}`] : []),
  ]
}

export function redditEvidence(post: RedditPost, includeComments = true): string {
  if (post.evidence === 'index') return `Enlace indexado${post.indexProvider ? ' por ' + post.indexProvider : ''}`
  const material = includeComments && post.topComments?.length ? 'comentarios recuperados' : post.selftext ? 'texto de la publicación' : 'ficha de la publicación'
  return `Archivo Arctic Shift · ${material} · estado actual en Reddit sin verificar`
}

function formatPostLine(post: RedditPost, includeBody: boolean): string {
  const stats = [redditEvidence(post), ...redditPostStats(post)]
  const date = formatDate(post.createdUtc)
  if (date) stats.push(date)
  if (post.flair) stats.push(`[${post.flair}]`)
  const lines = [`- [r/${post.subreddit}] ${post.title}${stats.length ? ` (${stats.join(' · ')})` : ''} — ${post.url}`]
  if (includeBody && post.selftext) {
    lines.push(`  ${post.excerpt ?? post.selftext.replace(/\s+/g, ' ').slice(0, 320)}`)
  } else if (post.externalUrl) {
    lines.push(`  Enlace compartido: ${post.externalUrl}`)
  }
  if (post.topComments?.length) {
    for (const c of post.topComments.slice(0, 3)) {
      const href = c.permalink && `https://www.reddit.com${c.permalink}`
      const date = formatDate(c.createdUtc)
      lines.push(`  > u/${c.author} (▲${c.score}${date ? ' · ' + date : ''}): ${c.body.replace(/\s+/g, ' ').slice(0, 260)}${href ? ' — ' + href : ''}`)
    }
  }
  return lines.join('\n')
}

function renderCommentTree(comments: RedditComment[], maxTop: number, budget: number) {
  const lines: string[] = []
  const urls = new Set<string>()
  const walk = (list: RedditComment[], indent: string, cap: number) => {
    for (const comment of list.slice(0, cap)) {
      const date = formatDate(comment.createdUtc)
      const header = `${indent}- **u/${comment.author}** (▲${comment.score}${date ? ' · ' + date : ''}): `
      const href = comment.permalink ? 'https://www.reddit.com' + comment.permalink : undefined
      const citation = href ? '\n' + indent + '  ' + href : ''
      const space = budget - header.length - citation.length - 1
      if (space <= 32) continue
      const body = truncate(comment.body.replace(/\n+/g, ' '), space)
      const line = header + body + citation
      lines.push(line)
      budget -= line.length + 1
      if (href) urls.add(href)
      if (comment.replies?.length) walk(comment.replies, indent + '  ', 3)
    }
  }
  walk(comments, '', maxTop)
  return {markdown: lines.join('\n'), urls: [...urls]}
}

/** Main Reddit engine entrypoint shared by `web_reddit`, `web_search(focus: 'reddit')`, and the `faro-research` CLI. */
export async function runRedditResearch(opts: RedditSearchOptions): Promise<RedditResult> {
  const action: RedditAction = opts.action ?? (opts.thread ? 'thread' : 'search')
  const sort: RedditSort = opts.sort ?? (action === 'subreddit' ? 'hot' : 'relevance')
  const time: RedditTime = opts.time ?? 'year'
  const limit = Math.min(25, Math.max(1, Math.round(opts.limit ?? 10)))
  const minScore = Number.isFinite(opts.minScore) ? Number(opts.minScore) : undefined
  const rawQuery = String(opts.query ?? '').trim()
  const scope = action === 'search' ? searchDomainScope(rawQuery) : undefined
  if (scope && !scope.accept('https://www.reddit.com') && !(scope.domains.includes('redd.it') && scope.accept('https://redd.it'))) {
    return {action,posts:[],comments:[],subreddits:[],urls:[],sourcesUsed:[],markdown:'Reddit queda fuera de los dominios solicitados.'}
  }
  const query = scope?.topic ?? rawQuery
  const nowSec = Math.floor(Date.now() / 1000)
  const afterEpoch = timeToAfterEpoch(action === 'thread' ? opts.time : time, nowSec)
  const sourcesUsed: string[] = []

  // ── 1. Discover subreddits ──
  if (action === 'subreddits') {
    const prefix = cleanSubreddit(query.split(/\s+/)[0] ?? '') ?? query.replace(/[^A-Za-z0-9_]/g, '').slice(0, 24)
    if (!prefix) {
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: 'Indica una palabra o prefijo para buscar subreddits.' }
    }
    const res = await arcticGet('/subreddits/search', { subreddit_prefix: prefix, limit: Math.min(15, limit) }, opts.signal)
    const subs: RedditSubredditInfo[] = res.data
      .map((s: any) => {
        const name = cleanSubreddit(s?.display_name ?? '')
        if (!name) return undefined
        return {
          name,
          title: cleanBody(s?.title, 120) || `r/${name}`,
          subscribers: Number(s?.subscribers) || 0,
          description: cleanBody(s?.public_description ?? s?.description, 200),
          url: `https://www.reddit.com/r/${name}/`,
        }
      })
      .filter((s): s is RedditSubredditInfo => !!s)
      .sort((a, b) => b.subscribers - a.subscribers)
      .slice(0, limit)
    if (!subs.length) {
      return {
        action,
        posts: [],
        comments: [],
        subreddits: [],
        urls: [],
        sourcesUsed,
        limited: !res.ok,
        markdown: !res.ok ? (res.rateLimited ? 'Arctic Shift está limitando las peticiones.' : 'No se pudo consultar el catálogo de comunidades de Arctic Shift.') : `No encontré subreddits que empiecen por «${prefix}».`,
      }
    }
    const md = [
      `Subreddits encontrados para «${prefix}» (${subs.length}):`,
      ...subs.map((s) => `- r/${s.name} (${s.subscribers.toLocaleString('en-US')} miembros) — ${s.url}${s.description ? `\n  ${s.description}` : ''}`),
    ].join('\n')
    return { action, posts: [], comments: [], subreddits: subs, urls: subs.map((s) => s.url), sourcesUsed: ['arctic-shift'], markdown: truncate(md, 10_000) }
  }

  // ── 2. Read full thread + nested comments ──
  if (action === 'thread') {
    const target = opts.thread || query
    const postId = extractRedditPostId(target)
    if (!postId) {
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: 'No reconocí un enlace o ID de hilo de Reddit válido (ej. https://www.reddit.com/r/mac/comments/abc123/...).' }
    }
    let postUnavailable = false
    let treeUnavailable = false
    const [post] = await hydrateRedditPosts([postId], opts.signal, () => { postUnavailable = true })
    if (post?.removed) {
      opts.onWithdrawal?.(post.id)
      opts.onArchivedPost?.(post, false)
      return {action, posts:[], comments:[], subreddits:[], urls:[], sourcesUsed:['arctic-shift'], markdown:'El archivo indica que la publicación fue retirada. No hay un texto de esa publicación que citar.'}
    }
    const path = new URL(target, 'https://www.reddit.com').pathname
    const community = /^\/r\/([a-z0-9_]+)\/comments\//i.exec(path)?.[1]
    const targetComment = archivePath(path)?.[4]?.toLowerCase()
    if (post) {
      opts.onArchivedPost?.(post, true)
      if ((community && post.subreddit.toLowerCase() !== community.toLowerCase()) || post.createdUtc > nowSec || (!targetComment && afterEpoch && post.createdUtc < afterEpoch)) {
        return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: 'La ficha del archivo no corresponde a la comunidad o la fecha del hilo solicitado.' }
      }
    }
    if (targetComment) {
      const response = await arcticGet('/comments/ids', {ids: targetComment}, opts.signal)
      const scope: CommentScope = {postId, subreddit: post?.subreddit ?? community, now: nowSec, after: afterEpoch, forSearch: true}
      // The ID endpoint is global. Require the record to identify the same post before attaching it to this citation.
      const rows = response.data.filter(row => row && commentId(row) === targetComment &&
        commentThread(row) === postId && commentInThread(row, postId, scope.subreddit))
      const removed = removedCommentKeys(rows, scope.subreddit, postId)
      for (const key of removed) opts.onWithdrawal?.(key)
      const comment = parseCommentNodes(rows, scope, removed).find(c => c.id === targetComment && c.permalink)
      const limited = !response.ok || postUnavailable
      if (!comment) {
        const markdown = removed.has(postId + '/' + targetComment) ? 'El archivo indica que este comentario fue retirado.'
          : !response.ok ? 'No se pudo consultar el comentario en Arctic Shift.' : 'El archivo no devolvió el comentario solicitado.'
        return {action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed: [], limited, markdown}
      }
      const href = 'https://www.reddit.com' + comment.permalink
      const date = formatDate(comment.createdUtc)
      const info = ['Archivo Arctic Shift', 'comentario de u/' + comment.author, date, 'estado actual en Reddit sin verificar'].filter(Boolean)
      const markdown = [info.join(' · '), href, comment.body, postUnavailable ? 'No se pudo comprobar la ficha de la publicación en el archivo.' : ''].filter(Boolean).join('\n')
      return {action, posts: [], comments: [comment], subreddits: [], urls: [href], sourcesUsed: ['arctic-shift'], limited, markdown}
    }
    const tree = await fetchRedditCommentTree(postId, Math.min(150, Math.max(40, limit * 6)), opts.signal,
      post?.subreddit ?? community, () => { treeUnavailable = true }, afterEpoch, false,
      opts.onWithdrawal ? {observed: keys => { for (const key of keys) opts.onWithdrawal!(key) }} : undefined)
    const limited = postUnavailable || treeUnavailable
    if (!post && !tree.length) {
      const markdown = limited ? `No se pudo completar la lectura del hilo de Reddit (${postId}) en Arctic Shift.`
        : `El archivo no devolvió la publicación ni comentarios de ese hilo (${postId}).`
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, limited, markdown }
    }
    sourcesUsed.push('arctic-shift')
    const url = post?.url ?? canonicalRedditUrl(undefined, community, postId)
    const header = post
      ? [
          `# [r/${post.subreddit}] ${post.title}`,
          url,
          [post.author && `u/${post.author}`, ...redditPostStats(post), formatDate(post.createdUtc), post.flair].filter(Boolean).join(' · '),
          ...(post.externalUrl ? [`Enlace del post: ${post.externalUrl}`] : []),
          ...(post.selftext ? ['', post.selftext] : []),
        ].join('\n')
      : `# Hilo de Reddit (${postId})\n${url}\n${postUnavailable ? 'No se pudo consultar la ficha de la publicación.' : 'No hay ficha de la publicación en el archivo.'}`
    const source = 'Fuente: archivo Arctic Shift. Estado actual en Reddit sin verificar.'
    const heading = `## Comentarios destacados (${tree.length} principales)`
    const prefix = source + '\n\n' + header + '\n\n'
    const rendered = renderCommentTree(tree, Math.max(12, limit), 18_000 - prefix.length - heading.length - 1)
    const commentsBlock = tree.length ? heading + '\n' + rendered.markdown
      : treeUnavailable ? 'No se pudo consultar el archivo de comentarios.' : '(Sin comentarios recuperados en el archivo.)'
    const fullPost: RedditPost | undefined = post ? { ...post, topComments: tree.slice(0, 12) } : undefined
    return {
      action,
      posts: fullPost ? [fullPost] : [],
      comments: tree,
      subreddits: [],
      urls: [url, ...rendered.urls],
      sourcesUsed,
      limited,
      markdown: truncate(prefix + commentsBlock, 18_000),
    }
  }

  // ── 3. Direct comment search inside subreddit(s) ──
  if (action === 'comments') {
    const subs = [...new Set([...parseSubreddits(opts.subreddit), ...extractSubredditsFromQuery(query)])]
    const cleanQ = query.replace(/(?:^|\s)\/?r\/[A-Za-z0-9_]{2,24}\b/gi, ' ').trim()
    if (!subs.length || !cleanQ) {
      return {
        action,
        posts: [],
        comments: [],
        subreddits: [],
        urls: [],
        sourcesUsed,
        markdown: 'Para buscar dentro de comentarios indica `query` y al menos un `subreddit` (por ejemplo: `subreddit: "LocalLLaMA"`).',
      }
    }
    const commentAfter = afterEpoch
    const allComments: RedditComment[] = []
    let unavailable = false
    for (const sub of subs.slice(0, 2)) {
      const res = await arcticGet('/comments/search', { subreddit: sub, body: cleanQ, after: commentAfter, limit: Math.min(25, limit * 2), sort: 'desc' }, opts.signal)
      if (!res.ok) unavailable = true
      const removed = removedCommentKeys(res.data, sub)
      for (const key of removed) opts.onWithdrawal?.(key)
      for (const raw of res.data) {
        if (!raw || typeof raw !== 'object') continue
        const id = commentId(raw)
        const linkId = commentThread(raw)
        if (!id || !linkId || !commentInThread(raw, linkId, sub) ||
          !commentInWindow(raw, {postId: linkId, now: nowSec, after: commentAfter}) ||
          removed.has(linkId + '/' + id)) continue
        const body = cleanBody(raw.body, 500)
        const author = String(raw.author ?? '')
        if (!body || isBotAuthor(author)) continue
        const score = Number(raw.score) || 0
        if (minScore !== undefined && score < minScore) continue
        const subName = sub
        const permalink = commentPermalink(raw, linkId, id, sub)
        allComments.push({
          id,
          author,
          score,
          createdUtc: Number(raw?.created_utc) || 0,
          body,
          depth: 0,
          subreddit: subName,
          linkId,
          permalink,
        })
      }
    }
    if (sort === 'top') allComments.sort((a, b) => b.score - a.score)
    else allComments.sort((a, b) => b.createdUtc - a.createdUtc)
    const kept = allComments.slice(0, limit)
    if (!kept.length) {
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed: [], limited: unavailable, markdown: unavailable ? 'No se pudo completar la consulta de comentarios en Arctic Shift.' : `Sin comentarios encontrados para «${cleanQ}» en ${subs.map((s) => `r/${s}`).join(', ')}.` }
    }
    const urls = [...new Set(kept.map((c) => (c.permalink ? `https://www.reddit.com${c.permalink}` : c.linkId ? canonicalRedditUrl(undefined, c.subreddit, c.linkId) : '')).filter(Boolean))]
    const md = [
      `Comentarios del archivo Arctic Shift para «${cleanQ}» (${kept.length}):`,
      ...kept.map((c) => {
        const u = c.permalink ? `https://www.reddit.com${c.permalink}` : canonicalRedditUrl(undefined, c.subreddit, c.linkId ?? '')
        const date = formatDate(c.createdUtc)
        return `- [r/${c.subreddit}] u/${c.author} (▲${c.score}${date ? ` · ${date}` : ''}) — ${u}\n  ${c.body.replace(/\s+/g, ' ').slice(0, 320)}`
      }),
    ].join('\n')
    const note = unavailable ? '\nNo se pudieron consultar todas las comunidades solicitadas.' : ''
    return { action, posts: [], comments: kept, subreddits: [], urls,
      sourcesUsed: [...new Set(kept.map(c => `arctic-shift:r/${c.subreddit}`))], limited: unavailable, markdown: truncate(md + note, 14_000) }
  }

  // ── 4. Subreddit browse OR global/targeted post search ──
  const explicitSubs = [...new Set([...parseSubreddits(opts.subreddit), ...extractSubredditsFromQuery(query)])]
  const cleanQ = query.replace(/(?:^|\s)\/?r\/[A-Za-z0-9_]{2,24}\b/gi, ' ').trim()
  const angles = [cleanQ]
  const angleOrigins = new Map<string, number[]>([[cleanQ, [0]]])
  const namedScopes = [explicitSubs, ...(opts.queries ?? []).slice(0, 5).map(q => extractSubredditsFromQuery(String(q)))]
  if (action === 'search') {
    for (const [index, alias] of (opts.queries ?? []).slice(0,5).entries()) {
      // A complementary query cannot change this search's subreddit scope or turn it into an unfiltered listing.
      if (typeof alias !== 'string') continue
      const variant = searchDomainScope(alias,scope?.domains,scope?.excludeDomains)
      if (!variant.accept('https://www.reddit.com')) continue
      if (extractSubredditsFromQuery(variant.topic).some(sub => !explicitSubs.some(s => s.toLowerCase() === sub.toLowerCase()))) continue
      const text = variant.topic.replace(/(?:^|\s)\/?r\/[A-Za-z0-9_]{2,24}\b/gi,' ').trim().slice(0,1800)
      if (!tokenize(text).some(word => !opinionWords.has(word))) continue
      if (!angles.includes(text)) angles.push(text)
      angleOrigins.set(text, [...(angleOrigins.get(text) ?? []), index + 1])
    }
  }
  // Only an ordinary, explicitly scoped search can ask the catalogue for an additional label.
  // Local and incognito callers disable archiveKeywordSearch, including after a restart.
  let translated: string | undefined
  const catalogue = 'https://es.wikipedia.org'
  if (action === 'search' && explicitSubs.length && angles.length === 1 && opts.archiveKeywordSearch &&
    scope?.accept(catalogue) && (!opts.acceptUrl || opts.acceptUrl(catalogue))) {
    translated = await englishTopicLabel(cleanQ, opts.signal)
    if (translated && searchableText(translated) !== searchableText(cleanQ)) angles.push(translated)
  }
  const records = new Map<string, { post: RedditPost; source: string; matchesTopic: boolean }>()
  const discovered = new Set<string>()
  const indexedMatches = new Set<string>()
  const wantsExperience = angles.some(q => tokenize(q).some(word => opinionWords.has(word)))
  const identifiers = (cleanQ.match(/[\p{L}\p{N}-]+/gu) ?? [])
    .filter(word => /[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]/.test(word))
    .map(word => new RegExp('\\b' + searchableText(word) + (/\d$/.test(word) ? '(?!\\d)' : '')))
  const allowsAlternative = /\b(?:o|or)\b/i.test(cleanQ)
  const matchesIdentifiers = (text: string) => !wantsExperience || !identifiers.length ||
    (allowsAlternative ? identifiers.some(id => id.test(text)) : identifiers.every(id => id.test(text)))
  const originsOf = (post: RedditPost, q: string) => (angleOrigins.get(q) ?? (q === translated ? [0] : [])).filter(i => {
    const named = namedScopes[i]
    return !named?.length || named.some(s => s.toLowerCase() === post.subreddit.toLowerCase())
  })
  const matchesAngle = (p: RedditPost, q: string) => q === translated ? containsTopicLabel(p, q) : matchesQuery(p, q)
  const matchesTopic = (p: RedditPost) => action !== 'search' || !cleanQ ||
    (matchesIdentifiers(searchableText([p.title, p.selftext, p.flair].join(' '))) && angles.some(q => matchesAngle(p, q)))
  const inScope = (p: RedditPost) =>
    (action !== 'search' || !cleanQ || angles.some(q => matchesAngle(p, q) && originsOf(p, q).length > 0)) &&
    (!explicitSubs.length || explicitSubs.some(sub => sub.toLowerCase() === p.subreddit.toLowerCase())) &&
    p.createdUtc <= nowSec && (!afterEpoch || p.createdUtc >= afterEpoch) &&
    (minScore === undefined || (p.score !== undefined && p.score >= minScore)) &&
    (!scope || scope.accept(p.url)) && (!opts.acceptUrl || opts.acceptUrl(p.url))

  let archiveUnavailable = false
  let archiveLimited = false
  let indexUnavailable = false
  const noteUnavailable = () => { indexUnavailable = true }

  const changedArchive = new Set<string>()
  const publishArchive = () => {
    if (!opts.onArchiveBatch || opts.signal?.aborted || !changedArchive.size) return
    const rows = [...changedArchive].map(id => {
      const {post, matchesTopic} = records.get(id)!
      const eligible = discovered.has(id) && matchesTopic && inScope(post)
      const queries = eligible ? [...new Set(angles.flatMap(q => matchesAngle(post, q) ?
        originsOf(post, q) : []))] : []
      return {post, eligible, queries}
    })
    changedArchive.clear()
    opts.onArchiveBatch(rows)
  }
  const addPost = (p: RedditPost, source: string, fromRequestedListing = true) => {
    if (opts.signal?.aborted) return false
    if (fromRequestedListing) {
      if (opts.onArchiveBatch && !discovered.has(p.id) && records.get(p.id)?.post.evidence === 'archive') changedArchive.add(p.id)
      discovered.add(p.id)
    }
    const relevant = !p.removed && matchesTopic(p)
    if (relevant && p.evidence === 'archive' && p.selftext && action === 'search') p.excerpt = topicExcerpt(p.selftext, angles)
    if (p.evidence === 'index' && relevant && inScope(p)) indexedMatches.add(p.id)
    if (opts.withdrawnIds === 'all' || opts.withdrawnIds?.has(p.id)) return false
    const existing = records.get(p.id)?.post
    // The archive establishes identity and date even if these disqualify the index entry.
    // The same archive can return the full text and a title-only copy.
    const richer = existing && (p.selftext.length > existing.selftext.length ||
      (p.selftext.length === existing.selftext.length && (p.score ?? -Infinity) > (existing.score ?? -Infinity)))
    if (existing?.removed) return false
    if (!existing || (p.evidence === 'archive' && (p.removed || existing.evidence === 'index' || richer))) {
      records.set(p.id, { post: p, source, matchesTopic: relevant })
      if (p.evidence === 'archive') {
        if (p.removed) opts.onWithdrawal?.(p.id)
        opts.onArchivedPost?.(p, relevant)
        if (opts.onArchiveBatch) changedArchive.add(p.id)
      }
    }
    return fromRequestedListing && relevant && inScope(p)
  }

  const discoverThreads = async () => {
    if (action !== 'search' || !cleanQ || !opts.discoverUrls) return
    const sitePrefix = explicitSubs.length === 1 ? `site:reddit.com/r/${explicitSubs[0]}` : 'site:reddit.com'
    const hits = await opts.discoverUrls(`${sitePrefix} ${cleanQ}`, { recency: time, limit: Math.min(20, limit * 2), signal: opts.signal, onUnavailable: noteUnavailable }).catch(() => { noteUnavailable(); return [] })
    if (opts.signal?.aborted) return
    const ids = new Set<string>()
    for (const h of hits) {
      const id = extractRedditPostId(h.url)
      if (!id || !/^https?:\/\//i.test(h.url) || ids.has(id)) continue
      ids.add(id)
      const pathname = new URL(h.url).pathname
      const sub = /^\/r\/([a-z0-9_]{2,24})\//i.exec(pathname)?.[1] ?? 'reddit'
      addPost({
        evidence: 'index', indexProvider: h.source, id, subreddit: sub,
        title: h.title.replace(/\s*:\s*r\/[A-Za-z0-9_]+\s*$/i, '').trim() || h.title,
        createdUtc: h.published ? Math.floor(Date.parse(h.published) / 1000) || 0 : 0,
        selftext: h.snippet,
        permalink: pathname,
        url: h.url,
      }, 'web-reddit-discovery')
    }
    publishArchive()
    if (!ids.size) return
    for (const p of await hydrateRedditPosts([...ids], opts.signal, () => { archiveUnavailable = true })) {
      if (ids.has(p.id)) addPost(p, 'arctic-shift:hydrate')
    }
    publishArchive()
  }

  const searchArchive = async () => {
    const targetSubs = [...explicitSubs]
    if (!targetSubs.length && action === 'search') {
      if (opts.archiveKeywordSearch === false) return
      const token = tokenize(cleanQ)[0]
      if (!token || token.length < 3) return
      const communities = await arcticGet('/subreddits/search', { subreddit_prefix: token, limit: 4 }, opts.signal)
      archiveUnavailable ||= !communities.ok
      const picked = communities.data
        .filter((s: any) => String(s?.display_name).toLowerCase() === token || Number(s?.subscribers) >= 5_000)
        .sort((a: any, b: any) => {
          const exact = (s: any) => Number(String(s?.display_name).toLowerCase() === token)
          return exact(b) - exact(a) || Number(b?.subscribers || 0) - Number(a?.subscribers || 0)
        })
        .map((s: any) => cleanSubreddit(s?.display_name ?? ''))
        .filter((s): s is string => !!s)
        .slice(0, 2)
      targetSubs.push(...picked)
    }
    for (const sub of targetSubs.slice(0, 3)) {
      if (opts.signal?.aborted) return
      const pageSize = action === 'subreddit' ? 100 : 50
      const params = {
        subreddit: sub, after: afterEpoch, limit: pageSize, sort: 'desc',
      }
      // The archive exposes removal status in the default record, but rejects it in a fields projection.
      const retain = (rows: unknown[]) => {
        let sufficient = false
        for (const row of rows) {
          const post = normalizePost(row)
          if (!post || opts.signal?.aborted) continue
          const fromCommunity = post.subreddit.toLowerCase() === sub.toLowerCase()
          const retained = addPost(post, `arctic-shift:r/${post.subreddit}`, fromCommunity)
          if (retained && (!wantsExperience || post.selftext)) sufficient = true
        }
        publishArchive()
        return sufficient
      }
      const listing = await arcticGet('/posts/search', params, opts.signal)
      archiveUnavailable ||= !listing.ok
      archiveLimited ||= Boolean(listing.rateLimited)
      let enoughEvidence = retain(listing.data)
      // A full page of recent posts is only a sample. A title can identify a thread without supplying testimony.
      if (!enoughEvidence && listing.ok && listing.data.length === pageSize && explicitSubs.length && action === 'search' && opts.archiveKeywordSearch && !opts.signal?.aborted) {
        // A second page uses the indexed community and timestamp. Scan this bounded sample
        // locally before asking the archive to search the entire community's text.
        const stamps = listing.data.map(row => Number(row?.created_utc)).filter(stamp =>
          Number.isSafeInteger(stamp) && stamp > (afterEpoch ?? 0) && stamp <= nowSec)
        const before = Math.min(...stamps)
        if (before < Math.max(...stamps)) {
          const older = await arcticGet('/posts/search', {...params, before, limit:100}, opts.signal)
          archiveUnavailable ||= !older.ok
          archiveLimited ||= Boolean(older.rateLimited)
          enoughEvidence = retain(older.data)
          if (enoughEvidence || older.rateLimited || opts.signal?.aborted) continue
        }
        const words = (translated ?? cleanQ).match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,48}/gu) ?? []
        const terms = words.filter(w => tokenize(w).some(t => !opinionWords.has(t)))
        const term = terms.find(w => /[a-z][A-Z]|[A-Z]{2}|[0-9]/.test(w)) ?? terms[0]
        if (term) {
          const targeted = await arcticGet('/posts/search', {...params, query: term.toLowerCase(), limit: 20}, opts.signal)
          archiveUnavailable ||= !targeted.ok
          archiveLimited ||= Boolean(targeted.rateLimited)
          retain(targeted.data)
        }
      }
    }
  }

  const discovery = Promise.all([searchArchive(), discoverThreads()]).then(() => undefined)
  if (opts.signal) await withinBudget(discovery, opts.signal, undefined)
  else await discovery

  // Apply time window, minScore, subreddit allowlist and ranking
  const ranked = [...records.values()].filter(r => discovered.has(r.post.id) && r.matchesTopic && inScope(r.post)).map(r => r.post)

  for (const p of ranked) p.relevance = Math.max(...angles.map(q => scorePost(p,q,sort,nowSec)))
  ranked.sort((a, b) => {
    if (wantsExperience && sort === 'relevance') {
      const hasArchiveText = (post: RedditPost) => Number(post.evidence === 'archive' && Boolean(post.selftext))
      const evidence = hasArchiveText(b) - hasArchiveText(a)
      if (evidence) return evidence
    }
    return (b.relevance ?? 0) - (a.relevance ?? 0)
  })
  const finalPosts = ranked.slice(0, limit)

  const subjects = angles.map(q => [...new Set(tokenize(q).filter(word => !opinionWords.has(word)))])
    .filter(terms => terms.length > 0)
  let reported = false
  if (wantsExperience) {
    for (const post of finalPosts) {
      if (post.evidence !== 'archive') continue
      const passage = queryPassage(post.selftext, subjects, true, matchesIdentifiers)
      if (passage.reported) {
        post.excerpt = passage.excerpt
        reported = true
      }
    }
  }
  // Search passages in the returned tree, including replies to other participants.
  if (opts.includeComments && finalPosts.length) {
    const candidates = finalPosts.filter(p => p.evidence === 'archive' && (p.numComments === undefined || p.numComments > 0))
    for (const post of candidates.slice(0, 3)) {
      if (opts.signal?.aborted) break
      let removed: ReadonlySet<string> | undefined
      const work = fetchRedditCommentTree(post.id, 30, opts.signal, post.subreddit,
        () => { archiveUnavailable = true }, opts.time ? afterEpoch : undefined, subjects.length > 0,
        opts.onCommentBatch || opts.onWithdrawal ? {withdrawn: opts.withdrawnIds, observed: keys => { removed = keys }} : undefined)
      const tree = opts.signal ? await withinBudget(work, opts.signal, []) : await work
      if (subjects.length) {
        const selected = selectComments(tree, subjects, wantsExperience, matchesIdentifiers)
        post.topComments = selected.map(entry => entry.comment)
        if (!selected.length && !wantsExperience) post.topComments = tree.slice(0, 3)
        reported ||= selected.some(entry => entry.reported)
      } else if (tree.length) {
        post.topComments = tree.slice(0, 3)
      }
      if (removed && !opts.signal?.aborted) {
        for (const key of removed) opts.onWithdrawal?.(key)
        opts.onCommentBatch?.(post, removed)
      }
    }
  }

  const removedIndex = [...indexedMatches].some(id =>
    records.get(id)?.post.removed || opts.withdrawnIds === 'all' || opts.withdrawnIds?.has(id))
  const removalNote = removedIndex ? 'El archivo identifica una publicación retirada entre los enlaces del índice.' : ''
  if (!finalPosts.length) {
    const scope = explicitSubs.length ? ` en ${explicitSubs.map((s) => `r/${s}`).join(', ')}` : ''
    const message = archiveUnavailable || indexUnavailable || opts.signal?.aborted
      ? archiveLimited ? 'Arctic Shift está limitando las peticiones. La búsqueda en Reddit quedó incompleta.'
        : archiveUnavailable || opts.signal?.aborted ? 'No se pudo completar la consulta a las fuentes de Reddit.'
        : 'El archivo no devolvió coincidencias y el índice externo no pudo completar la búsqueda de Reddit.'
      : `Sin resultados en Reddit para «${cleanQ || opts.subreddit || ''}»${scope}.`
    return {
      action,
      posts: [],
      comments: [],
      subreddits: [],
      urls: [],
      sourcesUsed: [],
      limited: Boolean(archiveUnavailable || indexUnavailable || opts.signal?.aborted),
      ...(removalNote ? { note: removalNote } : {}),
      markdown: [message, removalNote].filter(Boolean).join(' '),
    }
  }

  const headerParts = [
    action === 'subreddit' ? `Posts recientes en ${explicitSubs.map((s) => `r/${s}`).join(', ')}` : `Resultados en Reddit para «${cleanQ}»`,
    ...(explicitSubs.length && action !== 'subreddit' ? [explicitSubs.map((s) => `r/${s}`).join(', ')] : []),
    `orden: ${sort}`,
    ...(time !== 'all' ? [`ventana: ${time}`] : []),
    `${finalPosts.length} ${finalPosts.length === 1 ? 'hilo' : 'hilos'}`,
  ]
  const limited = Boolean(archiveUnavailable || indexUnavailable || opts.signal?.aborted)
  let note = ''
  if (archiveLimited) note = 'Arctic Shift limitó la consulta. Se muestran los datos recuperados antes del límite.'
  else if (archiveUnavailable || opts.signal?.aborted) note = 'La consulta de Reddit quedó incompleta. Se muestran los datos recuperados.'
  else if (indexUnavailable) note = 'El índice externo no pudo completar la búsqueda de Reddit.'
  if (removalNote) note = [note, removalNote].filter(Boolean).join(' ')
  if (wantsExperience && !reported) {
    const detail = opts.includeComments ? '' : ' La búsqueda profunda puede revisar también los comentarios disponibles.'
    note = [note, 'En los pasajes mostrados no se identificó con seguridad un relato de uso personal sobre el tema.' + detail].filter(Boolean).join(' ')
  }
  const md = [headerParts.join(' · '), note, ...finalPosts.map((p) => formatPostLine(p, true))].join('\n')
  return {
    action,
    posts: finalPosts,
    comments: finalPosts.flatMap((p) => p.topComments ?? []),
    subreddits: [],
    urls: finalPosts.flatMap(post => [post.url, ...(post.topComments ?? []).flatMap(c =>
      c.permalink ? ['https://www.reddit.com' + c.permalink] : [])]),
    sourcesUsed: [...new Set(finalPosts.map(p => records.get(p.id)!.source))],
    limited,
    ...(note ? {note} : {}),
    markdown: truncate(md, 16_000),
  }
}
