/**
 * The most one file may weigh to be handed to a page (tools/browser.ts browser_upload; the agents' browser checks
 * it again). The page reads it from disk as it sends it, so the limit is only there for a mistake: it was 50 MB,
 * and a video someone asks Faro to post can weigh more.
 */
export const UPLOAD_MAX_BYTES = 2 * 1024 ** 3
export const UPLOAD_MAX_WORDS = '2 GB'
