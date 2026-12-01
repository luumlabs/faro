import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { log } from '../util.ts'
import { uploadRoot } from './upload-copies.ts'
import { guardLaunch } from './app-launch.ts'

/*
 * The macOS Seatbelt box (sandbox-exec) around everything Faro runs on the person's behalf that is not Faro's own
 * code: the agents' terminal (shell_run), plugins written by agents and local MCP servers. The kernel enforces
 * the profile on the process and every child it starts, whatever the program does:
 *
 *   - secrets and Faro's own data are never read nor written: Faro's data folder (faro.db, the agents' browser
 *     cookies, media), the Keychain files, ~/.ssh, ~/.aws, ~/.gnupg, other credential stores, Mail, Messages and
 *     the browsers' profiles; the Keychain service itself is out of reach too (`security find-generic-password`);
 *   - writes go only to the box's own folder and the temporary folders (plus folders the person chose for that
 *     connection);
 *   - the network is off, the internet only (never this Mac), or everything except Faro's own ports;
 *   - it cannot signal processes outside its box (it cannot kill Faro).
 *
 * Seatbelt applies the LAST rule that matches, so the profile reads top to bottom: broad allowance, write
 * confinement, the secrets, then the few exceptions Faro itself grants inside them (a plugin's own folder).
 * It cannot tell apart remote addresses other than this Mac, so it does not keep a box off the local network.
 *
 * The agents' terminal in automatic mode (the person's choice: «tu Mac entera») uses a wider scope, `home`: it reads
 * and writes anywhere in her home folder, Faro's data folder included (Actual's `actual-server/`), and only what
 * would corrupt Faro or pop a macOS password dialog stays closed (faroClosed: faro.db*, secrets.enc, the Tailscale
 * state, the backups, the Keychain files and the Keychain service); Faro's runtimes are read and run, never changed.
 *
 * Every rule names a path, so neither scope may rename, delete or chmod the folders that hold what it closes
 * (`mv ~/Library ~/L` would leave ~/L/Keychains open): it works inside them as anywhere else (keepHolders).
 *
 * Fail closed: without sandbox-exec nothing runs, unless FARO_DEV_NO_SANDBOX=1 (development only; the desktop
 * app removes it in the packaged build).
 */

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

export const SANDBOX_MISSING =
  'No lo ejecuté: esto corre dentro de la caja de seguridad de macOS (sandbox-exec) y no está disponible en este equipo. Sin la caja, Faro no ejecuta comandos, plugins ni conectores locales.'

/**
 * The agents' terminal cannot open apps nor script them (`launchApps: false`): LaunchServices and Apple Events are
 * closed in its box, and then `open` says something misleading («Unable to find application named 'Telegram'») and
 * osascript just hangs. What the agent reads instead names the tool that does it, so it does not go round in circles.
 */
export const LAUNCH_BLOCKED =
  'La terminal de Faro no abre ni controla apps (open, osascript, lsregister, shortcuts): está cerrado a propósito, y no significa que la app no esté instalada. Para abrir una app o traerla al frente usa mac_open_app (al_frente: true si tu persona quiere verla); para una web, el navegador de Faro; para usar una app, mac_ui y las demás herramientas mac_*, o la conexión de esa app si la tiene. No lo intentes por otra vía desde la terminal.'

const LAUNCHERS = new Set(['open', 'osascript', 'lsregister', 'shortcuts', 'automator'])
/** Words that may come before the command itself. */
const PREFIXES = new Set(['sudo', 'exec', 'command', 'nohup', 'env', 'time', 'builtin', 'noglob', 'caffeinate'])

/** Literal shell words grouped by command. Quoted text stays an argument, including its parentheses.
 * This is only a diagnostic preflight, never the sandbox boundary: expansions and scripts run in Seatbelt.
 */
