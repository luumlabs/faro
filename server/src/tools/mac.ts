import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getPriority, homedir } from 'node:os'
import type { App } from '../app.ts'
import { defineTool, obj, str, bool, ToolError, type Tool, type ToolResult } from './types.ts'
import { childEnv, truncate } from '../util.ts'
import { AppleTimeout, imessageSend, writeUnknown } from './apple.ts'
import { calendarTools, appleCalendarTools } from './calendar.ts'
import { LAUNCH_BLOCKED, agentWorkDir, closedList, faroClosed, launchBlockedHint, launcherIn, shellCommands, protectedPaths, realPath, sandboxed, within, workRoot } from './seatbelt.ts'
import { computerTools } from './computer.ts'
import { findFilesTools } from './find-files.ts'
import { autonomyOf, type Autonomy } from '../gate/policy.ts'
import { language, say } from '../i18n/index.ts'
import { fromIncognito } from './incognito.ts'

/** What the agents' terminal can never reach: the Keychain (the `security` command, the keychain files) and Faro's data. */
export const CLOSED_TO_SHELL =
  /(^|[;&|(`]\s*|\bsudo\s+)(\/usr\/bin\/)?security\s+[a-z]|Library\/Keychains|Application(\\?\s|%20)+Support["']?\/+["']?Faro\b|faro\.db|secrets\.enc/im
/**
 * In automatic mode only what stays closed there (seatbelt.ts faroClosed): the Keychain, Faro's database and secret
 * stores, its Tailscale state, its backups and its models. The rest of Faro's data folder (actual-server/, media, logs) is open.
 */
export const CLOSED_TO_SHELL_AUTO =
  /(^|[;&|(`]\s*|\bsudo\s+)(\/usr\/bin\/)?security\s+[a-z]|Library\/Keychains|faro\.db|secrets\.(enc|dev\.json)|Application(\\?\s|%20)+Support["']?\/+["']?(Faro|faro-desktop)["']?\/+["']?(tailscale|backups|models)\b/im
const CLOSED_NOTE =
  'La terminal de Faro no puede entrar en el Llavero ni en la carpeta de datos de Faro (están cerrados a propósito): el comando fallaría aunque tu persona lo aprobara, así que no se lo pido. Lo de Faro se hace con sus herramientas (memoria, tareas, actual_status y actual_setup para Actual, los ajustes). '
const CLOSED_NOTE_AUTO =
  'En modo automático la terminal llega a toda la carpeta personal de tu persona, también a la de datos de Faro (actual-server/ de Actual incluida), salvo lo que rompería Faro o le pediría su contraseña de la Mac: faro.db, secrets.enc, tailscale/, backups/, models/ y el Llavero. Este comando toca algo de eso: fallaría igual, así que no lo ejecuté ni se lo pido. Lo de Faro se hace con sus herramientas (memoria, tareas, actual_status y actual_setup para Actual, los ajustes). '

const REDIRECT_OP_RE = /^(?:\d?&)?>>?\|?$/
const REDIRECT_PREFIX_RE = /^(?:\d?&)?>>?\|?(.+)$/

/** Whether a command reaches for what the terminal can never touch in this mode (refused before asking anyone). */
export function closedToShell(command: string, mode: Autonomy, dataDir?: string): boolean {
  // Only known file operands (and write redirections) can justify a preflight. A grep pattern, git message or echo is
  // text; arbitrary scripts and expansions are left to the same kernel-enforced sandbox as before.
  const files = new Set(['cat', 'cp', 'mv', 'rm', 'ls', 'stat', 'head', 'tail', 'touch', 'mkdir', 'rmdir', 'chmod', 'chown', 'install', 'tee', 'truncate', 'sqlite3', 'cd'])
  const readOnlyFiles = new Set(['cat', 'ls', 'stat', 'head', 'tail'])
  const isClosedOperand = (path: string, isWrite: boolean): boolean => {
    if (!path.includes('/')) return false
    // Public macOS root CA certificates are read-only inside the sandbox (never user or System.keychain, never writes).
    if (!isWrite && /^\/System\/Library\/Keychains(?:\/|$)/i.test(path) && !path.includes('..')) return false
    const knownStore = /(?:^|\/)Library\/Keychains(?:\/|$)|Application Support\/(?:Faro|faro-desktop)(?:\/|$)/.test(path)
      || (!!dataDir && within(path, dataDir))
    if (!knownStore) return false
    if (mode !== 'auto') return CLOSED_TO_SHELL.test(path)
    if (CLOSED_TO_SHELL_AUTO.test(path)) return true
    return !!dataDir && ['tailscale', 'backups', 'models'].some((dir) => within(path, join(dataDir, dir)))
  }
  return shellCommands(command).some(([word, ...args]) => {
    const name = word!.split('/').pop()!
    // Keep the previous command spelling/subcommand boundary: help and bare invocation were never refused.
    if (name === 'security') return /(^|[;&|(`]\s*|\bsudo\s+)(\/usr\/bin\/)?security\s+[a-z]/im.test(command)
    const isFileCmd = files.has(name)
    const isReadOnlyCmd = readOnlyFiles.has(name)
    let nextIsRedirect = false
    for (const arg of args) {
      if (nextIsRedirect) {
        nextIsRedirect = false
        if (isClosedOperand(arg, true)) return true
        continue
      }
      if (REDIRECT_OP_RE.test(arg)) {
        nextIsRedirect = true
        continue
      }
      const prefixed = REDIRECT_PREFIX_RE.exec(arg)
      if (prefixed) {
        if (isClosedOperand(prefixed[1]!, true)) return true
        continue
      }
      if (isFileCmd && !arg.startsWith('-') && isClosedOperand(arg, !isReadOnlyCmd)) return true
    }
    return false
  })
}

/** Where passwords are, for an agent tempted to read one from the terminal. */
export const PASSWORDS_NOTE =
  'Las contraseñas no se leen desde la terminal. Las de Faro (las de Actual, los proveedores, el cofre) están cifradas dentro de Faro, no en el Llavero, y ningún comando las lee: para Actual usa actual_status y actual_setup. Si tu persona quiere ver una contraseña suya, no la leas tú: la ve ella en su gestor. Si ese gestor es una web (Proton Pass, por ejemplo), ábrele la ficha y pásale el control con browser_handoff. Nunca escribas una contraseña en el chat.'

/*
 * Computer use on the Mac lives in computer.ts (the resident macctl engine, Codex-style). This file keeps the
 * native apps reached through AppleScript (Calendar, Reminders) and the agents' sandboxed terminal.
 */
export { DENY, macctlPath, sensitiveApp } from './computer.ts'

/** An ISO date as the person reads it: «lunes, 3 de noviembre, 10:00». Kept as written when it is not a date. */
function whenText(iso: string): string {
  // A date without a time is a day of hers, not an instant: read as that civil day, and said without an hour.
  const civil = civilDay(iso)
  const d = civil ?? new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const day = d.toLocaleDateString(language().locale, { weekday: 'long', day: 'numeric', month: 'long' })
  return civil ? day : `${day}, ${d.toLocaleTimeString(language().locale, { hour: '2-digit', minute: '2-digit' })}`
}

/** «2026-11-20» as that day at local midnight (not UTC midnight, which is another day in the Americas); else undefined. */
function civilDay(value: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!m) return undefined
  const d = new Date(+m[1]!, +m[2]! - 1, +m[3]!)
  return d.getFullYear() === +m[1]! && d.getMonth() === +m[2]! - 1 && d.getDate() === +m[3]! ? d : new Date(NaN)
}

// ── Native apps through AppleScript ──

/** Runs constant AppleScript source (`on run argv`); what the person or the model wrote goes after `--`, as argv. */
function osascript(script: string, argv: string[] = [], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile('/usr/bin/osascript', ['-e', script, '--', ...argv], { timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) {
        const msg = stderr.trim()
        // Killed at our limit: Reminders already had the event, so this is not a plain failure (AppleTimeout).
        if ((error as { killed?: boolean }).killed || /\(-1712\)/.test(msg)) return reject(new AppleTimeout(msg || error.message))
        if (/-1743|not authorized|no autorizado/i.test(msg)) return reject(new ToolError('macOS pidió permiso de Automatización: tu persona debe aceptarlo en la Mac (Ajustes → Privacidad → Automatización).'))
        return reject(new ToolError(msg || error.message))
      }
      resolvePromise(stdout.trim())
    })
  })
}

/** Swappable in tests, so no test ever talks to the real Reminders. */
export const reminders = { run: osascript }

/**
 * Constant source, never built from input (as tools/apple.ts): the title, the notes and the list's name arrive as
 * argv, so nothing a page, a mail or the model wrote can become AppleScript. argv: title, notes, list, then the due
 * date as year, month, day, hours, minutes (all empty for none), and «allday» last when it is a day with no hour. The day is set to 1 before the month: on the 31st,
 * «month 2» would otherwise roll over into March.
 */
export const REMINDER_SCRIPT = `on run argv
  set theTitle to item 1 of argv
  set theNotes to item 2 of argv
  set theList to item 3 of argv
  set hasDue to (item 4 of argv) is not ""
  set isAllDay to (count of argv) > 8 and (item 9 of argv) is "allday"
  if hasDue then
    set d to current date
    set day of d to 1
    set year of d to (item 4 of argv) as integer
    set month of d to (item 5 of argv) as integer
    set day of d to (item 6 of argv) as integer
    set hours of d to (item 7 of argv) as integer
    set minutes of d to (item 8 of argv) as integer
    set seconds of d to 0
  end if
  tell application "Reminders"
    set props to {name:theTitle}
    if theNotes is not "" then set props to props & {body:theNotes}
    if hasDue and isAllDay then
      set props to props & {allday due date:d}
    else if hasDue then
      set props to props & {due date:d}
    end if
    if theList is "" then
      tell default list to make new reminder with properties props
    else
      tell list theList to make new reminder with properties props
    end if
  end tell
end run`

/** The script's argv for a reminder: her words as they are, the date as numbers. */
export function reminderArgv(a: { title: string; due?: string; list?: string; notes?: string }): string[] {
  let due = ['', '', '', '', '']
  if (a.due) {
    const civil = civilDay(a.due)
    const d = civil ?? new Date(a.due)
    if (Number.isNaN(d.getTime())) throw new ToolError(`Fecha inválida: ${a.due}`)
    due = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].map(String)
    if (civil) due.push('allday')
  }
  return [String(a.title ?? ''), String(a.notes ?? ''), String(a.list ?? ''), ...due]
}

const reminderCreate = defineTool<{ title: string; due?: string; list?: string; notes?: string }>({
  name: 'reminder_create',
  group: 'apps',
  description: 'Crea un recordatorio en la app Recordatorios (llega al iPhone por iCloud).',
  parameters: obj({ title: str('Texto'), due: str('Fecha/hora ISO 8601'), list: str('Lista'), notes: str('Notas') }, ['title']),
  describe: (a) => ({ tool: 'reminder_create', category: 'apps', tier: 1, title: say('macTools.crearElRecordatorioTitle', { title: a.title }), details: a.due ? { Cuándo: whenText(a.due) } : ({} as Record<string, string>), app: 'Reminders' }),
  async run(a, ctx) {
    const made = await reminders.run(REMINDER_SCRIPT, reminderArgv(a)).then(() => null, writeUnknown('apple.recordatorioSinConfirmar'))
    if (made) return made
    ctx.app.db.setSetting('reminders.consent', true)
    return { content: `Recordatorio «${a.title}» creado.` }
  },
})

// imessage_send lives in apple.ts: it resolves contact names («mamá») and passes text as argv, not script source.

/** The folder a command starts in: the agent's work folder, or one the model named (`~` is the home folder). */
function shellCwd(work: string, cwd: string | undefined): string {
  if (!cwd?.trim()) return work
  return resolve(work, cwd.trim().replace(/^~(?=$|\/)/, homedir()))
}

const shellRun = defineTool<{ command: string; cwd?: string; network?: boolean; session?: string; replace?: boolean }>({
  name: 'shell_run',
  group: 'shell',
  description:
    'Ejecuta zsh en la caja de Faro desde ~/Faro/Trabajo/<tu id>. En «Pregúntame antes»: escribe solo ahí y en temporal; sin apps. ' +
    'En modo automático: lee y escribe en toda la carpeta personal salvo faro.db, secrets.enc, tailscale/, backups/, models/ y el Llavero. ' +
    'Sin red salvo network: true. Se corta a los 2 min; lo que deje con & sigue vivo.',
  parameters: obj(
    {
      command: str('Comando'),
      cwd: str('Carpeta inicial'),
      network: bool('Permitir red'),
      session: str('Nombre para reconocerlo'),
      replace: bool('Parar antes el anterior'),
    },
    ['command'],
  ),
  describe: (a, ctx) => {
    const mode = autonomyOf(ctx.app)
    // Opening or scripting an app is closed in the «Pregúntame antes» box (launchApps: false below): said before
    // asking anyone, with the tool that does it (mac_open_app), instead of a misleading «Unable to find application».
    // In automatic mode the terminal opens and scripts apps (her choice: the whole Mac).
    if (mode !== 'auto' && launcherIn(a.command)) throw new ToolError(`No lo ejecuté. ${LAUNCH_BLOCKED}`)
    // Reading a password out of the Keychain: refused before asking her (it would only waste her approvals).
    if (shellCommands(a.command).some(([cmd, sub]) => cmd?.split('/').pop() === 'security' && /^(find-(generic|internet)-password|dump-keychain|export)$/i.test(sub ?? ''))) throw new ToolError(`No lo ejecuté. ${PASSWORDS_NOTE}`)
    // What is closed to this box (the Seatbelt profile) can only fail, even if she approved it, so a command that
    // reaches for it is refused before asking her, with where those things really are. (The path as a shell writes
    // it too: «Application\ Support», «"Application Support"», «Application%20Support».)
    if (closedToShell(a.command, mode, ctx.app?.options?.dataDir)) throw new ToolError(`No lo ejecuté. ${mode === 'auto' ? CLOSED_NOTE_AUTO : CLOSED_NOTE}`)
    // What she reads on the card is in her language (the keys stay: the card names them); the model never reads it.
    const net = !a.network ? say('macTools.redSin') : mode === 'auto' ? say('macTools.redLocal') : say('macTools.redInternet')
    const session = a.session?.trim()
    const details: Record<string, string> = { Comando: a.command, Carpeta: a.cwd ?? `~/Faro/Trabajo/${ctx.agent.id}`, Red: net }
    if (session) details.Sesión = session
    // Her yes to a command is also a yes to ending the job it replaces: the card says which, and where it runs.
    const ends = a.replace ? earlierRuns(ctx.app, ctxScope(ctx), session, a.command.trim(), shellCwd(agentWorkDir(ctx.agent.id), a.cwd)) : []
    if (ends.length) details.Sustituye = ends.map(named).join('\n')
    return { tool: 'shell_run', category: 'shell', tier: 2, title: say('macTools.ejecutarUnComandoEnLa'), details }
  },
  async run(a, ctx) {
    // «Pregúntame antes», the box: writes only in this agent's folder (other agents' folders are closed), secrets and
    // Faro's data never, the network only when asked for and never towards this Mac, no apps.
    // Automatic mode (her choice: the whole Mac): reads and writes anywhere in her home, Faro's data folder included,
    // except what would corrupt Faro or ask for her Mac password (faroClosed); opens and scripts apps; with network,
    // this Mac's services too (never Faro's own server).
    const auto = autonomyOf(ctx.app) === 'auto'
    const dataDir = ctx.app.options.dataDir
    const work = agentWorkDir(ctx.agent.id)
    mkdirSync(work, { recursive: true, mode: 0o700 })
    const cwd = shellCwd(work, a.cwd)
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new ToolError(`La carpeta ${a.cwd} no existe`)
    const closed = auto ? closedList(faroClosed(dataDir)) : protectedPaths(dataDir, homedir(), [workRoot()])
    if (closed.some((p) => within(realPath(cwd), p)) && !within(realPath(cwd), realPath(work))) throw new ToolError('Esa carpeta guarda claves o datos privados: la terminal de Faro no entra ahí.')

    let spec: { command: string; args: string[] }
    try {
      spec = sandboxed(
        ['/bin/zsh', '-lc', a.command],
        auto
          ? { workDir: work, workRoot: workRoot(), dataDir, network: a.network ? 'local' : 'none', scope: 'home' }
          : // launchApps false: nothing written here can be opened or scripted outside the box (open, osascript, lsregister).
            { workDir: work, workRoot: workRoot(), dataDir, network: a.network ? 'internet' : 'none', protect: [workRoot()], launchApps: false },
      )
    } catch (e: any) {
      throw new ToolError(e?.message ?? String(e))
    }

    const session = a.session?.trim() || undefined
    const scope = ctxScope(ctx)
    const incognito = scope.incognito ? { incognito: true } : {}
    const registry = registryFor(ctx.app)
    // An earlier run of the same session or command that is still alive is said in the result, not refused: whether a
    // second one makes sense is the model's call. With `replace`, it is stopped first.
    const notes: string[] = []
    let earlier = earlierRuns(ctx.app, scope, session, a.command.trim(), cwd)
    if (earlier.length) {
      await reapShellProcesses(ctx.app, scope)
      earlier = earlierRuns(ctx.app, scope, session, a.command.trim(), cwd)
    }
    if (a.replace) {
      for (const e of earlier) {
        const outcome = await stopTrackedEntry(e)
        if (outcome === 'stopped') notes.push(`Detuve el proceso anterior ${e.id}.`)
        else if (outcome === 'incomplete') notes.push(`No pude confirmar la parada del proceso anterior ${e.id}: sigue activo.`)
      }
    } else if (earlier.length) {
      notes.push(`Sigue activo un proceso anterior con ${session ? `la sesión «${session}»` : 'ese mismo comando'}: ${earlier.map((e) => `${e.id} pids=${e.pids.join(',') || '-'}`).join('; ')}.`)
    }
    if (ctx.signal?.aborted) return { content: 'cortado\n(sin salida)', tainted: true, ...incognito }

    const entry: TrackedShellProcess = {
      id: nextShellProcessId(),
      agentId: ctx.agent.id,
      conversationId: ctx.conversationId ?? '',
      incognito: Boolean(scope.incognito),
      tainted: Boolean(ctx.tainted),
      ...(session ? { session } : {}),
      command: a.command,
      normalizedCommand: a.command.trim(),
      cwd,
      pgid: 0,
      pids: [],
      status: 'running',
      startedAt: Date.now(),
      leaderExited: false,
      observedPids: new Map(),
    }
    registry.set(entry.id, entry)

    return new Promise<ToolResult>((resolvePromise) => {
      runInGroup(
        spec,
        {
          cwd,
          timeoutMs: 120_000,
          maxBuffer: 4 * 1024 * 1024,
          signal: ctx.signal,
          onSpawn: (pid) => {
            entry.pgid = pid
            entry.pids = [pid]
          },
        },
        (error, stdout, stderr) => {
          void (async () => {
            const stoppedByAbort = Boolean(ctx.signal?.aborted && !cutsOnly(ctx.signal.reason))
            if (stoppedByAbort || entry.stoppedExternally || entry.status === 'stopped') {
              entry.status = 'stopped'
              entry.endedAt ??= Date.now()
              entry.pids = []
              entry.leaderExited = true
              entry.signal ??= error?.signal ?? 'SIGKILL'
            } else if (entry.pgid > 0) {
              entry.leaderExited = true
              const left = await survivorsOf(entry)
              if (left === undefined || left.length > 0) {
                // Something of the command is still running (even if `ps` could not say what): it stays tracked.
                entry.status = 'background'
                entry.pids = left?.map((m) => m.pid) ?? []
                if (left) recordObservedPids(entry, left)
                entry.exitCode = typeof error?.code === 'number' ? error.code : 0
                watchGroups(registry)
              } else {
                entry.status = 'exited'
                entry.endedAt = Date.now()
                entry.pids = []
                entry.exitCode = typeof error?.code === 'number' ? error.code : 0
                if (!entry.session) registry.delete(entry.id)
              }
            } else {
              registry.delete(entry.id)
            }
            pruneFinishedRegistry(registry)
            const out = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`.trim()
            // Stopped by shell_stop it did not run out of time: the two-minute note would be untrue.
            const hint = entry.stoppedExternally ? undefined : (error && !auto ? launchBlockedHint(a.command, out) : undefined) ?? cutNote(a.command, error)
            const bgNote =
              entry.status === 'background'
                ? `[proceso en segundo plano: id=${entry.id}${entry.session ? ` sesión=${entry.session}` : ''} pgid=${entry.pgid} pids=${entry.pids.join(',') || '?'}]`
                : undefined
            const extras = [hint, bgNote, ...notes].filter(Boolean).join('\n\n')
            resolvePromise({
              content: `${truncate(`${error ? `${cut(error) ? 'cortado' : `exit ${error.code ?? '?'}`}\n` : ''}${out || '(sin salida)'}`, 12_000)}${extras ? `\n\n${extras}` : ''}`,
              tainted: true,
              ...incognito,
            })
          })()
        },
      )
    }).catch((e) => {
      // It could not even start (a NUL byte in the command): nothing runs, so nothing is left registered to hold up the next run.
      registry.delete(entry.id)
      throw e
    })
  },
})

