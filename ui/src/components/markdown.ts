import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { fenceStep, type Fence } from './chat/prose.ts'

/*
 * The one door through which words become HTML (Prose, <Markdown>, Memoria's inline text): everything a model, a web
 * page or a file wrote is Markdown rendered by `marked` and then cut down to Markdown's own shapes. Nobody else calls
 * DOMPurify or sets innerHTML with outside text (ui/test/markdown-policy.test.ts keeps it so).
 *
 * The rule (audit of 10 Nov 2026, M5): an answer can be text, lists, tables, code and links — it can never wear the
 * app's clothes. So: a tag allow-list (no form controls, images, frames, SVG or styles), and no `class`, `id`,
 * `style`, `data-*` or `aria-*`: raw HTML in an answer cannot draw a permission card, a button or a banner with the
 * app's own CSS, nor name itself after one of its elements.
 *
 * Kept on purpose, because `marked` itself writes them:
 *  - `class="language-…"` on <code> (a fenced block's language), and only that class, only there;
 *  - `align` on <th>/<td> (a table's `:--:` columns) and `start` on <ol> (a list that starts at 3);
 *  - `href` on <a>, for absolute http(s) and mailto links only; every link opens outside. Its `title` is never the
 *    answer's: it is written here, and it is the real destination. A link whose words name another address shows
 *    where it really goes (`linkText`).
 * A task list's box is drawn as a character (☐ ☑), so no <input> is ever needed. What Prose adds afterwards for its
 * note calls and tables (classes, data-n, data-label) is the app's own, written after this door.
 */

marked.setOptions({ gfm: true, breaks: true })
marked.use({ renderer: { checkbox: ({ checked }) => (checked ? '☑ ' : '☐ ') } })

/** Everything a rendered answer may be made of. */
export const PROSE_TAGS = [
  ...['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code'],
  ...['em', 'strong', 'del', 'b', 'i', 'u', 's', 'sub', 'sup', 'kbd', 'mark', 'a'],
  ...['table', 'thead', 'tbody', 'tr', 'th', 'td'],
] as const

/** One line of Memoria: emphasis, code and links, nothing that makes a block. */
export const INLINE_TAGS = ['code', 'em', 'strong', 'del', 'a', 'br'] as const

/** A link an answer may carry: absolute, to the web or to a mail address. Nothing relative (it would resolve inside the app). */
export const safeHref = (href: string) => /^(https?:\/\/|mailto:)/i.test(href.trim())

