/*
 * How a site's name is written wherever she decides by it (the label over a live page, the heading of a private
 * form, the line that says where «Entrar» leads). Pure, proved in ui/test/site.test.ts.
 *
 * What says whose a host is sits at its right end: «accounts.google.com.security-check.evil.example» belongs to
 * evil.example. So a host is never cut on the right: when it is too long, what goes is its left end, and the part
 * that decides is told apart so it can be drawn in strong ink.
 */

const SECOND_LEVEL = new Set(['com', 'co', 'org', 'net', 'gob', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'mil', 'nom'])

/**
 * Domains under which anyone can have a name of their own: «evil.vercel.app» is not Vercel's, nor the same site as
 * «good.vercel.app». Not the whole public-suffix list — the ones a sign-in page or a small server is likely to be on.
 */
const SHARED = new Set(
  'github.io gitlab.io vercel.app netlify.app pages.dev workers.dev web.app firebaseapp.com appspot.com run.app herokuapp.com onrender.com fly.dev azurewebsites.net cloudfront.net amazonaws.com ngrok.io ngrok.app ngrok-free.app trycloudflare.com glitch.me repl.co replit.app replit.dev blogspot.com wordpress.com hf.space supabase.co deno.dev railway.app'.split(' '),
)

/** A host as it is compared and shown: lowercase, no final dot. */
function clean(host: string): string {
  return String(host ?? '').trim().toLowerCase().replace(/\.+$/, '')
}

/**
 * «accounts.google.com» → «google.com», «www.bbva.com.ar» → «bbva.com.ar»: close enough to the registrable domain
 * (the server's own rule, server/src/tools/provenance.ts `siteOf`, plus the shared domains above). An address made of
 * numbers, or one word, is whole.
 */
export function registrable(host: string): string {
  const h = clean(host)
  if (/^[\d.]+$/.test(h) || h.includes(':') || h.includes('[')) return h
  const parts = h.split('.').filter(Boolean)
  if (parts.length <= 2) return parts.join('.')
  const second = parts.at(-2)!
  const own = parts.slice(second.length <= 3 && SECOND_LEVEL.has(second) ? -3 : -2)
  return (SHARED.has(own.join('.')) ? parts.slice(-own.length - 1) : own).join('.')
}

/** The longest a site's name is written before its left end gives way. */
export const SITE_CHARS = 30

/**
 * A host in two pieces: `own`, the registrable domain, always whole; and `lead`, what comes before it — whole
 * labels only, as many as fit from the right, with «…» in front when some were left out.
 */
export function siteParts(host: string, max = SITE_CHARS): { lead: string; own: string } {
  const h = clean(host)
  const own = registrable(h)
  if (!own || own === h || !h.endsWith(`.${own}`)) return { lead: '', own: h }
  const labels = h.slice(0, h.length - own.length - 1).split('.')
  if (h.length <= max) return { lead: `${labels.join('.')}.`, own }
  let lead = ''
  while (labels.length && 1 + labels.at(-1)!.length + 1 + lead.length + own.length <= max) lead = `${labels.pop()}.${lead}`
  return { lead: `…${lead}`, own }
}

/** The same, as one word: «…security-check.evil.example». */
export function siteLabel(host: string, max = SITE_CHARS): string {
  const { lead, own } = siteParts(host, max)
  return lead + own
}

/** Whether two hosts are the same registrable site (a host and its own subdomains). */
export function sameSite(a: string | undefined, b: string | undefined): boolean {
  const x = a ? registrable(a) : ''
  return !!x && x.includes('.') && x === (b ? registrable(b) : '')
}
