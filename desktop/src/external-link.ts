/*
 * Which links a Faro window hands to macOS instead of opening them inside itself (main.ts: lockToUi, the
 * `faro:openExternal` door). A web address opens in her browser; a `mailto:` link, which the Markdown door lets
 * through (ui/src/components/markdown.ts), opens her mail app. Nothing else leaves Faro: no `file:`, no `javascript:`,
 * no other app's scheme. No Electron here: the desktop tests drive it.
 */

/** Mail clients that honour these fields would attach a file of hers to a message a link prepared. */
const ATTACHING = /^(attach|attachment|attachments)$/i

export function opensOutside(url: unknown): url is string {
  if (typeof url !== 'string') return false
  if (/^https?:\/\//i.test(url)) return true
  if (!/^mailto:/i.test(url)) return false
  try {
    const u = new URL(url)
    return u.protocol === 'mailto:' && ![...u.searchParams.keys()].some((k) => ATTACHING.test(k))
  } catch {
    return false
  }
}
