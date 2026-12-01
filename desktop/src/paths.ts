import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { t } from './i18n/index.ts'

/** Where things live in development (repo checkout) and in the packaged .app (Resources). */
const repo = resolve(__dirname, '../..')

export const paths = {
  dev: !app.isPackaged,
  data: () => app.getPath('userData'),
  ui: () => (app.isPackaged ? join(process.resourcesPath, 'ui/index.html') : join(repo, 'ui/dist/index.html')),
  serverEntry: () => {
    if (app.isPackaged) return join(process.resourcesPath, 'server/dist/main.js')
    const built = join(repo, 'server/dist/main.js')
    return process.env.FARO_SERVER_BUILT === '1' && existsSync(built) ? built : join(repo, 'server/src/main.ts')
  },
  serverCwd: () => (app.isPackaged ? join(process.resourcesPath, 'server') : join(repo, 'server')),
  tsnet: () => (app.isPackaged ? join(process.resourcesPath, 'bin/faro-tsnet') : join(repo, 'native/tsnet/bin/faro-tsnet')),
  macctl: () => (app.isPackaged ? join(process.resourcesPath, 'bin/macctl') : join(repo, 'native/macctl/bin/macctl')),
  /** Owner authentication (Touch ID or the login password) for sensitive actions on a Mac without Touch ID. */
  claudeLogin: () => (app.isPackaged ? join(process.resourcesPath, 'bin/claude-login.command') : join(repo, 'server/deploy/claude-login.command')),
  authHelper: () => (app.isPackaged ? join(process.resourcesPath, 'bin/faro-auth') : join(repo, 'native/auth/bin/faro-auth')),
  /** Whether macOS lets Faro notify, asked from Faro's own process (native/notices: a Node-API add-on, never a prompt). */
  noticesAddon: () => (app.isPackaged ? join(process.resourcesPath, 'native/faro_notices.node') : join(repo, 'native/notices/bin/faro_notices.node')),
  /** Loaded first by the packaged server's Node: modules only from inside the app (desktop/build/server-guard.cjs). */
  serverGuard: () => (app.isPackaged ? join(process.resourcesPath, 'server/guard.cjs') : undefined),
}

/**
 * The PATH for the server and what it starts (MCP servers need npx/uvx and the person's tools): apps opened from
 * Finder get a minimal one. The packaged app never runs the person's shell start-up files to find it: whatever
 * ~/.zprofile ran would run as a child of Faro, with Faro's permissions (Accessibility, Screen Recording…), and
 * whatever launched Faro could pass its own PATH. It takes macOS's own list (/etc/paths, /etc/paths.d through
 * path_helper) and the usual tool folders instead. Development keeps the login shell's PATH.
 */
let cachedPath: string | undefined
export function loginPath(): string {
  if (cachedPath !== undefined) return cachedPath
  let found: string[] = []
  if (app.isPackaged) {
    try {
      const out = execFileSync('/usr/libexec/path_helper', ['-s'], { encoding: 'utf8', timeout: 5000, env: {} })
      found = (/PATH="([^"]*)"/.exec(out)?.[1] ?? '').split(':')
    } catch {}
    const home = homedir()
    found.push(...['.local/bin', '.cargo/bin', '.bun/bin', '.deno/bin', '.docker/bin'].map((d) => join(home, d)))
  } else {
    found = (process.env.PATH ?? '').split(':')
    try {
      found.push(...execFileSync('/bin/zsh', ['-lc', 'echo -n "$PATH"'], { encoding: 'utf8', timeout: 5000 }).trim().split(':'))
    } catch {}
  }
  const extra = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  cachedPath = [...new Set([...found, ...extra].filter((p) => p.startsWith('/')))].join(':')
  return cachedPath
}

/**
 * The Node runtime for the server. The packaged app only ever uses its own (signed with Faro's certificate, hardened, with npm/npx
 * for connectors): nothing to install on the Mac, and nothing outside the app (FARO_NODE, the PATH) can stand in for
 * it and receive the server's tokens. Development prefers the explicitly selected Node, npm's own Node, then the
 * invoking terminal's PATH (nvm/fnm), before a login-shell lookup and common installs. Every candidate must run 26+.
 */
export function findNode(): string {
  if (app.isPackaged) {
    const own = join(process.resourcesPath, 'node', 'bin', 'node')
    if (existsSync(own)) return own
    throw new Error(t('paths.faltaElNodeJsDeFaroDentroDe'))
  }
  const usable = (candidate: string | undefined): candidate is string => {
    if (!candidate || !existsSync(candidate)) return false
    try {
      const version = execFileSync(candidate, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 5000, env: { ...process.env, NODE_OPTIONS: '' } }).trim()
      return Number(/^(\d+)\./.exec(version)?.[1]) >= 26
    } catch {
      return false
    }
  }
  if (process.env.FARO_NODE) {
    if (usable(process.env.FARO_NODE)) return process.env.FARO_NODE
    throw new Error(t('paths.nodeElegidoNoCompatible'))
  }
  const candidates = [process.env.npm_node_execpath, ...(process.env.PATH ?? '').split(':').map((dir) => resolve(dir, 'node'))]
  for (const candidate of new Set(candidates)) if (usable(candidate)) return candidate
  try {
    const p = execFileSync('/bin/zsh', ['-lc', 'command -v node'], { encoding: 'utf8', timeout: 5000 }).trim()
    if (usable(p)) return p
  } catch {}
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', join(homedir(), '.local/bin/node')]) if (usable(p)) return p
  throw new Error(t('paths.noEncontreNodeJsParaEl'))
}