export function shellCommands(command: string): string[][] {
  const commands: string[][] = []
  let words: string[] = [], word = '', quote = '', escaped = false, present = false
  const finishWord = () => { if (present) words.push(word); word = ''; present = false }
  const finish = () => { finishWord(); if (words.length) commands.push(words); words = [] }
  for (const char of String(command)) {
    if (escaped) { word += char; present = true; escaped = false; continue }
    if (char === '\\' && quote !== "'") { escaped = true; present = true; continue }
    if (quote) {
      if (char === quote) quote = ''
      else word += char
      continue
    }
    if (char === "'" || char === '"') { quote = char; present = true; continue }
    if (';|&()\n\r`'.includes(char)) { finish(); continue }
    if (/\s/.test(char)) { finishWord(); continue }
    word += char; present = true
  }
  finish()
  return commands.map((words) => {
    let i = 0
    while (i < words.length && (PREFIXES.has(words[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || (i > 0 && words[i - 1] === 'env' && words[i]!.startsWith('-')))) i++
    return words.slice(i)
  }).filter((words) => words.length > 0)
}

/** The app launcher actually named as a command, not mentioned in a quoted script or message. */
export function launcherIn(command: string): string | undefined {
  for (const words of shellCommands(command)) {
    const word = words[0]!
    const name = word.split('/').pop()!
    if (LAUNCHERS.has(name) && (name !== 'open' || !word.includes('/') || word === '/usr/bin/open')) return name
  }
  return undefined
}

/** What failed output from the box's LaunchServices or Apple Events refusal looks like. */
const LAUNCH_FAILURE = /LSOpenURLsWithRole|LSCopyApplicationURLsForBundleIdentifier|Unable to find application named|kLSServerCommunicationErr|-10822|-10814|_LSModifyNotification|scheduleApplicationNotification|Not authorized to send Apple events|-1743|Application isn.t running|\(-600\)/i

/** The note a failed command gets when it tried to open or script an app from the box; undefined otherwise. */
export function launchBlockedHint(command: string, output: string): string | undefined {
  return launcherIn(command) || LAUNCH_FAILURE.test(output) ? LAUNCH_BLOCKED : undefined
}

/**
 *  none      no network at all;
 *  internet  the internet, never this Mac (no loopback: Faro, Proton Bridge, local databases);
 *  local     the internet and this Mac's other services, except Faro's own ports (MCP servers that talk to a
 *            local app, such as Proton Mail Bridge).
 */
export type SandboxNetwork = 'none' | 'internet' | 'local'

export interface SandboxPolicy {
  /** The box: readable and writable. Must not contain a protected folder. */
  workDir: string
  /** Faro's data folder for this server (protected). */
  dataDir: string
  network: SandboxNetwork
  /** Extra writable folders outside the protected ones (protected folders inside them stay closed). */
  writable?: string[]
  /** Exceptions Faro grants inside protected folders: a plugin's code, the runtimes connectors need. */
  inner?: { path: string; write: boolean }[]
  /** More protected folders on top of the defaults (another agent's work folder). */
  protect?: string[]
  /** false leaves writes open (Faro's own bundled connectors); reads, network and the Keychain stay closed. */
  confineWrites?: boolean
  /** Lets the box use the Keychain service (Faro's own connectors whose official CLI keeps its session there). */
  keychain?: boolean
  /** Faro's own ports, always closed. Defaults to faroPorts(). */
  ports?: number[]
  /**
   * A local server in the box (Actual): the one port it may listen on; a bind to any other port is refused. Seatbelt
   * pins the port, not the interface (it lets the wildcard address through): binding to 127.0.0.1 is the server's
   * own setting, which the caller checks.
   */
  listen?: number
  /**
   * false: the box cannot hand work to processes outside it: no asking macOS to open an app or a document
   * (LaunchServices: `open x.app`, `open x.command`, lsregister) and no Apple Events (osascript, Shortcuts). What
   * the agents' terminal writes into its folder can then never run outside the box. Undefined leaves them as they are.
   */
  launchApps?: boolean
  /**
   * 'box' (default): the profile above. 'home' (the agents' terminal in automatic mode): reads and writes anywhere in
   * the home folder (and the temporary folders, Homebrew's), with only faroClosed() closed; `protect` adds to it.
   */
  scope?: 'box' | 'home'
  home?: string
  /** The agents' terminal: `workDir` is an agent's own folder in this root (assertOwnWork). */
  workRoot?: string
  /**
   * A program Faro did not write and the person did not make (a community connector: npx, uvx, any program), in the
   * `box` scope: it also cannot read the stores of tokens that only her own tools use (CONNECTOR_SECRETS), nor the
   * copies of her documents Faro made for a web page (runtimes/subidas, which the connector's runtimes allowance
   * would otherwise open), nor the system clipboard (`clipboard: false`). Never for the agents' terminal, which works
   * with her tools as she does.
   */
  thirdParty?: boolean
  /**
   * false: the box cannot reach the system pasteboard (`pbpaste`, NSPasteboard): what she copies (a password from her
   * manager, a one-time code) is not for a program Faro did not write. A third-party connector always gets it; a plugin
   * asks for it. Never for the agents' terminal.
   */
  clipboard?: boolean
}

/** The local ports of Faro's server (and its browser bridge, served on the same port) and of the dev server. */
export function faroPorts(): number[] {
  const extra = (process.env.FARO_SANDBOX_BLOCK_PORTS ?? '').split(',').map((p) => Number(p.trim()))
  return [...new Set([Number(process.env.FARO_PORT ?? 47820), 47820, 47821, 47822, ...extra])].filter((p) => Number.isInteger(p) && p > 0 && p < 65536).sort((a, b) => a - b)
}

/** Credential stores and private data, relative to the home folder. */
const HOME_SECRETS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.netrc',
  '.git-credentials',
  '.docker',
  '.kube',
  '.password-store',
  '.config/gh',
  '.config/gcloud',
  '.config/op',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Mail',
  'Library/Containers/com.apple.mail',
  'Library/Messages',
  'Library/Containers/com.apple.MobileSMS',
  'Library/Safari',
  'Library/Containers/com.apple.Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Google/Chrome Beta',
  'Library/Application Support/Google/Chrome Canary',
  'Library/Application Support/Chromium',
  'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Arc',
  'Library/Application Support/Vivaldi',
  'Library/Application Support/com.operasoftware.Opera',
  // Faro's own folders: the server's data and the desktop app's (the same one when packaged).
  'Library/Application Support/Faro',
  'Library/Application Support/Faro Dev',
  'Library/Application Support/faro-desktop',
  // The key that signs Faro's updates (release-tool.mjs): nothing a terminal or a connector does needs it.
  'Library/Application Support/Faro-release',
]

/**
 * More stores a third-party connector never reads, relative to the home folder: tokens that her own tools keep in plain
 * files (the package managers', the shell's startup files where keys are exported, the shells' histories), other
 * assistants' folders, other clouds' and services' CLIs, and the data of password managers and chat apps. Not in the
 * agents' terminal's profile, where an agent legitimately works with them (`npm publish` needs ~/.npmrc). Notes is
 * left out: connectors for it read its own database on purpose.
 */
const CONNECTOR_SECRETS = [
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.pip/pip.conf',
  '.config/pip',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.gem/credentials',
  '.composer/auth.json',
  '.m2/settings.xml',
  '.vault-token',
  '.terraform.d/credentials.tfrc.json',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zsh_history',
  '.zsh_sessions',
  '.bash_history',
  '.python_history',
  '.node_repl_history',
  '.psql_history',
  '.mysql_history',
  '.claude',
  '.claude.json',
  '.codex',
  '.gemini',
  '.azure',
  '.oci',
  '.config/stripe',
  '.config/rclone',
  '.config/doctl',
  '.config/vercel',
  '.config/netlify',
  '.config/heroku',
  '.config/glab-cli',
  '.config/pypoetry',
  '.config/1Password',
  'Library/Application Support/1Password',
  'Library/Group Containers/2BUA8C4S2C.com.1password',
  'Library/Application Support/Bitwarden',
  'Library/Application Support/Slack',
  'Library/Application Support/discord',
  'Library/Application Support/Signal',
  'Library/Application Support/Notion',
  'Library/Application Support/Telegram Desktop',
  'Library/Application Support/WhatsApp',
  'Library/Group Containers/group.net.whatsapp.WhatsApp.shared',
  'Library/Containers/net.whatsapp.WhatsApp',
  'Library/Application Support/Claude',
  'Library/Application Support/Code/User/globalStorage',
]

/**
 * The real path, also for something that does not exist yet (its nearest existing parent, resolved).
 *
 * The path as the disk names it (realpath(3)), not as it was written: the Mac's volumes ignore letter case, so
 * `~/.SSH/id` is `~/.ssh/id`, and Node's own realpathSync keeps the spelling it was given. `within` compares text,
 * so a protected folder written in another case would otherwise not count as protected.
 */
export function realPath(path: string): string {
  const abs = resolve(path)
  try {
    return realpathSync.native(abs)
  } catch {
    const parent = dirname(abs)
    return parent === abs ? abs : join(realPath(parent), basename(abs))
  }
}

/** `child` is `parent` or inside it. */
export function within(child: string, parent: string): boolean {
  const r = relative(parent, child)
  return r === '' || (!!r && !r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r))
}

