import { truncate } from '../util.ts'
import { decodeEntities } from '../services/html-text.ts'
import type { SearchHit } from './web-research.ts'
import { withinBudget } from './search-budget.ts'
import { searchDomainScope } from './search-domains.ts'

/*
 * Fast, advanced Reddit research engine for Faro and its terminal CLI.
 *
 * Reddit shut down anonymous RSS feeds (2026-11-13) and returns HTTP 403 on keyless `.json` endpoints. Rather than
 * stealing browser cookies or bypassing anti-bot challenges, this engine uses only clean, sanctioned public surfaces:
 *   1. Arctic Shift (https://arctic-shift.photon-reddit.com/api):
 *      - `/api/posts/search?subreddit=...&limit=100&sort=desc` (indexed listing, ranked locally with BM25-style
 *        token scoring + engagement + recency so we never trigger server-side FTS timeouts);
 *      - `/api/posts/ids?ids=...` (single-call batch hydration of threads discovered globally);
 *      - `/api/comments/tree?link_id=...` (nested human comment trees, filtering bots and deleted entries);
 *      - `/api/comments/search?subreddit=...&body=...` (direct comment search);
 *      - `/api/subreddits/search?subreddit_prefix=...` (community discovery with subscriber counts).
 *   2. Global `site:reddit.com` thread discovery via Faro's multi-source web engine (Tavily / Brave / Exa / SearXNG /
 *      Gemini / Venice / sandboxed `ddgs` / Google & Bing News), hydrated in one batch through Arctic Shift.
 */

const ARCTIC_BASE = 'https://arctic-shift.photon-reddit.com/api'
const ARCTIC_UA = 'FaroResearch/1.0 (+https://luumlabs.com)'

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
  id: string
  subreddit: string
  title: string
  author?: string
  score?: number
  numComments?: number
  createdUtc: number
  selftext: string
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
  /** Global `site:reddit.com` thread URL discovery injected by web-research.ts. */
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

