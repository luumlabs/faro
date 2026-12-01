// A folder that is NOT under the temporary folders, which the box always leaves writable. The tests that check «outside the
// temp, closed» used the test folder itself, which is outside only while the checkout is not under /tmp, /var/folders or
// $TMPDIR: a clone in a scratch folder got three false failures. Here: the checkout's own folder when it is outside, and
// otherwise a folder made for the purpose in the home, removed when the run ends.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const real = (p: string) => { try { return realpathSync(p) } catch { return p } }
const inside = (p: string, roots: string[]) => roots.some((r) => p === r || p.startsWith(`${r}/`))

export function tempRoots(): string[] {
  return [...new Set(['/tmp', '/var/folders', process.env.TMPDIR].filter((p): p is string => !!p).map(real))]
}

let made: string | undefined
export function fueraDeTemp(preferred: string): string {
  if (!inside(real(preferred), tempRoots())) return preferred
  if (!made) {
    const base = join(homedir(), '.faro-pruebas')
    mkdirSync(base, { recursive: true })
    made = mkdtempSync(join(base, 'fuera-'))
    const dir = made
    process.on('exit', () => { rmSync(dir, { recursive: true, force: true }); try { rmdirSync(base) } catch {} })
  }
  return made
}