export function protectedPaths(dataDir: string, home = homedir(), extra: string[] = [], thirdParty = false): string[] {
  const all = [dataDir, process.env.FARO_DATA_DIR, ...HOME_SECRETS.map((p) => join(home, p)), ...(thirdParty ? CONNECTOR_SECRETS.map((p) => join(home, p)) : []), ...extra].filter((p): p is string => !!p)
  return [...new Set(all.map(realPath))]
}

/** Faro's own data folders: the server's, and the desktop app's (the same one when packaged). */
function faroDataDirs(dataDir: string, home: string): string[] {
  const all = [dataDir, process.env.FARO_DATA_DIR, join(home, 'Library/Application Support/Faro'), join(home, 'Library/Application Support/Faro Dev'), join(home, 'Library/Application Support/faro-desktop')]
  return [...new Set(all.filter((p): p is string => !!p).map(realPath))]
}

/** What the agents' terminal never reaches, even in automatic mode (the `home` scope). */
export interface FaroClosed {
  /** Whole folders: the Tailscale state, the backups, the Keychain files. */
  dirs: string[]
  /** Exact files: Faro's secret stores. */
  files: string[]
  /** Path prefixes: faro.db with its -wal, -shm, -journal and the copies a recovery leaves next to it. */
  prefixes: string[]
  /** Folders read and run, never written: installed runtimes and Faro’s own supervisor. */
  readOnly: string[]
}

