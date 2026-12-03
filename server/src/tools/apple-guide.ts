import { Parser } from 'htmlparser2'
import { appleGuideEdition, appleGuidePage, appleGuidePlatform, matchesAppleGuideEdition } from './official-docs.ts'
import { releasePassage, type Release } from './software-release.ts'
import { searchPassage } from './search-passage.ts'

/** Recognize the manual before parsing its topic. Unsupported paths stay as discovery links. */
export function isAppleGuide(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.hostname === 'support.apple.com' && /^\/(?:[^/]+\/)?guide\/(?:ipad|safari)(?:\/|$)/i.test(url.pathname)
  } catch { return false }
}

function chapter(raw: string) {
  const page = appleGuidePage(raw)
  if (!page) return
  const id = /(?:^|-)([a-z]+[0-9][a-z0-9]*)$/i.exec(page.article)?.[1]
  if (id) return { ...page, id: id.toLowerCase() }
}

function sameVersion(a?: string, b?: string): boolean {
  return (a ?? '').replace(/(?:\.0)+$/, '') === (b ?? '').replace(/(?:\.0)+$/, '')
}

function sameEdition(first: NonNullable<ReturnType<typeof chapter>>, second?: ReturnType<typeof chapter>): boolean {
  return !!second && sameVersion(first.application, second.application) && sameVersion(first.platform, second.platform)
}

/** The publisher's current catalog can contain transient OS-specific paths. Historic search results keep their edition. */
export function appleGuideTarget(raw: string, query: string, source: string) {
  const original = chapter(raw)
  if (!original) return
  const platform = appleGuidePlatform(query)
  if (platform && platform !== original.guide) return
  const edition = appleGuideEdition(query)
  if (edition && !matchesAppleGuideEdition(raw, edition)) return
  const current = !edition && source === 'official-docs:apple'
  const url = new URL(raw)
  if (current) {
    const locale = original.locale === 'en-us' ? '' : '/' + original.locale
    const system = original.guide === 'ipad' ? 'ipados' : 'mac'
    url.pathname = locale + '/guide/' + original.guide + '/' + original.id + '/' + system
  }
  url.search = url.hash = ''
  url.pathname = url.pathname.replace(/\/$/, '')
  const sameTopic = (page: ReturnType<typeof chapter>) =>
    !!page && page.id === original.id && page.locale === original.locale && page.guide === original.guide
  const accepts = (candidate: string) => {
    const page = chapter(candidate)
    return !!page && sameTopic(page) && (current ? !page.application : sameEdition(original, page))
  }
  return { url: url.href, original, accepts, sameTopic: (link: string) => sameTopic(chapter(link)) }
}

type GuideTarget = NonNullable<ReturnType<typeof appleGuideTarget>>

const excluded = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'nav', 'aside', 'footer', 'form', 'svg', 'dialog'])
const block = new Set(['p', 'div', 'li', 'tr', 'section', 'article', 'figcaption', 'dt', 'dd', 'br'])
const proseTags = new Set(['p', 'li', 'td', 'dd', 'figcaption'])

/** The index can be larger than the chapter. Only collect visible text inside the publisher's identified topic. */
export function appleGuidePassage(html: string, finalUrl: string, target: GuideTarget, query: string, chars: number, release?: Release) {
  if (!target.accepts(finalUrl)) return
  let depth = 0, hidden = 0, head = 0, section = 0, topic = 0, heading = 0, selector = 0, prose = 0, link = 0
  let title = '', canonical = '', selected = '', language = ''
  const languageMatches = (raw: string) => {
    const locale = raw.toLowerCase()
    return locale.includes('-') ? locale === target.original.locale : locale === target.original.lang
  }
  let nonLinkCharacters = 0, closed = false, conflicting = false
  const content: string[] = []
  const append = (text: string) => {
    content.push(text)
    if (heading && title.length < 512) title += text.slice(0, 512 - title.length)
    if (prose && !link && !heading && nonLinkCharacters < 60) nonLinkCharacters += text.replace(/\s/g, '').length
  }
  const parser = new Parser({
    onopentag(tag, attrs) {
      depth++
      if (hidden) return
      if (excluded.has(tag) || 'hidden' in attrs || 'inert' in attrs || attrs['aria-hidden']?.toLowerCase() === 'true' ||
          attrs.role === 'navigation' || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(attrs.style ?? '')) {
        hidden = depth
        return
      }
      if (tag === 'head') head = depth
      if (tag === 'html') language = attrs.lang ?? ''
      if (head && tag === 'link' && attrs.rel?.toLowerCase().split(/\s+/).includes('canonical')) {
        if (canonical && canonical !== attrs.href) conflicting = true
        canonical = attrs.href ?? ''
      }
      if (tag === 'select' && attrs.id === 'version-dropdown') selector = depth
      if (selector && depth === selector + 1 && tag === 'option' && 'selected' in attrs && !('disabled' in attrs)) {
        if (selected) conflicting = true
        selected = attrs['data-direct-url'] ?? ''
      }
      if (attrs.id === 'article-section') section = depth
      if (section && tag === 'body' && attrs.id?.toLowerCase() === target.original.id) {
        if (closed || topic) conflicting = true
        topic = depth
        if (attrs.lang && !languageMatches(attrs.lang)) conflicting = true
      }
      if (!topic) return
      if (!prose && proseTags.has(tag)) prose = depth
      if (tag === 'a') { link = depth; content.push(release ? ' [' : ' ') }
      if (tag === 'h1' && !title) heading = depth
      if (block.has(tag) || /^h[1-6]$/.test(tag)) content.push('\n')
      if (tag === 'td' || tag === 'th') content.push(' ')
      // Some controls are named exclusively in the inline image's accessible label.
      if (tag === 'img' && attrs.alt) append(' ' + attrs.alt + ' ')
    },
    ontext(value) { if (topic && !hidden) append(value) },
    onclosetag(tag) {
      if (!hidden && topic && (block.has(tag) || /^h[1-6]$/.test(tag))) content.push('\n')
      if (depth === topic) { closed = true; topic = 0 }
      if (depth === hidden) hidden = 0
      if (depth === head) head = 0
      if (depth === section) section = 0
      if (depth === heading) heading = 0
      if (depth === selector) selector = 0
      if (depth === prose) prose = 0
      if (depth === link) { link = 0; content.push(release ? '](link) ' : ' ') }
      depth--
    },
  })
  parser.end(html)
  if (conflicting || !languageMatches(language) || !target.sameTopic(canonical) || !closed || !title.trim() || nonLinkCharacters < 36) return
  // An old edition also advertises a version-neutral SEO canonical. Its selected edition is the evidence.
  const chosen = chapter(selected)
  if (selected && !target.sameTopic(selected)) return
  if (target.original.application && !sameEdition(target.original, chosen)) return
  const advertised = chapter(canonical)!
  if (advertised.application && !sameEdition(advertised, chosen)) return
  const body = content.join('').split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
  const citation = new URL(finalUrl)
  citation.search = citation.hash = ''
  const excerpt = release ? releasePassage(release, query, title.trim(), citation.href, body, chars) : searchPassage(body, query, chars, title)
  if (excerpt) return { url: citation.href, title: title.trim(), excerpt }
}