const shellProcessesTool = defineTool<{ include_exited?: boolean; prune?: boolean }>({
  name: 'shell_processes',
  group: 'shell',
  description: 'Lista y cosecha tus procesos propios de shell_run.',
  parameters: obj({
    include_exited: bool('Incluir terminados'),
    prune: bool('Limpiar terminados'),
  }),
  describe: () => ({
    tool: 'shell_processes',
    category: 'shell',
    tier: 0,
    title: say('macTools.listarProcesosTerminal'),
    details: {},
  }),
  async run(a, ctx) {
    const scope = ctxScope(ctx)
    const reaped = await reapShellProcesses(ctx.app, { ...scope, prune: Boolean(a.prune) })
    const entries = await listShellProcesses(ctx.app, { ...scope, includeExited: Boolean(a.include_exited), skipReap: true })
    const activeCount = entries.filter((e) => e.status === 'running' || e.status === 'background').length
    // What this conversation's own tainted run started taints it; another chat's jobs are listed, not inherited.
    const ofOtherChat = (e: ShellProcessEntry) => (e.conversationId ?? '') !== (ctx.conversationId ?? '')
    const anyTainted = entries.some((e) => e.tainted && !ofOtherChat(e))
    const meta = [
      `${activeCount} activos`,
      reaped.reaped.length ? `${reaped.reaped.length} cosechados` : '',
      reaped.pruned ? `${reaped.pruned} limpiados` : '',
    ]
      .filter(Boolean)
      .join(', ')
    const base = { effect: 'none' as const, tainted: anyTainted, ...(scope.incognito ? { incognito: true } : {}) }
    if (!entries.length) return { content: `${meta}.`, ...base }
    // What another chat wrote after reading outside content is not repeated to a chat that has not: its job is listed
    // by what Faro knows of it (id, where, how old), which is enough to stop it, and by its name, clipped.
    const lines = entries.map((e) => {
      const outside = Boolean(e.tainted) && ofOtherChat(e) && !ctx.tainted
      const head = `- ${e.id} [${e.status}]${e.session ? ` sesión=${outside ? nameOf(e.session) : e.session}` : ''} pgid=${e.pgid} pids=${e.pids.join(',') || '-'}`
      return outside ? `${head} carpeta=${folderText(e.cwd)} hace ${ageText(Date.now() - e.startedAt)} — su comando no se muestra: lo escribió otra conversación tras leer contenido externo` : `${head} — ${truncate(e.command, 120)}`
    })
    return { content: `${meta}:\n${lines.join('\n')}`, ...base }
  },
})