/**
 * Closed in automatic mode: only what would corrupt Faro (its database, its secrets, its Tailscale identity, its
 * backups, the models it runs: what a swapped dictation model «hears» is sent as her message, the key that signs its
 * updates) or pop a macOS password dialog (the Keychain). Its runtimes are only closed to writes: Faro's own
 * connectors run them with the Keychain and open writes, so a swapped binary would get both. Everything else in her
 * home, Faro's data folder included (Actual's actual-server/), is open to the terminal there.
 */
export function faroClosed(dataDir: string, home = homedir()): FaroClosed {
  const dirs = faroDataDirs(dataDir, home)
  return {
    dirs: [...dirs.flatMap((d) => [join(d, 'tailscale'), join(d, 'backups'), join(d, 'models')]), realPath(join(home, 'Library/Keychains')), realPath(join(home, 'Library/Application Support/Faro-release'))],
    files: dirs.flatMap((d) => [join(d, 'secrets.enc'), join(d, 'secrets.enc.deleted'), join(d, 'secrets.dev.json')]),
    prefixes: dirs.map((d) => join(d, 'faro.db')),
    readOnly: dirs.flatMap((d) => [join(d, 'runtimes'), join(d, 'supervisor')]),
  }
}

/** Every closed path of a FaroClosed, for «is this folder inside one?». */
export function closedList(c: FaroClosed): string[] {
  return [...c.dirs, ...c.files, ...c.prefixes]
}