function cleanBody(text: unknown, maxLen: number): string {
  const s = decodeEntities(String(text ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!s || s === '[deleted]' || s === '[removed]') return ''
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

function canonicalRedditUrl(permalink: string | undefined, subreddit: string | undefined, id: string): string {
  if (permalink && permalink.startsWith('/')) {
    return `https://www.reddit.com${permalink.replace(/\/+$/, '')}/`
  }
  if (subreddit) return `https://www.reddit.com/r/${subreddit}/comments/${id}/`
  return `https://www.reddit.com/comments/${id}/`
}

function normalizePost(raw: any): RedditPost | undefined {
  const id = String(raw?.id ?? '').trim().toLowerCase()
  const title = cleanBody(raw?.title, 300)
  if (!/^[a-z0-9]{5,10}$/.test(id) || !title) return undefined
  const subreddit = cleanSubreddit(raw?.subreddit) ?? 'reddit'
  const permalink = typeof raw?.permalink === 'string' ? raw.permalink : undefined
  const url = canonicalRedditUrl(permalink, subreddit, id)
  const rawExternal = typeof raw?.url === 'string' && /^https?:\/\//i.test(raw.url) && !/^https?:\/\/([a-z0-9-]+\.)?reddit\.com\//i.test(raw.url) ? raw.url : undefined
  return {
    id,
    subreddit,
    title,
    author: typeof raw?.author === 'string' ? raw.author : undefined,
    score: typeof raw?.score === 'number' && Number.isFinite(raw.score) ? raw.score : undefined,
    numComments: typeof raw?.num_comments === 'number' && Number.isFinite(raw.num_comments) ? raw.num_comments : undefined,
    createdUtc: Number.isFinite(Number(raw?.created_utc)) ? Number(raw.created_utc) : 0,
    selftext: cleanBody(raw?.selftext, 1800),
    permalink: permalink ?? `/r/${subreddit}/comments/${id}/`,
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
      headers: { 'user-agent': ARCTIC_UA, accept: 'application/json' },
      redirect: 'error',
      signal: reqSignal,
    })
    const overloaded = res.status === 422 && /slow down|rate limit/i.test(await res.text())
    if (res.status === 429 || overloaded) {
      const retry = res.headers.get('retry-after')
      const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : undefined
      const until = seconds !== undefined ? Date.now() + seconds * 1_000 : Date.parse(retry ?? '')
      arctic.restsUntil = Math.max(Date.now() + arctic.restMs, Number.isFinite(until) ? until : 0)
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
  return res.data.map(normalizePost).filter((p): p is RedditPost => !!p)
}

/** Parse Arctic Shift `/api/comments/tree` nested structure cleanly, dropping bots and deleted nodes. */
function parseCommentNodes(nodes: any[], depth = 0, maxDepth = 2): RedditComment[] {
  const out: RedditComment[] = []
  for (const raw of nodes ?? []) {
    const d = raw?.data ?? raw
    if (!d || typeof d !== 'object') continue
    const author = String(d.author ?? '')
    const body = cleanBody(d.body, depth === 0 ? 700 : 420)
    const childList = Array.isArray(d.replies?.data?.children) ? d.replies.data.children : Array.isArray(d.replies) ? d.replies : []
    const replies = depth < maxDepth ? parseCommentNodes(childList, depth + 1, maxDepth) : []
    if (!body || isBotAuthor(author)) {
      // If a deleted parent holds valuable replies, surface top replies at current depth.
      if (replies.length) out.push(...replies.slice(0, 2))
      continue
    }
    out.push({
      id: String(d.id ?? ''),
      author,
      score: Number.isFinite(Number(d.score)) ? Number(d.score) : 0,
      createdUtc: Number.isFinite(Number(d.created_utc)) ? Number(d.created_utc) : 0,
      body,
      depth,
      ...(typeof d.subreddit === 'string' ? { subreddit: d.subreddit } : {}),
      ...(typeof d.permalink === 'string' ? { permalink: d.permalink } : {}),
      ...(replies.length ? { replies: replies.sort((a, b) => b.score - a.score).slice(0, depth === 0 ? 3 : 2) } : {}),
    })
  }
  return out.sort((a, b) => b.score - a.score)
}

/** Fetch top nested comments of a Reddit thread via Arctic Shift `/api/comments/tree`. */
export async function fetchRedditCommentTree(postId: string, limit = 80, signal?: AbortSignal): Promise<RedditComment[]> {
  const id = extractRedditPostId(postId)
  if (!id) return []
  const res = await arcticGet('/comments/tree', { link_id: id, limit: Math.min(200, Math.max(10, limit)) }, signal)
  if (!res.ok) return []
  return parseCommentNodes(res.data, 0, 2)
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had', 'not', 'but',
  'what', 'when', 'where', 'who', 'why', 'how', 'best', 'vs', 'about', 'into', 'your', 'you', 'can', 'will',
  'que', 'los', 'las', 'una', 'uno', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'del', 'como', 'sobre', 'mas',
  'más', 'pero', 'son', 'esta', 'este', 'esto', 'hay', 'reddit', 'subreddit', 'thread', 'post', 'posts',
])

// Asking for opinions describes the kind of source, not the subject it needs to discuss.
const opinionWords = new Set(['experience','experiences','experiencia','experiencias','opinion','opinions','opiniones','review','reviews','resena','resenas','testimonio','testimonios'])

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/r\/[a-z0-9_]+/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
}

