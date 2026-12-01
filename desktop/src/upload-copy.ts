import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/*
 * What the agents' browser hands a page's file input: only a copy the server made for this upload (server/src/tools/
 * browser.ts sealUploads), in <data>/runtimes/subidas/<id>/<n>/<name>. That folder is closed to writes for every box,
 * the terminal's in «Automático» included; Chromium opens the path by name, from outside the box, when the page sends
 * its form. A path anywhere else, a link, a second name of another file, or one reached through a link is not given.
 */
const COPY = /\/runtimes\/subidas\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\d+\/[^/]+$/

export function sealedCopy(file: string): boolean {
  if (!isAbsolute(file) || !COPY.test(file)) return false
  try {
    const st = lstatSync(file)
    return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && realpathSync(file) === file
  } catch {
    return false
  }
}