function quote(path: string): string {
  if (/[\u0000-\u001f]/.test(path)) throw new Error('Ruta inválida para la caja de seguridad')
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

const subpaths = (paths: string[]) => paths.map((p) => `(subpath ${quote(p)})`).join(' ')

/** A path as the start of an SBPL regex: its regex characters escaped (no quote can appear in `#"…"`). */
function regexPrefix(path: string): string {
  if (/[\u0000-\u001f"]/.test(path)) throw new Error('Ruta inválida para la caja de seguridad')
  return `(regex #"^${path.replace(/[\\.^$|?*+()[\]{}]/g, (c) => `\\${c}`)}")`
}

/** A folder Faro re-opens inside the protected ones must not uncover one of them (the home folder would). */
function assertNarrow(path: string, guarded: string[], home: string) {
  if (path === '/' || path === realPath(home) || guarded.some((g) => within(g, path) && !within(path, g))) {
    throw new Error(`La carpeta ${path} es demasiado amplia para la caja de seguridad`)
  }
}

/**
 * An agent's work folder must resolve to its own place in the work root, or outside everything closed: the box reopens
 * it after closing them, so a link `Trabajo/a -> ~/.ssh` (or `-> Trabajo/b` while the root is closed) would reopen
 * what it points at. A link anywhere else, or a work root that is itself a link (another disk), works as before.
 * `closedWith` gives the profile's closed paths for a `protect` list; the root's own entry is left out to compare.
 */
function assertOwnWork(work: string, policy: SandboxPolicy, closedWith: (protect: string[]) => string[]) {
  if (!policy.workRoot) return
  const root = realPath(policy.workRoot)
  const protect = policy.protect ?? []
  const rootClosed = protect.some((p) => realPath(p) === root)
  const others = closedWith(protect.filter((p) => realPath(p) !== root))
  const own = join(root, basename(resolve(policy.workDir)))
  if (others.some((c) => within(work, c)) || (rootClosed && work !== own && within(work, root))) {
    throw new Error(`La carpeta de trabajo ${policy.workDir} lleva a ${work}, que está cerrado para la caja de seguridad`)
  }
}

/**
 * The folders that hold what a profile closes, from each one's parent up to and including the writable folder they
 * sit in (`~/Library`, `~/Library/Application Support`, Faro's data folder, a connector's chosen `~/.config`): writes
 * inside them stay as they were, but the folder itself is not renamed, deleted nor chmodded (ACL and owner included),
 * or what is closed would leave the path its rule names (Seatbelt checks a rename, a swap too, as file-write-unlink of
 * the source). Its flags, extended attributes and dates stay open
 * (`chflags nohidden ~/Library`), except flags on Faro's own data folders (`own`): a uchg there locks Faro out as
 * chmod 000 would. Only those that exist (a missing one holds nothing to move, and creating it, `~/.config` for a new
 * CLI, stays open), and never her home folder itself nor what is above it.
 */
function keepHolders(closed: string[], writable: string[], home: string, own: string[] = []): string[] {
  const holders = new Set<string>()
  for (const path of closed) {
    for (let d = dirname(path); !within(home, d); d = dirname(d)) if (writable.some((w) => within(d, w))) holders.add(d)
  }
  const kept = [...holders].filter((d) => existsSync(d))
  const locked = kept.filter((d) => own.includes(d))
  const literals = (ds: string[]) => ds.map((d) => `(literal ${quote(d)})`).join(' ')
  return [
    ...(kept.length ? [`(deny file-write-unlink file-write-mode file-write-acl file-write-owner ${literals(kept)})`] : []),
    ...(locked.length ? [`(deny file-write-flags ${literals(locked)})`] : []),
  ]
}

/** The Seatbelt profile (SBPL) for a policy. */
export function sandboxProfile(policy: SandboxPolicy): string {
  const home = policy.home ?? homedir()
  const work = realPath(policy.workDir)
  const temp = [...new Set(['/tmp', '/var/folders', process.env.TMPDIR].filter((p): p is string => !!p).map(realPath))]
  const devices = `${['/dev/null', '/dev/zero', '/dev/tty', '/dev/stdout', '/dev/stderr', '/dev/dtracehelper'].map((d) => `(literal "${d}")`).join(' ')} (regex #"^/dev/fd/")`
  if (policy.scope === 'home') return homeProfile(policy, home, work, temp, devices)
  const guarded = protectedPaths(policy.dataDir, home, policy.protect ?? [], policy.thirdParty)
  const inner = (policy.inner ?? []).map((x) => ({ path: realPath(x.path), write: x.write }))
  for (const p of [work, ...inner.map((x) => x.path)]) assertNarrow(p, guarded, home)
  assertOwnWork(work, policy, (protect) => protectedPaths(policy.dataDir, home, protect, policy.thirdParty))
  const writable = (policy.writable ?? []).map(realPath).filter((p) => p !== '/')

  const lines = ['(version 1)', '(allow default)']
  if (policy.confineWrites !== false) {
    lines.push('(deny file-write*)', `(allow file-write* ${subpaths([...temp, ...writable])} ${devices})`)
  }
  lines.push(`(deny file-read* file-write* ${subpaths(guarded)})`)
  // With writes open, what is closed sits in her home or the temporary folders.
  lines.push(...keepHolders(guarded, policy.confineWrites === false ? [realPath(home), ...temp] : [...temp, ...writable], realPath(home)))
  const innerRead = inner.filter((x) => !x.write).map((x) => x.path)
  if (innerRead.length) lines.push(`(allow file-read* ${subpaths(innerRead)})`)
  const opened = [work, ...inner.filter((x) => x.write).map((x) => x.path)]
  lines.push(`(allow file-read* file-write* ${subpaths(opened)})`)
  // The folders it writes in stay where they are: the box never removes nor renames one (Seatbelt counts a rename as
  // file-write-unlink of its source) to leave a link in its place, which the next profile would resolve and open
  // (its work folder made a link to ~/Library/LaunchAgents or to Faro's data). What is inside them works as before;
  // a link she made herself (another disk) is hers, and stays a link.
  const fixed = [...new Set([...opened, ...writable])]
  lines.push(`(deny file-write-unlink ${fixed.map((d) => `(literal ${quote(d)})`).join(' ')})`)
  // The copies of her documents for a web page sit in the runtimes the connector may read: closed again, after the
  // allowance (Chromium opens them from outside the box, so nothing in it needs them).
  if (policy.thirdParty) {
    const copies = [...new Set([uploadRoot(policy.dataDir), ...inner.map((x) => join(x.path, 'subidas'))].map(realPath))]
    lines.push(`(deny file-read* file-write* ${subpaths(copies)})`)
  }
  // Reaching a reopened folder means resolving the protected folders above it (Node's realpath lstat()s each
  // one): their metadata only, never their contents nor their listing.
  const above = new Set<string>()
  for (const p of [work, ...inner.map((x) => x.path)]) {
    for (const g of guarded) {
      if (p === g || !within(p, g)) continue
      for (let d = dirname(p); within(d, g); d = dirname(d)) {
        above.add(d)
        if (d === g) break
      }
    }
  }
  if (above.size) lines.push(`(allow file-read-metadata ${[...above].map((d) => `(literal ${quote(d)})`).join(' ')})`)
  return finish(lines, policy)
}

/**
 * The `home` scope (automatic mode): writes anywhere in the home folder, the temporary folders and Homebrew's; reads
 * anywhere; only faroClosed() (and `protect`) closed, both ways. The tail (Keychain service, apps, signals, network)
 * is the same as the box's.
 */
function homeProfile(policy: SandboxPolicy, home: string, work: string, temp: string[], devices: string): string {
  const closed = faroClosed(policy.dataDir, home)
  const dirs = [...closed.dirs, ...(policy.protect ?? []).map(realPath)]
  assertNarrow(work, dirs, home)
  assertOwnWork(work, policy, (protect) => [...closedList(closed), ...protect.map(realPath)])
  const writable = [realPath(home), '/opt/homebrew', '/usr/local', ...(policy.writable ?? []).map(realPath)].filter((p) => p !== '/')
  const lines = ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* ${subpaths([...temp, ...writable])} ${devices})`]
  lines.push(`(deny file-read* file-write* ${[subpaths(dirs), ...closed.files.map((f) => `(literal ${quote(f)})`), ...closed.prefixes.map(regexPrefix)].join(' ')})`)
  lines.push(`(deny file-write* ${subpaths(closed.readOnly)})`)
  lines.push(...keepHolders([...dirs, ...closed.files, ...closed.prefixes, ...closed.readOnly], [...temp, ...writable], realPath(home), faroDataDirs(policy.dataDir, home)))
  return finish(lines, policy)
}

/**
 * Public macOS root CA certificate stores allowed read-only in every sandbox profile so TLS verification
 * (`curl`, `node`, `python`, `git`, etc.) works without opening user login keychains or `/Library/Keychains`.
 */
export const SYSTEM_TLS_CA_PATHS = [
  '/System/Library/Keychains',
  '/System/Library/Security',
  '/private/etc/ssl',
  '/etc/ssl',
] as const

/** What every profile ends with: system TLS CAs read-only, the Keychain service, opening apps, signals, the network, the one port it serves. */
function finish(lines: string[], policy: SandboxPolicy): string {
  const ports = policy.ports ?? faroPorts()
  lines.push(`(allow file-read* ${subpaths([...SYSTEM_TLS_CA_PATHS])})`)
  if (!policy.keychain) {
    lines.push('(deny file-read* file-write* (subpath "/Library/Keychains"))')
    lines.push('(deny mach-lookup (global-name "com.apple.SecurityServer"))')
  }
  if (policy.thirdParty || policy.clipboard === false) lines.push('(deny mach-lookup (global-name "com.apple.pasteboard.1"))')
  if (policy.launchApps === false) {
    lines.push(
      '(deny lsopen)',
      '(deny appleevent-send)',
      '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.quarantine-resolver") (global-name-regex #"^com\\.apple\\.lsd\\."))',
    )
  }
  lines.push('(deny signal)', '(allow signal (target same-sandbox))')
  if (policy.network === 'none') lines.push('(deny network*)')
  else if (policy.network === 'internet') lines.push('(deny network-outbound (remote ip "localhost:*"))')
  else for (const port of ports) lines.push(`(deny network-outbound (remote ip "localhost:${port}"))`)
  if (policy.listen !== undefined) {
    const port = policy.listen
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || ports.includes(port)) throw new Error('Puerto inválido para la caja de seguridad')
    lines.push('(deny network-bind)', `(allow network-bind (local ip "localhost:${port}"))`)
  }
  return `${lines.join('\n')}\n`
}

let warned = false

/** Development escape hatch; never honoured in the packaged app (the desktop strips it). */
export function sandboxOverride(): boolean {
  return process.env.FARO_DEV_NO_SANDBOX === '1'
}

export function sandboxAvailable(executable = SANDBOX_EXEC): boolean {
  return process.platform === 'darwin' && existsSync(executable)
}

export class SandboxUnavailable extends Error {
  constructor() {
    super(SANDBOX_MISSING)
  }
}

/**
 * The command to spawn for `argv` inside the box: sandbox-exec with the profile in front, no shell in between.
 * Throws SandboxUnavailable (fail closed) when sandbox-exec is missing and the dev override is not set.
 */
export function sandboxed(argv: string[], policy: SandboxPolicy, executable = SANDBOX_EXEC): { command: string; args: string[]; profile: string | null } {
  if (!argv.length) throw new Error('Falta el comando')
  // Right before the launch: a program inside Faro.app (the bundled Node) is not run from a copy put in its place.
  guardLaunch(argv[0]!)
  if (!sandboxAvailable(executable)) {
    if (!sandboxOverride()) throw new SandboxUnavailable()
    if (!warned) log.warn('FARO_DEV_NO_SANDBOX=1: comandos, plugins y conectores locales corren SIN la caja de seguridad')
    warned = true
    return { command: argv[0]!, args: argv.slice(1), profile: null }
  }
  const profile = sandboxProfile(policy)
  return { command: executable, args: ['-p', profile, ...argv], profile }
}

/**
 * The box for a program that only reads one document and prints its text (services/attachment-text.ts). Unlike the
 * profiles above it starts from nothing: what is allowed is what Apple's base profile gives any process so that it
 * can start at all (system.sb: reading the system's own libraries, frameworks and fonts, and a fixed list of system
 * services — logging, preferences' daemon, notifications, directory lookups), running that one program, and reading
 * the folder that holds the copy of the document. Nothing else of the Mac is read (not her home, not Faro's data),
 * nothing is written anywhere, no other program is started, no process is forked, and there is no network.
 * Above the program and the folder only their parent folders' metadata is visible, which loading a program needs.
 */
export function readerProfile(program: string, folder: string): string {
  const exe = realPath(program)
  const box = realPath(folder)
  return [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    `(allow process-exec (literal ${quote(exe)}))`,
    `(allow file-read* (literal ${quote(exe)}) (subpath ${quote(box)}))`,
    `(allow file-read-metadata (path-ancestors ${quote(exe)}) (path-ancestors ${quote(box)}))`,
    '',
  ].join('\n')
}

/** The command to spawn for a document reader inside its box; fails closed like sandboxed(). */
export function readerSandboxed(argv: string[], folder: string, executable = SANDBOX_EXEC): { command: string; args: string[] } {
  if (!argv.length) throw new Error('Falta el comando')
  // The PDF reader is inside Faro.app: it is not run from a copy put in its place.
  guardLaunch(argv[0]!)
  if (!sandboxAvailable(executable)) {
    if (!sandboxOverride()) throw new SandboxUnavailable()
    return { command: argv[0]!, args: argv.slice(1) }
  }
  const program = realPath(argv[0]!)
  return { command: executable, args: ['-p', readerProfile(program, folder), program, ...argv.slice(1)] }
}

/** Where the agents' terminal works: ~/Faro/Trabajo/<agent>, one folder per agent (FARO_WORK_DIR moves the root). */
export function workRoot(): string {
  return resolve(process.env.FARO_WORK_DIR || join(homedir(), 'Faro', 'Trabajo'))
}

export function agentWorkDir(agentId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) throw new Error('Agente inválido')
  return join(workRoot(), agentId)
}