const shellStopTool = defineTool<{ id?: string; session?: string; all?: boolean }>({
  name: 'shell_stop',
  group: 'shell',
  description: 'Detiene tus procesos propios de shell_run.',
  parameters: obj({
    id: str('ID de proceso'),
    session: str('Sesión'),
    all: bool('Todos los activos'),
  }),
  describe: (a, ctx) => {
    const id = a.id?.trim()
    const session = a.session?.trim()
    if (!id && !session && !a.all) throw new ToolError('Indica id, session o all: true para detener un proceso de la terminal.')
    const details: Record<string, string> = {}
    if (id) details.Proceso = id
    if (session) details.Sesión = session
    if (a.all) details.Alcance = say('macTools.alcanceTodos')
    // What it ends, by its command: an id says nothing to her, and this card is the one she gets after untrusted content.
    const ends = ctx?.app ? stopTargets(ctx.app, ctxScope(ctx), { id, session, all: a.all }) : []
    if (ends.length) {
      details.Comando = ends.map((e) => truncate(e.command, 120)).join('\n')
      if (ends.length === 1) details.Carpeta = ends[0]!.cwd
    }
    return {
      tool: 'shell_stop',
      category: 'shell',
      // Stopping processes after reading untrusted content asks the person (as memory_update and task_cancel do).
      tier: ctx?.tainted ? 2 : 1,
      title: say('macTools.detenerProcesosTerminal'),
      details,
    }
  },
  async run(a, ctx) {
    const scope = ctxScope(ctx)
    const inc = scope.incognito ? { incognito: true } : {}
    const id = a.id?.trim()
    const session = a.session?.trim()
    if (a.all) {
      const res = await stopShellProcesses(ctx.app, scope)
      if (res.incomplete) {
        return { content: 'No pude confirmar la detención completa de todos los procesos activos; revisa con shell_processes.', outcome: 'unverified', effect: 'unknown', ...inc }
      }
      if (!res.stopped.length && !res.gone.length) return { content: 'No hay procesos activos tuyos para detener.', effect: 'none', ...inc }
      return { content: said(res), ...(res.stopped.length ? {} : { effect: 'none' as const }), ...inc }
    }
    const target = id || session
    if (!target) throw new ToolError('Indica id, session o all: true.')
    const res = await stopShellProcess(ctx.app, target, { ...scope, by: id ? 'id' : 'session' })
    if (res.blocked) return { content: res.blocked, outcome: 'blocked', effect: 'none', ...inc }
    if (res.notFound) return { content: `No encontré ningún proceso propio activo con «${target}».`, outcome: 'blocked', effect: 'none', ...inc }
    if (res.incomplete) return { content: `No pude confirmar la detención segura del proceso «${target}»; sigue activo.`, outcome: 'unverified', effect: 'unknown', ...inc }
    return { content: said(res), ...(res.stopped.length ? {} : { effect: 'none' as const }), ...inc }
  },
})