/** Local BM25-inspired relevance + engagement + recency scoring on subreddit posts. */
function scorePost(post: RedditPost, query: string, sort: RedditSort, nowSec: number): number {
  const tokens = [...new Set(tokenize(query))]
  const titleLow = post.title.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const bodyLow = post.selftext.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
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
  const hay = `${post.title} ${post.selftext} ${post.flair ?? ''}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  const hits = tokens.filter((t) => hay.includes(t)).length
  return hits >= Math.min(tokens.length, Math.max(1,Math.ceil(available.length * 0.45)))
}

export function redditPostStats(post: RedditPost): string[] {
  return [
    ...(post.score !== undefined ? [`▲${post.score}`] : []),
    ...(post.numComments !== undefined ? [`💬${post.numComments}`] : []),
  ]
}

function formatPostLine(post: RedditPost, includeBody: boolean): string {
  const stats = redditPostStats(post)
  const date = formatDate(post.createdUtc)
  if (date) stats.push(date)
  if (post.flair) stats.push(`[${post.flair}]`)
  const lines = [`- [r/${post.subreddit}] ${post.title}${stats.length ? ` (${stats.join(' · ')})` : ''} — ${post.url}`]
  if (includeBody && post.selftext) {
    lines.push(`  ${post.selftext.replace(/\s+/g, ' ').slice(0, 320)}`)
  } else if (post.externalUrl) {
    lines.push(`  Enlace compartido: ${post.externalUrl}`)
  }
  if (post.topComments?.length) {
    for (const c of post.topComments.slice(0, 3)) {
      lines.push(`  > u/${c.author} (▲${c.score}): ${c.body.replace(/\s+/g, ' ').slice(0, 260)}`)
    }
  }
  return lines.join('\n')
}

function renderCommentTree(comments: RedditComment[], maxTop = 18): string {
  const lines: string[] = []
  const walk = (list: RedditComment[], indent: string, cap: number) => {
    for (const c of list.slice(0, cap)) {
      const date = formatDate(c.createdUtc)
      const head = `${indent}- **u/${c.author}** (▲${c.score}${date ? ` · ${date}` : ''}): ${c.body.replace(/\n+/g, ' ')}`
      lines.push(head)
      if (c.replies?.length) walk(c.replies, `${indent}  `, 3)
    }
  }
  walk(comments, '', maxTop)
  return lines.join('\n')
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
  const afterEpoch = timeToAfterEpoch(time, nowSec)
  const sourcesUsed: string[] = []

  // ── 1. Discover subreddits ──
  if (action === 'subreddits') {
    const prefix = cleanSubreddit(query.split(/\s+/)[0] ?? '') ?? query.replace(/[^A-Za-z0-9_]/g, '').slice(0, 24)
    if (!prefix) {
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: 'Indica una palabra o prefijo para buscar subreddits.' }
    }
    const res = await arcticGet('/subreddits/search', { subreddit_prefix: prefix, limit: Math.min(15, limit) }, opts.signal)
    if (res.ok) sourcesUsed.push('arctic-shift')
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
        markdown: res.rateLimited ? 'Arctic Shift está limitando peticiones en este momento; intenta en unos segundos.' : `No encontré subreddits que empiecen por «${prefix}».`,
      }
    }
    const md = [
      `Subreddits encontrados para «${prefix}» (${subs.length}):`,
      ...subs.map((s) => `- r/${s.name} (${s.subscribers.toLocaleString('en-US')} miembros) — ${s.url}${s.description ? `\n  ${s.description}` : ''}`),
    ].join('\n')
    return { action, posts: [], comments: [], subreddits: subs, urls: subs.map((s) => s.url), sourcesUsed, markdown: truncate(md, 10_000) }
  }

  // ── 2. Read full thread + nested comments ──
  if (action === 'thread') {
    const target = opts.thread || query
    const postId = extractRedditPostId(target)
    if (!postId) {
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: 'No reconocí un enlace o ID de hilo de Reddit válido (ej. https://www.reddit.com/r/mac/comments/abc123/...).' }
    }
    const hydrated = await hydrateRedditPosts([postId], opts.signal)
    const post = hydrated[0]
    const tree = await fetchRedditCommentTree(postId, Math.min(150, Math.max(40, limit * 6)), opts.signal)
    if (post || tree.length) sourcesUsed.push('arctic-shift')
    if (!post && !tree.length) {
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: `No pude recuperar el hilo de Reddit (${postId}) en este momento.` }
    }
    const url = post?.url ?? canonicalRedditUrl(undefined, undefined, postId)
    const header = post
      ? [
          `# [r/${post.subreddit}] ${post.title}`,
          url,
          [post.author && `u/${post.author}`, ...redditPostStats(post), formatDate(post.createdUtc), post.flair].filter(Boolean).join(' · '),
          ...(post.externalUrl ? [`Enlace del post: ${post.externalUrl}`] : []),
          ...(post.selftext ? ['', post.selftext] : []),
        ].join('\n')
      : `# Hilo de Reddit (${postId})\n${url}`
    const commentsBlock = tree.length ? `\n\n## Comentarios destacados (${tree.length} principales)\n${renderCommentTree(tree, Math.max(12, limit))}` : '\n\n(Sin comentarios recuperados en el archivo.)'
    const fullPost: RedditPost | undefined = post ? { ...post, topComments: tree.slice(0, 12) } : undefined
    return {
      action,
      posts: fullPost ? [fullPost] : [],
      comments: tree,
      subreddits: [],
      urls: [url],
      sourcesUsed,
      markdown: truncate(`${header}${commentsBlock}`, 18_000),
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
    for (const sub of subs.slice(0, 2)) {
      const res = await arcticGet('/comments/search', { subreddit: sub, body: cleanQ, after: commentAfter, limit: Math.min(25, limit * 2), sort: 'desc' }, opts.signal)
      if (res.ok) sourcesUsed.push(`arctic-shift:r/${sub}`)
      for (const raw of res.data) {
        const body = cleanBody(raw?.body, 500)
        const author = String(raw?.author ?? '')
        if (!body || isBotAuthor(author)) continue
        if (afterEpoch && !(Number(raw?.created_utc) >= afterEpoch && Number(raw.created_utc) <= nowSec)) continue
        const score = Number(raw?.score) || 0
        if (minScore !== undefined && score < minScore) continue
        const linkId = String(raw?.link_id ?? '').replace(/^t3_/, '')
        const subName = String(raw?.subreddit ?? sub)
        const rawPermalink = typeof raw?.permalink === 'string' ? raw.permalink.trim() : ''
        const safePermalink = rawPermalink.startsWith('/') && !rawPermalink.startsWith('//') ? rawPermalink : undefined
        const permalink = safePermalink ?? (linkId ? `/r/${subName}/comments/${linkId}/_/${raw?.id ?? ''}/` : undefined)
        allComments.push({
          id: String(raw?.id ?? ''),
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
      return { action, posts: [], comments: [], subreddits: [], urls: [], sourcesUsed, markdown: `Sin comentarios encontrados para «${cleanQ}» en ${subs.map((s) => `r/${s}`).join(', ')}.` }
    }
    const urls = [...new Set(kept.map((c) => (c.permalink ? `https://www.reddit.com${c.permalink}` : c.linkId ? canonicalRedditUrl(undefined, c.subreddit, c.linkId) : '')).filter(Boolean))]
    const md = [
      `Comentarios en Reddit para «${cleanQ}» (${kept.length}):`,
      ...kept.map((c) => {
        const u = c.permalink ? `https://www.reddit.com${c.permalink}` : canonicalRedditUrl(undefined, c.subreddit, c.linkId ?? '')
        const date = formatDate(c.createdUtc)
        return `- [r/${c.subreddit}] u/${c.author} (▲${c.score}${date ? ` · ${date}` : ''}) — ${u}\n  ${c.body.replace(/\s+/g, ' ').slice(0, 320)}`
      }),
    ].join('\n')
    return { action, posts: [], comments: kept, subreddits: [], urls, sourcesUsed, markdown: truncate(md, 14_000) }
  }

  // ── 4. Subreddit browse OR global/targeted post search ──
  const explicitSubs = [...new Set([...parseSubreddits(opts.subreddit), ...extractSubredditsFromQuery(query)])]
  const cleanQ = query.replace(/(?:^|\s)\/?r\/[A-Za-z0-9_]{2,24}\b/gi, ' ').trim()
  const angles = [cleanQ]
  if (action === 'search') {
    for (const alias of (opts.queries ?? []).slice(0,5)) {
      // A complementary query cannot change this search's subreddit scope or turn it into an unfiltered listing.
      if (typeof alias !== 'string') continue
      const variant = searchDomainScope(alias,scope?.domains,scope?.excludeDomains)
      if (!variant.accept('https://www.reddit.com')) continue
      if (extractSubredditsFromQuery(variant.topic).some(sub => !explicitSubs.some(s => s.toLowerCase() === sub.toLowerCase()))) continue
      const text = variant.topic.replace(/(?:^|\s)\/?r\/[A-Za-z0-9_]{2,24}\b/gi,' ').trim().slice(0,1800)
      if (tokenize(text).some(word => !opinionWords.has(word)) && !angles.includes(text)) angles.push(text)
    }
  }
  const postMap = new Map<string, RedditPost>()
  const postSources = new Map<string, Set<string>>()
  let archiveUnavailable = false
  let indexUnavailable = false
  const noteUnavailable = () => { indexUnavailable = true }

  const addPost = (p: RedditPost, source: string) => {
    const existing = postMap.get(p.id)
    if ((scope && !scope.accept(p.url)) || (opts.acceptUrl && !opts.acceptUrl(p.url))) return
    const sources = postSources.get(p.id) ?? new Set<string>()
    sources.add(source)
    postSources.set(p.id, sources)
    if (!existing || (p.score ?? -Infinity) > (existing.score ?? -Infinity) || (!existing.author && p.author)) {
      postMap.set(p.id, p)
    }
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
      const sub = h.url.match(/\/r\/([A-Za-z0-9_]{2,24})\//i)?.[1] ?? 'reddit'
      addPost({
        id, subreddit: sub,
        title: h.title.replace(/\s*:\s*r\/[A-Za-z0-9_]+\s*$/i, '').trim() || h.title,
        createdUtc: h.published ? Math.floor(Date.parse(h.published) / 1000) || 0 : 0,
        selftext: h.snippet,
        permalink: new URL(h.url).pathname,
        url: h.url,
      }, 'web-reddit-discovery')
    }
    if (!ids.size) return
    for (const p of await hydrateRedditPosts([...ids], opts.signal, noteUnavailable)) {
      if (ids.has(p.id)) addPost(p, 'arctic-shift:hydrate')
    }
  }

  const searchArchive = async () => {
    const targetSubs = [...explicitSubs]
    if (!targetSubs.length && action === 'search') {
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
      const res = await arcticGet('/posts/search', { subreddit: sub, after: afterEpoch, limit: 100, sort: 'desc' }, opts.signal)
      archiveUnavailable ||= !res.ok
      for (const raw of res.data) {
        const post = normalizePost(raw)
        if (!post || (action === 'search' && cleanQ && !angles.some(q => matchesQuery(post,q)))) continue
        addPost(post, `arctic-shift:r/${sub}`)
      }
    }
  }

  const discovery = Promise.all([searchArchive(), discoverThreads()]).then(() => undefined)
  if (opts.signal) await withinBudget(discovery, opts.signal, undefined)
  else await discovery

  // Apply time window, minScore, subreddit allowlist and ranking
  const ranked = [...postMap.values()].filter((p) => {
    if (explicitSubs.length && !explicitSubs.some((s) => s.toLowerCase() === p.subreddit.toLowerCase())) return false
    if (p.createdUtc > nowSec || (afterEpoch && p.createdUtc < afterEpoch)) return false
    if (minScore !== undefined && (p.score === undefined || p.score < minScore)) return false
    return true
  })

  for (const p of ranked) p.relevance = Math.max(...angles.map(q => scorePost(p,q,sort,nowSec)))
  ranked.sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))
  const finalPosts = ranked.slice(0, limit)

  // Path C: Optional comment enrichment on top threads
  if (opts.includeComments && finalPosts.length) {
    const toEnrich = finalPosts.filter((p) => (p.numComments ?? 0) > 0 || (p.score ?? 0) > 0).slice(0, Math.min(3, finalPosts.length))
    for (const p of toEnrich) {
      if (opts.signal?.aborted) break
      const work = fetchRedditCommentTree(p.id, 30, opts.signal)
      const tree = opts.signal ? await withinBudget(work, opts.signal, []) : await work
      if (tree.length) p.topComments = tree.slice(0, 3)
    }
  }

  if (!finalPosts.length) {
    const scope = explicitSubs.length ? ` en ${explicitSubs.map((s) => `r/${s}`).join(', ')}` : ''
    return {
      action,
      posts: [],
      comments: [],
      subreddits: [],
      urls: [],
      sourcesUsed: [],
      limited: Boolean(archiveUnavailable || indexUnavailable || opts.signal?.aborted),
      markdown: archiveUnavailable || indexUnavailable || opts.signal?.aborted
        ? 'No se pudo completar la consulta a las fuentes de Reddit.'
        : `Sin resultados en Reddit para «${cleanQ || opts.subreddit || ''}»${scope}.`,
    }
  }

  const headerParts = [
    action === 'subreddit' ? `Posts recientes en ${explicitSubs.map((s) => `r/${s}`).join(', ')}` : `Resultados en Reddit para «${cleanQ}»`,
    ...(explicitSubs.length && action !== 'subreddit' ? [explicitSubs.map((s) => `r/${s}`).join(', ')] : []),
    `orden: ${sort}`,
    ...(time !== 'all' ? [`ventana: ${time}`] : []),
    `${finalPosts.length} hilos`,
  ]
  const md = [headerParts.join(' · '), '', ...finalPosts.map((p) => formatPostLine(p, true))].join('\n')
  return {
    action,
    posts: finalPosts,
    comments: finalPosts.flatMap((p) => p.topComments ?? []),
    subreddits: [],
    urls: finalPosts.map((p) => p.url),
    sourcesUsed: [...new Set(finalPosts.flatMap((p) => [...(postSources.get(p.id) ?? [])]))],
    markdown: truncate(md, 16_000),
  }
}