/** Whether an attribute survives on a tag: the short list above, each on its own tag, and nothing else. */
export function keepsAttr(tag: string, name: string, value: string): boolean {
  const t = tag.toLowerCase()
  switch (name.toLowerCase()) {
    case 'href':
      return t === 'a' && safeHref(value)
    case 'class':
      return t === 'code' && /^language-[\w+#.-]{1,40}$/.test(value)
    case 'align':
      return (t === 'th' || t === 'td') && /^(left|center|right)$/.test(value)
    case 'start':
      return t === 'ol' && /^\d{1,9}$/.test(value)
    default:
      return false
  }
}

const ATTRS = ['href', 'class', 'align', 'start']

const BIDI = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g
// Characters with no width or no face of their own, and the dots that look like «.» (and that the URL parser reads as one).
const INVISIBLE = /[\p{Cf}\u034F\u115F\u1160\u180E\u3164\uFFA0]/gu
const LOOKALIKE_DOTS = /[\u2024\u3002\uFF0E\uFF61]/g
const DOMAIN = /(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]{1,23}/gi

/** The host a link really opens (punycode for a name in another script), or '' when it is not a web address. */
function hostOf(href: string): string {
  try {
    const u = new URL(href.trim())
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase().replace(/^www\./, '') : ''
  } catch {
    return ''
  }
}

/**
 * The words a link is shown with. An answer chooses a link's words and its destination separately, so the words can
 * name one place while the click opens another («https://mibanco.com/login» going to another site, or a name tucked
 * before an «@»). The destination wins:
 *  - words that are themselves an address of a different site are replaced by the real host;
 *  - words that merely mention a different site keep reading as written, with the real host after them;
 *  - marks that reorder text on screen are dropped.
 * Ordinary words («este artículo») and an address that matches where it goes are left alone.
 */
export function linkText(text: string, href: string): string {
  // What she reads loses the invisible marks (a joiner keeps joining an emoji); what is checked also loses those, and
  // is read the way a browser would: a lookalike dot is a dot.
  const words = text.replace(BIDI, '').replace(INVISIBLE, (c) => (c === '\u200D' ? c : ''))
  const checked = text.normalize('NFKC').replace(INVISIBLE, '').replace(LOOKALIKE_DOTS, '.')
  const host = hostOf(href)
  if (!host) return words
  const same = (name: string) => {
    const n = name.toLowerCase().replace(/^www\./, '')
    return n === host || host.endsWith(`.${n}`)
  }
  let userinfo = false
  try {
    const u = new URL(href.trim())
    userinfo = !!(u.username || u.password)
  } catch {}
  const t = checked.trim()
  // The words are an address: with a scheme, or a bare host with or without a path.
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+$/i.test(t) || /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]{1,23}(?:[/?#]\S*)?$/i.test(t)) {
    let named = ''
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`)
      named = u.username || u.password ? '' : u.hostname
    } catch {}
    // A name written in another script is shown as the address it really is.
    return named && same(named) && !userinfo && !host.includes('xn--') ? words : host
  }
  const foreign = (checked.match(DOMAIN) ?? []).some((name) => !same(name))
  return foreign || userinfo ? `${words} (${host})` : words
}

// The allow-list above is the first cut; this is the second, per tag and value, and the links' way out.
if (DOMPurify.isSupported)
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!node.attributes) return
    for (const a of [...node.attributes]) if (!keepsAttr(node.tagName, a.name, a.value)) node.removeAttribute(a.name)
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? ''
      const before = node.textContent ?? ''
      const shown = linkText(before, href)
      if (shown !== before) node.textContent = shown
      // Hovering says where it goes, in the app's words, never the answer's.
      if (hostOf(href)) node.setAttribute('title', href.trim().slice(0, 300))
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  })

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function clean(html: string, text: string, tags: readonly string[]): string {
  // With no DOM to sanitize in (a test, a worker) nothing passes as HTML: the words, escaped.
  if (!DOMPurify.isSupported) return escapeHtml(text)
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: [...tags], ALLOWED_ATTR: ATTRS, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false }) as string
}

/**
 * marked parses recursively: thousands of nesting markers on one line («>>>>…», «1. 1. 1. …») overflow the stack
 * and it throws while a message is drawn. Such text is shown as the words it is, escaped.
 */
function parsed(parse: () => string, text: string, block: boolean): string {
  try {
    return parse()
  } catch {
    return block ? `<p>${escapeHtml(text)}</p>` : escapeHtml(text)
  }
}

/**
 * marked takes quadratic time on a long run of emphasis marks («_» «*» «~»): an answer stuck repeating one froze the
 * window for seconds on every frame. Past this many marks in one text, they are written as the characters they are.
 */
const MARKS_LIMIT = 2000
/** Every mark escaped, except inside a fenced block, where it is already only text. */
function escapeMarks(text: string): string {
  let fenced: Fence | null = null
  return text
    .split('\n')
    .map((line) => {
      const before = fenced
      fenced = fenceStep(fenced, line)
      return before || fenced ? line : line.replace(/[*_~]/g, '\\$&')
    })
    .join('\n')
}
/**
 * The same for a long run of spaces or tabs (a padded table cell, degenerate output): marked's inline lexer is
 * quadratic on it. Past this many in a row they are cut to this many, which reads the same (any run this long is
 * only indentation or padding). A run of blank lines this long is cut to one blank line, which is how it reads.
 */
const BLANKS_LIMIT = 200
const BLANKS = new RegExp(`[ \\t]{${BLANKS_LIMIT + 1},}`, 'g')
const BLANKS_CUT = ' '.repeat(BLANKS_LIMIT)
const LINES = new RegExp(`\\n{${BLANKS_LIMIT + 1},}`, 'g')
export const calm = (text: string): string => {
  if (text.length > BLANKS_LIMIT) text = text.replace(BLANKS, BLANKS_CUT).replace(LINES, '\n\n')
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if ((c === 42 || c === 95 || c === 126) && ++n > MARKS_LIMIT) return escapeMarks(text)
  }
  return text
}

/** Markdown from outside (an answer, a note, a skill's file) as safe HTML. */
export function markdownHtml(text: string): string {
  return clean(parsed(() => marked.parse(calm(text), { async: false }) as string, text, true), text, PROSE_TAGS)
}

/** One line of Markdown as safe inline HTML (no paragraphs, lists or tables). */
export function inlineMarkdownHtml(text: string): string {
  return clean(parsed(() => marked.parseInline(calm(text), { async: false }) as string, text, false), text, INLINE_TAGS)
}