/** A session's name as a result repeats it for another chat to read: one line, no more than 40 characters. */
const nameOf = (session: string) => session.replace(/\s+/g, ' ').trim().slice(0, 40)

const labelOf = (e: ShellProcessEntry) => (e.session ? `${e.id} (${nameOf(e.session)})` : e.id)

/** A folder as she reads it: her home as «~», and no more than its last 60 characters. */
function folderText(cwd: string): string {
  const home = homedir()
  const text = cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd
  return text.length > 60 ? `…${text.slice(-59)}` : text
}

/** How long ago, in the model's own units: seconds, minutes or hours. */
function ageText(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`
  return ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`
}

/** A job as a card or a note names it: its id, what it runs and where. */
const named = (e: ShellProcessEntry) => `${e.id}: ${truncate(e.command, 120)} (${folderText(e.cwd)})`

/** What a stop did, for the model. «Gone» is not «ended»: what a command started in another group (setsid, tmux, a daemon) is not followed. */
function said(res: StopShellResult): string {
  return [
    res.stopped.length ? `Procesos detenidos (${res.stopped.length}): ${res.stopped.map(labelOf).join(', ')}.` : '',
    res.gone.length ? `Ya no queda nada en el grupo de ${res.gone.map(labelOf).join(', ')}; lo que se separó de él (setsid, tmux, un demonio) no lo sigo.` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

export type ShellProcessStatus = 'running' | 'background' | 'exited' | 'stopped'

export interface ShellProcessScope {
  agentId?: string
  conversationId?: string
  incognito?: boolean
}

export interface ShellProcessEntry {
  id: string
  agentId: string
  conversationId?: string
  incognito?: boolean
  tainted?: boolean
  session?: string
  command: string
  cwd: string
  pgid: number
  pids: number[]
  status: ShellProcessStatus
  startedAt: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
}

export interface GroupMember {
  pid: number
  pgid: number
  ppid: number
  nice: number
  stat: string
  lstartMs?: number
}

/** The process table as the kill paths read it: every process, and which of them are Faro's own (see isProtectedProcess). */
export interface ProcessTable {
  members: GroupMember[]
  /** The process group of this server. */
  ownPgid?: number
  /** This server and the processes that started it (the app, its supervisor). */
  lineage?: ReadonlySet<number>
}

export type ReadProcessTableFn = () => Promise<ProcessTable | undefined>

export interface StopShellResult {
  stopped: ShellProcessEntry[]
  /** Nothing of them is left in their process group: they ended, what they started left it (setsid, tmux, a daemon), or its number went to another group. */
  gone: ShellProcessEntry[]
  notFound?: boolean
  blocked?: string
  incomplete?: boolean
}

type StopOutcome = 'stopped' | 'gone' | 'incomplete'

interface TrackedShellProcess extends ShellProcessEntry {
  conversationId: string
  incognito: boolean
  tainted: boolean
  normalizedCommand: string
  leaderExited: boolean
  observedPids: Map<number, number>
  /** Its group was seen empty: the job is over for good (see entryGroupAlive). */
  groupEmpty?: boolean
  stoppedExternally?: boolean
  stopping?: Promise<StopOutcome>
}

const MAX_FINISHED_HISTORY = 50
const FINISHED_TTL_MS = 30 * 60_000
const LSTART_MATCH_TOLERANCE_MS = 2_000

const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/

/**
 * Faro's own processes, told by pid and ancestry and never by what a command line says: a shell's argv carries the
 * command it was given, so a name read there would protect (and leave running) the very command being stopped. Never
 * pid <= 1, this server and its parent, what started it (the app, its supervisor: `lineage`) or its own process group
 * (macctl runs in it).
 */
export function isProtectedProcess(proc: { pid: number; pgid?: number }, faro: { ownPgid?: number; lineage?: ReadonlySet<number> } = {}): boolean {
  if (!Number.isInteger(proc.pid) || proc.pid <= 1) return true
  if (proc.pid === process.pid || proc.pid === process.ppid || faro.lineage?.has(proc.pid)) return true
  return faro.ownPgid !== undefined && faro.ownPgid > 0 && proc.pgid === faro.ownPgid
}

/**
 * Filters OS process-group members down to live, non-zombie, non-protected processes that genuinely belong to
 * a tracked shell_run (preventing recycled-PID/PGID and protected-process collateral kills). `strictObserved`, for a
 * group whose number is known to have gone to another process, keeps only what was seen in it before (the same pid
 * with the same start time) and what descends from that.
 */
export function filterSafeGroupMembers(
  members: GroupMember[],
  opts: {
    startedAt?: number
    ownPgid?: number
    lineage?: ReadonlySet<number>
    skewMs?: number
    rejectLeader?: boolean
    observedPids?: ReadonlyMap<number, number>
    strictObserved?: boolean
  } = {},
): { safe: GroupMember[]; hasProtected: boolean } {
  const skewMs = opts.skewMs ?? 5_000
  const candidates: GroupMember[] = []
  let hasProtected = false
  for (const m of members) {
    if (/^Z/i.test(m.stat)) continue
    if (isProtectedProcess(m, opts)) {
      hasProtected = true
      continue
    }
    if (opts.rejectLeader && m.pid === m.pgid) continue
    if (opts.startedAt !== undefined && m.lstartMs !== undefined && Number.isFinite(m.lstartMs) && m.lstartMs < opts.startedAt - skewMs) {
      continue
    }
    if (opts.observedPids && opts.observedPids.has(m.pid)) {
      const knownLstart = opts.observedPids.get(m.pid)!
      if (m.lstartMs !== undefined && Number.isFinite(m.lstartMs) && Math.abs(m.lstartMs - knownLstart) > LSTART_MATCH_TOLERANCE_MS) {
        // Same PID with a different start timestamp: macOS recycled the PID.
        continue
      }
    }
    candidates.push(m)
  }

  if (!opts.strictObserved || !opts.observedPids) {
    return { safe: candidates, hasProtected }
  }

  // Strict background verification: accept previously observed PIDs (matching lstartMs) plus their live descendants.
  const verified = new Map<number, GroupMember>()
  for (const m of candidates) {
    const knownLstart = opts.observedPids.get(m.pid)
    if (knownLstart === undefined) continue
    if (m.lstartMs === undefined || !Number.isFinite(m.lstartMs) || Math.abs(m.lstartMs - knownLstart) <= LSTART_MATCH_TOLERANCE_MS) {
      verified.set(m.pid, m)
    }
  }
  let added = true
  while (added) {
    added = false
    for (const m of candidates) {
      if (verified.has(m.pid)) continue
      const parent = verified.get(m.ppid)
      if (!parent) continue
      if (
        parent.lstartMs !== undefined &&
        m.lstartMs !== undefined &&
        Number.isFinite(parent.lstartMs) &&
        Number.isFinite(m.lstartMs) &&
        m.lstartMs < parent.lstartMs - LSTART_MATCH_TOLERANCE_MS
      ) {
        continue
      }
      verified.set(m.pid, m)
      added = true
    }
  }
  return { safe: candidates.filter((m) => verified.has(m.pid)), hasProtected }
}

/**
 * One `ps -A` read. It asks for no `args`: nothing here needs a command's own line, and a command can make `ps` print
 * megabytes of it (sixteen processes with 800 KB of arguments each pass the buffer), which left every read that
 * depends on it blind exactly when the command was misbehaving.
 */
function readProcessTable(): Promise<ProcessTable | undefined> {
  return new Promise((done) => {
    execFile(
      '/bin/ps',
      ['-A', '-o', 'pid=,pgid=,ppid=,nice=,stat=,lstart='],
      { env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
      (error, out) => {
        if (error) return done(undefined)
        const members: GroupMember[] = []
        const parentOf = new Map<number, number>()
        let ownPgid: number | undefined
        for (const line of String(out).split('\n')) {
          const m = PS_LINE_RE.exec(line)
          if (!m) continue
          const [pid, pgid, ppid, nice] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
          if (!Number.isFinite(pid) || !Number.isFinite(pgid) || !Number.isFinite(ppid) || !Number.isFinite(nice)) continue
          const parsed = Date.parse(m[6]!)
          if (pid === process.pid) ownPgid = pgid
          parentOf.set(pid, ppid)
          members.push({ pid, pgid, ppid, nice, stat: m[5]!, lstartMs: Number.isFinite(parsed) ? parsed : undefined })
        }
        const lineage = new Set<number>()
        for (let p = process.pid; p > 1 && !lineage.has(p); p = parentOf.get(p) ?? 0) lineage.add(p)
        done({ members, ownPgid, lineage })
      },
    )
  })
}

/** Where every listing and kill path reads the process table; swappable in tests, as `reminders` is. */
export const processTable: { read: ReadProcessTableFn } = { read: readProcessTable }

const shellRegistries = new WeakMap<object, Map<string, TrackedShellProcess>>()
const fallbackRegistry = new Map<string, TrackedShellProcess>()
let shellSeq = 0

function nextShellProcessId(): string {
  shellSeq += 1
  return `sh_${shellSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

function registryFor(app: App | object | undefined): Map<string, TrackedShellProcess> {
  if (!app || typeof app !== 'object') return fallbackRegistry
  let reg = shellRegistries.get(app)
  if (!reg) {
    reg = new Map()
    shellRegistries.set(app, reg)
  }
  return reg
}

function ctxScope(ctx: { app: App; agent: { id: string }; conversationId?: string; incognito?: boolean }): ShellProcessScope {
  const incognito = fromIncognito({ app: ctx.app, conversationId: ctx.conversationId ?? '', incognito: ctx.incognito })
  return {
    agentId: ctx.agent.id,
    incognito,
    ...(incognito && ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
  }
}

function matchesScope(entry: TrackedShellProcess, scope: ShellProcessScope): boolean {
  if (scope.agentId && entry.agentId !== scope.agentId) return false
  if (scope.incognito !== undefined) {
    if (entry.incognito !== scope.incognito) return false
    if (scope.incognito && scope.conversationId && entry.conversationId !== scope.conversationId) return false
  } else if (scope.conversationId && entry.conversationId !== scope.conversationId) {
    return false
  }
  return true
}

function snapshotOf(entry: TrackedShellProcess): ShellProcessEntry {
  return {
    id: entry.id,
    agentId: entry.agentId,
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    ...(entry.incognito ? { incognito: true } : {}),
    ...(entry.tainted ? { tainted: true } : {}),
    ...(entry.session ? { session: entry.session } : {}),
    command: entry.command,
    cwd: entry.cwd,
    pgid: entry.pgid,
    pids: [...entry.pids],
    status: entry.status,
    startedAt: entry.startedAt,
    ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
    ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
    ...(entry.signal !== undefined ? { signal: entry.signal } : {}),
  }
}

function isActiveStatus(status: ShellProcessStatus): boolean {
  return status === 'running' || status === 'background'
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Whether anything is left in a process group. kill(2) with signal 0 needs no `ps`: no fork, nothing for a command to fill. */
function groupAlive(pgid: number): boolean {
  if (!(pgid > 1)) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Whether anything is left in a job's group, asked of the group itself. The number of a group cannot go to another
 * process until nothing is left in it, so a group that was never seen empty is the job's, and so is every process alive
 * in it, however late it started and whoever started it. The first time it is seen empty the job is over for good: a
 * group that holds that number afterwards is somebody else's, and is never signalled. (watchGroups looks every second.)
 */
function entryGroupAlive(entry: TrackedShellProcess): boolean {
  if (entry.groupEmpty || !(entry.pgid > 1)) return false
  if (groupAlive(entry.pgid)) return true
  // While its shell lives a group cannot be empty: an answer that says so is not taken as the end of the job.
  if (entry.leaderExited || entry.status === 'background') entry.groupEmpty = true
  return false
}

/** How often the groups of the jobs left running are looked at: a signal 0 to each, no `ps` and no fork. */
const WATCH_MS = 1_000
const watching = new Set<Map<string, TrackedShellProcess>>()

/**
 * While a job is left running its group is looked at every second, so a group that empties is seen empty (and its
 * number never trusted again) before the number can go anywhere. Stops by itself when no job is left to look at.
 */
function watchGroups(registry: Map<string, TrackedShellProcess>) {
  if (watching.has(registry)) return
  watching.add(registry)
  const timer = setInterval(() => {
    // Every group is looked at (no short-circuit): each one seen empty is marked as such.
    let left = 0
    for (const e of registry.values()) if (e.status === 'background' && entryGroupAlive(e)) left += 1
    if (left) return
    clearInterval(timer)
    watching.delete(registry)
  }, WATCH_MS)
  timer.unref()
}

const waitMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Which of these pids are still alive after `ms` at most. */
async function pidsStillAlive(pids: number[], ms: number): Promise<number[]> {
  const deadline = Date.now() + ms
  let left = pids.filter(pidAlive)
  while (left.length && Date.now() < deadline) {
    await waitMs(25)
    left = left.filter(pidAlive)
  }
  return left
}

async function groupEnded(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return false
    await waitMs(25)
  }
  return true
}

function recordObservedPids(entry: TrackedShellProcess, members: GroupMember[]) {
  for (const m of members) {
    if (m.lstartMs !== undefined && Number.isFinite(m.lstartMs) && !entry.observedPids.has(m.pid)) {
      entry.observedPids.set(m.pid, m.lstartMs)
    }
  }
}

/**
 * What is in an entry's group that is the job's, and all that is there. Whatever is alive in the group is the job's
 * (entryGroupAlive), except Faro's own, what started before the job and a pid that is not the one seen there before
 * (filterSafeGroupMembers). And one more thing: while the job's shell lived, its own pid held the group's number, and a
 * live process carrying that number once the shell ended says it went to another group. What is in that group is not
 * the job's, except what was seen in it before and what descends from that.
 */
function safeMembers(entry: TrackedShellProcess, table: ProcessTable) {
  const members = table.members.filter((m) => m.pgid === entry.pgid && !/^Z/i.test(m.stat))
  const background = entry.status === 'background' || entry.leaderExited
  const { safe, hasProtected } = filterSafeGroupMembers(members, {
    startedAt: entry.startedAt,
    ownPgid: table.ownPgid,
    lineage: table.lineage,
    rejectLeader: background,
    observedPids: entry.observedPids,
    strictObserved: background && table.members.some((m) => m.pid === entry.pgid),
  })
  return { members, safe, hasProtected }
}

/**
 * What a shell left in its group when it ended. [] when nothing is (kill(2) says so: no `ps` for the commonest case);
 * undefined when something is there but `ps` cannot say what, which keeps it tracked instead of calling it ended.
 */
async function survivorsOf(entry: TrackedShellProcess): Promise<GroupMember[] | undefined> {
  if (!entryGroupAlive(entry)) return []
  const table = await processTable.read()
  return table ? safeMembers(entry, table).safe : undefined
}

/** The runs of the same session (or, without one, the same command) in the same folder that are still alive in this scope. */
function earlierRuns(app: App | object | undefined, scope: ShellProcessScope, session: string | undefined, command: string, cwd: string): TrackedShellProcess[] {
  return [...registryFor(app).values()].filter(
    (e) =>
      matchesScope(e, scope) &&
      isActiveStatus(e.status) &&
      realPath(e.cwd) === realPath(cwd) &&
      (session ? e.session === session : !e.session && e.normalizedCommand === command),
  )
}

/** The entries a stop by id, by session or of everything active would reach, resolved as the stop itself does. */
function stopTargets(app: App | object | undefined, scope: ShellProcessScope, by: { id?: string; session?: string; all?: boolean }): TrackedShellProcess[] {
  const registry = registryFor(app)
  if (by.all) return [...registry.values()].filter((e) => matchesScope(e, scope) && isActiveStatus(e.status))
  return resolveTargets(registry, scope, by.id || by.session || '', by.id ? 'id' : 'session').matches
}

/** A stop's targets by id (the id of someone else's is `blocked`) or by session (its active ones, else the last one it had). */
function resolveTargets(registry: Map<string, TrackedShellProcess>, scope: ShellProcessScope, key: string, by?: 'id' | 'session'): { matches: TrackedShellProcess[]; blocked?: string } {
  if (by !== 'session') {
    const byId = registry.get(key)
    if (byId) {
      if (!matchesScope(byId, scope)) return { matches: [], blocked: 'Ese proceso no pertenece a esta sesión o agente: no puedes detenerlo.' }
      return { matches: [byId] }
    }
  }
  if (by === 'id' || !key) return { matches: [] }
  const ofSession = [...registry.values()].filter((e) => e.session === key && matchesScope(e, scope))
  const active = ofSession.filter((e) => isActiveStatus(e.status))
  return { matches: active.length ? active : ofSession.slice(-1) }
}

function pruneFinishedRegistry(registry: Map<string, TrackedShellProcess>, opts: { maxFinished?: number; ttlMs?: number; nowMs?: number } = {}): number {
  const maxFinished = opts.maxFinished ?? MAX_FINISHED_HISTORY
  const ttlMs = opts.ttlMs ?? FINISHED_TTL_MS
  const nowMs = opts.nowMs ?? Date.now()
  let removed = 0
  const finished: [string, number][] = []
  for (const [id, entry] of [...registry]) {
    if (isActiveStatus(entry.status)) continue
    const stamp = entry.endedAt ?? entry.startedAt
    if (nowMs - stamp > ttlMs) {
      registry.delete(id)
      removed += 1
    } else {
      finished.push([id, stamp])
    }
  }
  if (finished.length > maxFinished) {
    finished.sort((a, b) => a[1] - b[1])
    for (const [id] of finished.slice(0, finished.length - maxFinished)) {
      registry.delete(id)
      removed += 1
    }
  }
  return removed
}

/** Bounds finished shell process history by TTL and capacity (never removes active entries). */
export function pruneShellHistory(app: App, opts: { maxFinished?: number; ttlMs?: number; nowMs?: number } = {}): number {
  return pruneFinishedRegistry(registryFor(app), opts)
}

/** The whole group when every process in it is ours to signal; otherwise only the verified ones, one by one. */
function signalMembers(pgid: number, table: ProcessTable, members: GroupMember[], safe: GroupMember[], hasProtected: boolean, signal: NodeJS.Signals) {
  if (!hasProtected && safe.length === members.length && pgid !== table.ownPgid) return killGroup(pgid, signal)
  for (const m of safe) {
    try {
      process.kill(m.pid, signal)
    } catch {}
  }
}

/** Nothing of the entry is left in its group (see StopShellResult.gone). */
function markGone(entry: TrackedShellProcess): StopOutcome {
  if (isActiveStatus(entry.status)) entry.status = 'exited'
  entry.endedAt ??= Date.now()
  entry.pids = []
  return 'gone'
}

async function stopTrackedEntry(entry: TrackedShellProcess, graceMs = 400): Promise<StopOutcome> {
  if (entry.stopping) return entry.stopping
  if (entry.pgid <= 1) {
    // Registered and not started: there is nothing to signal.
    entry.stoppedExternally = true
    entry.status = 'stopped'
    entry.endedAt ??= Date.now()
    entry.pids = []
    return 'stopped'
  }
  const stopping = entry.status === 'running' && !entry.leaderExited ? stopRunning(entry, graceMs) : stopLeftBehind(entry, graceMs)
  entry.stopping = stopping
  try {
    return await stopping
  } finally {
    if (entry.stopping === stopping) entry.stopping = undefined
  }
}

/**
 * A command whose shell still runs. Its group was made by this very spawn, so (as her Stop does) it is signalled by
 * number: no `ps` to be unable to read, and no command line to be misread by.
 */
async function stopRunning(entry: TrackedShellProcess, graceMs: number): Promise<StopOutcome> {
  entry.stoppedExternally = true
  let signal: NodeJS.Signals = 'SIGTERM'
  killGroup(entry.pgid, signal)
  if (!(await groupEnded(entry.pgid, Math.max(50, graceMs)))) {
    signal = 'SIGKILL'
    killGroup(entry.pgid, signal)
    if (!(await groupEnded(entry.pgid, 500))) {
      entry.stoppedExternally = false
      return 'incomplete'
    }
  }
  entry.status = 'stopped'
  entry.endedAt = Date.now()
  entry.pids = []
  entry.signal = signal
  return 'stopped'
}

/**
 * What a command left running once its shell ended: every process alive in its group (see safeMembers), the ones seen
 * before and the ones that started later through a parent that is gone. Each is told by the table, and only those
 * are signalled; without a table, nothing is signalled blind.
 */
async function stopLeftBehind(entry: TrackedShellProcess, graceMs: number): Promise<StopOutcome> {
  if (!entryGroupAlive(entry)) return markGone(entry)
  const table = await processTable.read()
  if (!table) return 'incomplete'
  // Only Faro's own can be «protected», and they were never the job's: what is left of the job is what is verified.
  const first = safeMembers(entry, table)
  if (!first.safe.length) return markGone(entry)
  recordObservedPids(entry, first.safe)
  entry.stoppedExternally = true
  signalMembers(entry.pgid, table, first.members, first.safe, first.hasProtected, 'SIGTERM')
  let remaining = await pidsStillAlive(first.safe.map((m) => m.pid), Math.max(50, graceMs))
  let signal: NodeJS.Signals = 'SIGTERM'
  if (remaining.length) {
    signal = 'SIGKILL'
    // Verified again before the SIGKILL: what is still there may not be what was there.
    const again = await processTable.read()
    if (!again) {
      entry.stoppedExternally = false
      entry.pids = remaining
      return 'incomplete'
    }
    const next = safeMembers(entry, again)
    remaining = []
    if (next.safe.length) {
      signalMembers(entry.pgid, again, next.members, next.safe, next.hasProtected, 'SIGKILL')
      remaining = await pidsStillAlive(next.safe.map((m) => m.pid), 500)
    }
    if (remaining.length) {
      entry.stoppedExternally = false
      entry.pids = remaining
      return 'incomplete'
    }
  }
  entry.status = 'stopped'
  entry.endedAt = Date.now()
  entry.pids = []
  entry.signal = signal
  return 'stopped'
}

/** Reaps naturally exited shell processes for an App (optionally scoped by agent/incognito/conversation and/or pruning finished records). */
export async function reapShellProcesses(
  app: App,
  opts: ShellProcessScope & { prune?: boolean } = {},
): Promise<{ active: ShellProcessEntry[]; reaped: ShellProcessEntry[]; pruned: number }> {
  const registry = registryFor(app)
  const snapshotBefore = Date.now()
  const mine = [...registry].filter(([, e]) => matchesScope(e, opts))
  // A group that is gone says so to kill(2). The table is read once, and only when some group is still there to look at.
  const judged = (e: TrackedShellProcess) => isActiveStatus(e.status) && e.pgid > 1 && e.startedAt < snapshotBefore
  const alive = new Set(mine.filter(([, e]) => judged(e) && entryGroupAlive(e)).map(([id]) => id))
  const table = alive.size ? await processTable.read() : undefined
  const active: ShellProcessEntry[] = []
  const reaped: ShellProcessEntry[] = []
  let pruned = 0

  for (const [id, entry] of mine) {
    if (isActiveStatus(entry.status)) {
      const safe = alive.has(id) && table ? safeMembers(entry, table).safe : undefined
      if (safe?.length) {
        recordObservedPids(entry, safe)
        entry.pids = safe.map((m) => m.pid)
      }
      // Still supervised by runInGroup while it runs (never marked ended from a `ps` race); a table nobody could read
      // says nothing, so the entry stays as it was.
      const ended = entry.status === 'background' && judged(entry) && (!alive.has(id) || safe?.length === 0)
      if (ended) {
        entry.status = 'exited'
        entry.endedAt ??= Date.now()
        entry.pids = []
        reaped.push(snapshotOf(entry))
      } else {
        active.push(snapshotOf(entry))
      }
    }
    if (opts.prune && !isActiveStatus(entry.status)) {
      registry.delete(id)
      pruned += 1
    }
  }
  pruneFinishedRegistry(registry)
  return { active, reaped, pruned }
}

/** Lists tracked shell processes for an App (reaping dead ones first unless `skipReap` is set). */
export async function listShellProcesses(
  app: App,
  opts: ShellProcessScope & { includeExited?: boolean; skipReap?: boolean } = {},
): Promise<ShellProcessEntry[]> {
  if (!opts.skipReap) await reapShellProcesses(app, opts)
  const out: ShellProcessEntry[] = []
  for (const entry of registryFor(app).values()) {
    if (!matchesScope(entry, opts)) continue
    if (!opts.includeExited && !isActiveStatus(entry.status)) continue
    out.push(snapshotOf(entry))
  }
  return out
}

/** Safely stops a single tracked shell process by ID or session name. Never signals untracked PIDs. */
export async function stopShellProcess(
  app: App,
  target: string,
  opts: ShellProcessScope & { by?: 'id' | 'session'; graceMs?: number } = {},
): Promise<StopShellResult> {
  const key = target.trim()
  if (!key) return { stopped: [], gone: [], notFound: true }
  const registry = registryFor(app)
  const { matches, blocked } = resolveTargets(registry, opts, key, opts.by)
  if (blocked) return { stopped: [], gone: [], blocked }
  if (!matches.length) return { stopped: [], gone: [], notFound: true }

  const stopped: ShellProcessEntry[] = []
  const gone: ShellProcessEntry[] = []
  let incomplete = false
  for (const entry of matches) {
    const outcome = isActiveStatus(entry.status) ? await stopTrackedEntry(entry, opts.graceMs) : 'gone'
    if (outcome === 'incomplete') incomplete = true
    else (outcome === 'stopped' ? stopped : gone).push(snapshotOf(entry))
  }
  pruneFinishedRegistry(registry)
  return { stopped, gone, ...(incomplete ? { incomplete: true } : {}) }
}

/** Safely stops all active tracked shell processes for an App (or filtered by agent/incognito/conversation). */
export async function stopShellProcesses(
  app: App,
  opts: ShellProcessScope & { graceMs?: number; prune?: boolean } = {},
): Promise<StopShellResult> {
  const registry = registryFor(app)
  const targets = [...registry.values()].filter((e) => matchesScope(e, opts) && isActiveStatus(e.status))
  const stopped: ShellProcessEntry[] = []
  const gone: ShellProcessEntry[] = []
  let incomplete = false
  await Promise.all(
    targets.map(async (entry) => {
      const outcome = await stopTrackedEntry(entry, opts.graceMs)
      if (outcome === 'incomplete') incomplete = true
      else (outcome === 'stopped' ? stopped : gone).push(snapshotOf(entry))
    }),
  )
  if (opts.prune) {
    for (const [id, entry] of [...registry]) {
      if (matchesScope(entry, opts) && !isActiveStatus(entry.status)) registry.delete(id)
    }
  }
  pruneFinishedRegistry(registry)
  return { stopped, gone, ...(incomplete ? { incomplete: true } : {}) }
}

/**
 * The process groups of the commands running now, with the shell's priority (what runs nicer was put in the
 * background) and, once a cut began, the processes its first pass found in the foreground: at shutdown none of
 * those is left behind.
 */
type LiveGroup = { baseline: number; foreground?: Promise<Set<number>> }
const liveGroups = new Map<number, LiveGroup>()

/** A signal to a whole process group, by its number; never -1 (every process there is) nor Faro's own pid. */
function killGroup(pid: number, signal: NodeJS.Signals) {
  if (!(pid > 1) || pid === process.pid || pid === process.ppid) return
  try {
    process.kill(-pid, signal)
  } catch {}
}

/**
 * Faro is quitting: what every command still running has in the foreground ends; what it started in the background
 * on purpose (`server &`, a script's `node server.js &`) keeps running, as it does when a command is cut.
 */
export async function killShellGroups() {
  const groups = [...liveGroups]
  liveGroups.clear()
  await Promise.all(groups.map(async ([pid, g]) => signalForeground(pid, g.baseline, 'SIGKILL', await g.foreground)))
}

/** The abort reasons that are not her Stop (Faro quitting or updating, her screen locking): they cut, they do not end the group. */
const cutsOnly = (reason: unknown): boolean => {
  const by = (reason as { by?: unknown } | null | undefined)?.by
  return by === 'closing' || by === 'lock'
}

/**
 * The part of a group that is still in the foreground: the shell and what runs at the shell's own priority. zsh
 * starts what is put in the background with `&` five steps nicer (BG_NICE), and nothing can lower that again, so a
 * process nicer than the shell was started in the background on purpose and is left running, however nice the agent
 * made it besides (`nice -n 10 server &` runs fifteen steps nicer). A foreground command the agent niced itself
 * (`nice -n 10 make; echo ok`) looks the same by its priority and is left running too. So is one already
 * orphaned (its parent is launchd, pid 1): what a bash or sh script, an npm script or a Makefile left in the
 * background, which has no such priority, but whose parent ended while the foreground still ran. When `ps` cannot
 * say, the whole group gets the signal.
 * `foreground`: what an earlier pass of the same cut signalled. It still gets this one, orphaned or not: a process
 * that ignored the SIGTERM and outlived its shell was in the foreground when the cut began. Returns what it signalled.
 */
async function signalForeground(pgid: number, baseline: number, signal: NodeJS.Signals, foreground?: Set<number>): Promise<Set<number>> {
  const signalled = new Set<number>()
  const table = await processTable.read()
  if (!table) {
    killGroup(pgid, signal)
    return signalled
  }
  const members = table.members.filter((m) => m.pgid === pgid && !/^Z/i.test(m.stat))
  for (const m of members) {
    if (isProtectedProcess(m, table)) continue
    if (m.pid !== pgid && !foreground?.has(m.pid) && (m.nice > baseline || m.ppid === 1)) continue
    signalled.add(m.pid)
    try {
      process.kill(m.pid, signal)
    } catch {}
  }
  return signalled
}

/**
 * Runs a command in a process group of its own (as the watches' look does) and calls back like execFile.
 * Stopped (her Stop): the whole group ends (SIGTERM, then SIGKILL after a moment). Faro quitting (or her screen
 * locking) is not that: it cuts, like a time limit.
 * Out of time, or more than `maxBuffer` printed while the shell still runs: the shell and what runs in the foreground
 * end (the pipeline, the second command of `a && b`), and what the command started with `&` keeps running.
 * Once the shell itself ended, what it left running on purpose (`server &`, `nohup … &`) keeps running: the call
 * answers a moment later (`lingerMs`) with what was printed, even while that process still holds the output open,
 * and what it prints after is read and dropped.
 */
export function runInGroup(
  spec: { command: string; args: string[] },
  o: { cwd: string; timeoutMs: number; maxBuffer: number; signal?: AbortSignal; graceMs?: number; lingerMs?: number; onSpawn?: (pid: number) => void },
  done: (error: (Error & { code?: number | string; killed?: boolean; signal?: string | null }) | null, stdout: string, stderr: string) => void,
) {
  if (o.signal?.aborted) {
    const e: any = new Error('The operation was aborted')
    e.name = 'AbortError'
    e.code = 'ABORT_ERR'
    return done(e, '', '')
  }
  // The priority the shell starts with: what runs nicer than it was put in the background.
  let baseline = 0
  try {
    baseline = getPriority()
  } catch {}
  const child = spawn(spec.command, spec.args, { cwd: o.cwd, env: childEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const pid = child.pid
  const group: LiveGroup = { baseline }
  if (pid) {
    liveGroups.set(pid, group)
    o.onSpawn?.(pid)
  }
  child.stdout!.setEncoding('utf8')
  child.stderr!.setEncoding('utf8')
  let out = ''
  let err = ''
  let killed: 'stop' | 'cut' | undefined
  let finished = false
  let escalate: NodeJS.Timeout | undefined
  let linger: NodeJS.Timeout | undefined
  let exited = false
  const grace = o.graceMs ?? 2000
  const end = (kind: 'stop' | 'cut') => {
    // Once the shell ended, nothing is cut: what is still running was started in the background on purpose.
    if (finished || exited || killed === 'stop' || (killed && kind === 'cut')) return
    killed = kind
    if (!pid) return
    if (escalate) clearTimeout(escalate)
    if (kind === 'stop') {
      killGroup(pid, 'SIGTERM')
      // What ignores SIGTERM does not stay: a moment later the group goes for good.
      escalate = setTimeout(() => killGroup(pid, 'SIGKILL'), grace)
    } else {
      // What is in the foreground is decided once, now: the SIGKILL that follows (here, or Faro quitting first) also
      // reaches what ignored the SIGTERM and was orphaned when its shell died.
      const foreground = signalForeground(pid, baseline, 'SIGTERM')
      group.foreground = foreground
      escalate = setTimeout(() => {
        void foreground.then((fg) => signalForeground(pid, baseline, 'SIGKILL', fg)).finally(() => {
          if (liveGroups.get(pid) === group) liveGroups.delete(pid)
        })
      }, grace)
    }
    escalate.unref()
  }
  const timer = setTimeout(() => end('cut'), o.timeoutMs)
  const stop = () => end(cutsOnly(o.signal?.reason) ? 'cut' : 'stop')
  o.signal?.addEventListener('abort', stop, { once: true })
  const room = (d: string, now: string) => (now.length + d.length > o.maxBuffer ? now + d.slice(0, Math.max(0, o.maxBuffer - now.length)) : now + d)
  let over = false
  child.stdout!.on('data', (d: string) => {
    if (finished) return
    out = room(d, out)
    if (out.length >= o.maxBuffer && !over) ((over = true), end('cut'))
  })
  child.stderr!.on('data', (d: string) => {
    if (finished) return
    err = room(d, err)
    if (err.length >= o.maxBuffer && !over) ((over = true), end('cut'))
  })
  const failure = (code: number | null, signal: NodeJS.Signals | null) => {
    const e: any = new Error(`Command failed (${signal ?? code})`)
    e.code = code ?? undefined
    e.killed = !!killed
    e.signal = signal
    return e
  }
  const finish = (error: any) => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    if (linger) clearTimeout(linger)
    o.signal?.removeEventListener('abort', stop)
    // Cut: the group stays known until its SIGKILL went, so Faro quitting before then still sends it.
    if (pid && killed !== 'cut' && liveGroups.get(pid) === group) liveGroups.delete(pid)
    // Stopped: whatever the shell left running goes too. Cut: the foreground's last SIGKILL is still on its way.
    if (pid && killed === 'stop') {
      killGroup(pid, 'SIGKILL')
      if (escalate) clearTimeout(escalate)
    }
    done(error, out, err)
  }
  child.on('error', (e) => finish(e))
  // The shell ended. Its output closes with it unless something it started in the background holds it: that one was
  // left running on purpose, so it is neither waited for nor ended.
  child.on('exit', (code, signal) => {
    if (finished) return
    exited = true
    linger = setTimeout(() => finish(code === 0 && !signal && !killed ? null : failure(code, signal)), o.lingerMs ?? 500)
  })
  child.on('close', (code, signal) => {
    if (killed || code !== 0) return finish(failure(code, signal))
    finish(null)
  })
}

/** The command ran out of time (or was stopped) instead of ending: it never said how it went. */
const cut = (error: unknown): boolean => !!error && ((error as { killed?: boolean }).killed === true || (error as { signal?: unknown }).signal != null)

/**
 * Why a command that drives an app by AppleScript can hang until it is cut (three in a row once, asking Safari and
 * Chrome how many windows they had): macOS waits for her answer to «Faro quiere controlar…», or the Mac is locked.
 */
export function cutNote(command: string, error: unknown): string | undefined {
  if (!cut(error)) return undefined
  const note = 'Se cortó a los 2 minutos sin terminar.'
  return /osascript|tell application/i.test(command)
    ? `${note} Un AppleScript que habla con una app se queda esperando si macOS le pide permiso a tu persona («Faro quiere controlar…») o si la Mac está bloqueada: para leer o manejar apps usa las mac_* (mac_ui, mac_scroll…), que no lo necesitan.`
    : note
}

/** What a watch's look answers: what it printed, or why it could not look (`error`, Faro's own words) and what the command itself said (`said`: content from outside). */
export type Look = { ok: true; out: string } | { ok: false; error: string; said?: string }

/**
 * A watch's look (services/agenda.ts): the command the agent registered when she asked to be woken by something,
 * run by code on a timer in the same box as shell_run (the mode's own, with network: what it looks at is usually
 * online). What is refused to the terminal is refused here, and it has a minute: then it ends with everything it
 * started. A command that finds nothing and says nothing (a `grep` with no match ends with 1) has looked, and found
 * nothing.
 */
export function shellLook(app: App, agentId: string, command: string, signal?: AbortSignal): Promise<Look> {
  const mode = autonomyOf(app)
  const auto = mode === 'auto'
  const dataDir = app.options.dataDir
  const refused = (error: string): Promise<Look> => Promise.resolve({ ok: false, error })
  if (!auto && launcherIn(command)) return refused(LAUNCH_BLOCKED)
  if (/\bsecurity\s+(find-(generic|internet)-password|dump-keychain|export)\b/i.test(command)) return refused(PASSWORDS_NOTE)
  if (closedToShell(command, mode, dataDir)) return refused(auto ? CLOSED_NOTE_AUTO : CLOSED_NOTE)
  const work = agentWorkDir(agentId)
  let spec: { command: string; args: string[] }
  try {
    mkdirSync(work, { recursive: true, mode: 0o700 })
    spec = sandboxed(
      ['/bin/zsh', '-lc', command],
      auto
        ? { workDir: work, workRoot: workRoot(), dataDir, network: 'local', scope: 'home' }
        : { workDir: work, workRoot: workRoot(), dataDir, network: 'internet', protect: [workRoot()], launchApps: false },
    )
  } catch (e: any) {
    return refused(e?.message ?? String(e))
  }
  // Stopped before it began: nothing is started.
  if (signal?.aborted) return refused('se detuvo')
  return new Promise((done) => {
    // A group of its own: at its time limit, or when stopped, the pipeline goes with the shell.
    const child = spawn(spec.command, spec.args, { cwd: work, env: childEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    // As text from the start: a letter cut between two pieces of output would otherwise be a different line.
    child.stdout!.setEncoding('utf8')
    child.stderr!.setEncoding('utf8')
    const LIMIT = 2 * 1024 * 1024
    let out = ''
    let err = ''
    let ended: string | undefined
    const end = (why: string) => {
      ended ??= why
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
    }
    const timer = setTimeout(() => end('tardó más de un minuto'), 60_000)
    const stop = () => end('se detuvo')
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout!.on('data', (d: string) => ((out += d).length > LIMIT ? end('imprimió demasiado') : undefined))
    child.stderr!.on('data', (d: string) => void (err.length < 4000 && (err += d)))
    child.on('error', (e) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      done({ ok: false, error: `no arrancó (${(e as NodeJS.ErrnoException).code ?? 'error'})` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (ended) return done({ ok: false, error: ended })
      if (code === 0 || (code === 1 && !out.trim() && !err.trim())) return done({ ok: true, out })
      done({ ok: false, error: `terminó con salida ${code ?? '?'}`, said: (err || out).trim().slice(0, 400) || undefined })
    })
  })
}

export const macTools = [...computerTools, ...findFilesTools]
export const appTools = [...calendarTools, ...appleCalendarTools, reminderCreate, imessageSend]
export const shellTools: Tool<any>[] = [shellRun, shellProcessesTool, shellStopTool]
