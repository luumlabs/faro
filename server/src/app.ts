import { retireAgentWork } from './services/agent-retirement.ts'
import { recoverVaultEditContinuations } from './services/vault-edit-proposals.ts'
import { recoverVaultCreateContinuations } from './services/vault-create.ts'
import { Db } from './db.ts'
import { internalCalendar } from './services/internal-calendar.ts'
import { createSecretStore, type SecretStore } from './secrets.ts'
import { ProviderService } from './providers/service.ts'
import { AgentService, templateOf } from './agents/agents.ts'
import { migrateSoloFaro } from './agents/solo-faro.ts'
import { ConversationService, publicMessage } from './agents/conversations.ts'
import { CHECK_FIRST, Runtime, type RoutineResume } from './agents/runtime.ts'
import { AgentTasks } from './agents/tasks.ts'
import { Dispatcher } from './agents/dispatch.ts'
import { Broker } from './agents/broker.ts'
import { Boards } from './agents/boards.ts'
import { MemoryService } from './memory/memory.ts'
import { UserDossierService } from './memory/dossier.ts'
import { UserResearchService } from './memory/research.ts'
import { BranchTreeService } from './memory/branches.ts'
import { BranchRouter } from './memory/branch-router.ts'
import { resolveEmbedder, type Embedder } from './memory/embeddings.ts'
import { Reflection } from './memory/reflect.ts'
import { Titles } from './agents/titles.ts'
import { SkillService } from './skills/index.ts'
import { Policy } from './gate/policy.ts'
import { Preferences, unwriteLock } from './gate/preferences.ts'
import { Approvals } from './gate/approvals.ts'
import { ActivityLog, Notifications, Tasks, nextRun, type Task, type TaskNews } from './services/basics.ts'
import { agendaTick } from './services/agenda.ts'
import { announceAsk, repairCredentialAsks } from './services/attention.ts'
import { Vault } from './services/vault.ts'
import { BrowserBridge } from './services/bridge.ts'
import { ChallengeSessions } from './services/challenge-session.ts'
import { retireVerificationClicks } from './services/browser-verification.ts'
import { sweepStaleHandoffs, wireHandoffs } from './services/handoff.ts'
import { BrowserProfiles } from './services/profiles.ts'
import { Finance } from './services/finance.ts'
import { Banking } from './services/banking.ts'
import { FinanceReview } from './services/finance-review.ts'
import { Collaboration } from './services/collaboration.ts'
import { actualInstaller } from './services/actual-install.ts'
import { ownOrigins } from './services/own-origins.ts'
import { McpHub } from './services/mcp.ts'
import { passExpiryNotice, protonSetup } from './services/proton-setup.ts'
import { Runtimes } from './services/runtimes.ts'
import { Media } from './services/media.ts'
import { localStt, stopLocalStt } from './services/local-stt.ts'
import { localEmbeddings, stopLocalEmbeddings } from './services/local-embeddings.ts'
import { Plugins } from './services/plugins.ts'
import { LinkPreviews } from './services/link-preview.ts'
import { MORNING_BRIEF } from './services/today.ts'
import { expireProposals } from './services/proactivity.ts'
import { briefMode, initProactive, isWakeBrief, proactiveTick, watchCheckSources, watchPresence } from './services/vigia.ts'
import { rhythm } from './services/rhythm.ts'
import { watchNotices } from './services/notices.ts'
import { stopPushService } from './services/push.ts'
import { migrateProfileVoice } from './memory/view.ts'
import { migrateMemoryScopes } from './memory/scope.ts'
import { migrateMemoryOrganization } from './memory/organize-migration.ts'
import { migrateBankExposure, migrateBankProvenance } from './services/bank-context.ts'
import type { Agent } from './agents/agents.ts'
import { Backups } from './services/backups.ts'
import { embedPolicy, isOnDevice, mainProvider, staysOnMac } from './services/side-providers.ts'
import { sleepClock, type Sleep } from './services/sleep.ts'
import { followZone } from './services/zone.ts'
import { endIncognito, INCOGNITO_IDLE_MS } from './gate/privacy.ts'
import { bus } from './bus.ts'
import { removeSavedCopies } from './tools/attachments.ts'
import { killShellGroups } from './tools/mac.ts'
import { UPLOAD_COPY_KEEP_MS, dropUploadCopies } from './tools/upload-copies.ts'
import { askClientCertificate } from './services/client-certificate.ts'
import { id, log, now, sleep } from './util.ts'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { language, say, setLanguage } from './i18n/index.ts'
import { reconcileSuggestions } from './services/agent-suggestions.ts'

/**
 * Whether a server may drive the Mac it runs on (docs/profundidad/03 A6): her app's own server (started by the desktop,
 * or on Faro's own data folder) may; a copy on another FARO_DATA_DIR (a script, a real-model test, a development server
 * on .faro-dev) may not, so its agents never read her calendar, search her mail or click in her apps. FARO_ALLOW_REAL_MAC=1
 * opens it on purpose; FARO_DEV=1 or FARO_ALLOW_REAL_MAC=0 closes it. Under `node --test` each test stubs the Mac itself.
 */
export function realMacAllowed(dataDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.FARO_ALLOW_REAL_MAC === '1') return true
  if (env.FARO_ALLOW_REAL_MAC === '0' || env.FARO_DEV === '1') return false
  if (env.FARO_SECRETS === 'ipc' || env.FARO_TOKENS_VIA_IPC === '1') return true
  if (env.NODE_TEST_CONTEXT) return true
  return resolve(dataDir) === resolve(join(homedir(), 'Library', 'Application Support', 'Faro'))
}

export interface AppOptions {
  dataDir: string
  /** Whether this server may drive the Mac it runs on (realMacAllowed decides when not given). */
  realMac?: boolean
  secrets?: SecretStore
}

const ENV_KEYS: Record<string, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  venice: 'VENICE_API_KEY',
  anthropic: 'FARO_ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  groq: 'GROQ_API_KEY',
  xai: 'XAI_API_KEY',
  commandcode: 'COMMAND_CODE_API_KEY',
  opencode: 'OPENCODE_API_KEY',
}

/** How many names each list of the recovery notice says before «and N more». */
const NAMED_BACK = 8

/** A line inside a sentence: «Tus viajes a Japón» → «tus viajes a Japón». Only its first letter, never «IA» or a name. */
const lowerFirst = (line: string) => (/^\p{Lu}(?!\p{Lu})/u.test(line) ? line.charAt(0).toLocaleLowerCase() + line.slice(1) : line)

export class App {
  readonly db: Db
  readonly secrets: SecretStore
  readonly providers: ProviderService
  readonly agents: AgentService
  readonly conversations: ConversationService
  readonly memory: MemoryService
  readonly policy: Policy
  /** Her standing instructions: how she wants things done (gate/preferences.ts). */
  readonly preferences: Preferences
  readonly approvals: Approvals
  readonly notifications: Notifications
  readonly tasks: Tasks
  readonly activity: ActivityLog
  readonly vault: Vault
  readonly bridge: BrowserBridge
  /** The live human verification lease (v2): document/step it covers, TTL, single use, verdict. */
  readonly challenge: ChallengeSessions
  /** Each agent's own browser profile: which one, what it is signed in to, wiping it. */
  readonly profiles: BrowserProfiles
  readonly finance: Finance
  readonly banking: Banking
  readonly financeReview: FinanceReview
  readonly collaboration: Collaboration
  readonly mcp: McpHub
  readonly runtimes: Runtimes
  readonly media: Media
  readonly plugins: Plugins
  /** What a link's page says of itself and its picture, read and kept by the Mac (services/link-preview.ts). */
  readonly previews: LinkPreviews
  readonly runtime: Runtime
  readonly reflection: Reflection
  /** Bi-temporal 4-layer User Model & Sleep-Time Daily User Research (memory/dossier.ts, memory/research.ts). */
  readonly dossier: UserDossierService
  readonly research: UserResearchService
  /** Conversational Tree (Trunk + Isolated Branches) & 3-tier Branch Router (memory/branches.ts, memory/branch-router.ts). */
  readonly branches: BranchTreeService
  readonly branchRouter: BranchRouter
  /** Short titles for her chats, and her own names for them (agents/titles.ts). */
  readonly titles: Titles
  /** Each agent's own skills, learned and tidied on their own (docs/hermes/04-diseno.md). */
  readonly skills: SkillService
  /** Delegated work between agents (docs/jueces/13): durable tasks, the broker, the dispatcher and boards. */
  readonly agentTasks: AgentTasks
  readonly broker: Broker
  readonly dispatch: Dispatcher
  readonly boards: Boards
  readonly installId: string
  /** Rotating copies of faro.db (services/backups.ts). */
  readonly backups: Backups
  private storageNoticeAt = 0
  private timers: NodeJS.Timeout[] = []
  private unwatchNotices?: () => void
  private unwatchPresence?: () => void
  private unwatchCheckSources?: () => void
  private unwatchForgets?: () => void
  /** The routines launched and not yet finished (working, or waiting their turn in a queue), with when each began. */
  private runningTasks = new Map<string, number>()
  /** The embedder chosen last, with what it was chosen for: her main agent's provider, its setup and the Mac's model as they stood. */
  private embedder?: { at: number; value: Embedder | undefined; main: string | undefined; setup: number; mac: string }

  readonly options: AppOptions
  /** Whether agents get the tools that act on this Mac (tools/registry.ts REAL_MAC_GROUPS). */
  readonly realMac: boolean

  constructor(options: AppOptions) {
    this.options = options
    this.realMac = options.realMac ?? realMacAllowed(options.dataDir)
    this.db = new Db(options.dataDir)
    // Her language (Ajustes › Tú › Idioma): what the server says to her, and what agents are told to write in.
    setLanguage(this.db.setting<string>('ui.language', 'auto'))
    this.secrets = options.secrets ?? createSecretStore(options.dataDir)
    this.providers = new ProviderService(this.db, this.secrets)
    this.agents = new AgentService(this.db, (agentId) => retireAgentWork(this, agentId))
    this.conversations = new ConversationService(this.db, options.dataDir)
    this.memory = new MemoryService(this.db, () => this.memoryEmbedder())
    this.dossier = new UserDossierService(this.db)
    this.research = new UserResearchService(this)
    this.branches = new BranchTreeService(this)
    this.branchRouter = new BranchRouter(this)
    this.policy = new Policy(this.db)
    this.preferences = new Preferences(this.db)
    this.approvals = new Approvals(this.db, this.policy)
    this.notifications = new Notifications(this.db)
    this.tasks = new Tasks(this.db)
    this.activity = new ActivityLog(this.db)
    // Before any queue recovery or notification delivery, retire old credential solicitations in place.
    repairCredentialAsks(this)
    // The automated «click once» on a verification is retired: what it left behind authorizes nothing and goes.
    retireVerificationClicks(this)
    this.vault = new Vault(this.db, this.secrets)
    this.bridge = new BrowserBridge()
    // The human verification lease issued here, never by the desktop: frozen geometry, single use, typed verdict.
    this.challenge = new ChallengeSessions({ db: this.db, bridge: this.bridge })
    this.bridge.challengeHit = (sessionKey, info) => this.challenge.noteTap(sessionKey, info)
    // The agents' browser may open Faro's own Actual (exactly its port), and hears when that changes.
    this.bridge.ownOrigins = () => ownOrigins(this.db)
    this.profiles = new BrowserProfiles(this.db, this.bridge, () => {
      this.notifications.send({ agentId: null, title: say('profiles.limpiezaIncompletaTitulo'), body: say('profiles.limpiezaIncompletaCuerpo') })
    }, () => {
      this.notifications.send({ agentId: null, title: say('profiles.privadoPendienteTitulo'), body: say('profiles.privadoPendienteCuerpo') })
    })
    this.finance = new Finance(this.db, this.secrets, options.dataDir)
    this.banking = new Banking(this.db, this.secrets)
    this.runtimes = new Runtimes(options.dataDir, { db: this.db })
    this.mcp = new McpHub(this.db, this.secrets, this.runtimes, () => protonSetup(this).connectorEnv())
    // A Pass-linked login in the Cofre trusts the same pass-cli Proton's setup does (after a brew upgrade, too).
    this.vault.passTrust = (secret) => protonSetup(this).passTrust(secret)
    this.media = new Media(this.db, this.providers, (model) => localStt(this, undefined, model))
    this.plugins = new Plugins(this.db, options.dataDir)
    this.previews = new LinkPreviews(join(options.dataDir, 'previews'))
    this.runtime = new Runtime(this)
    this.reflection = new Reflection(this)
    this.titles = new Titles(this)
    this.skills = new SkillService(this)
    this.agentTasks = new AgentTasks(this)
    this.broker = new Broker(this)
    this.dispatch = new Dispatcher(this)
    this.boards = new Boards(this)
    this.backups = new Backups(this.db, options.dataDir)
    this.mcp.afterPrivateChange = () => this.backups.refreshSoon()
    // The running faro.db has a damaged page: the copy of it was thrown away and the good ones kept; she hears it once.
    this.backups.onDamaged = () => {
      this.notifications.send({ agentId: null, title: say('app.copiaNoHechaTitulo'), body: say('app.copiaNoHechaCuerpo'), urgency: 'high' })
      this.activity.add(null, 'backup', say('app.copiaNoHechaLinea'))
    }
    this.financeReview = new FinanceReview(this)
    this.collaboration = new Collaboration(this)
    this.bridge.collaborationScope = (op, params) => this.collaboration.browserScope(op, params)
    this.bridge.certificateAsk = (request) => askClientCertificate(this, request)
    // Her choice of provider holds for memory search too (services/side-providers.ts).
    this.memory.remoteFor = (agentId) => !this.mainOnDevice() && !(agentId && staysOnMac(this, { agentId }))
    this.memory.embedPolicy = (model, onDevice) => embedPolicy(this, model, onDevice)
    // What she deleted on purpose does not live on in the copies (they are replaced by a fresh one), nor in a skill
    // review or curator pass that already read it (they stop).
    this.memory.afterForget = () => {
      this.db.shrinkWal()
      this.backups.refreshSoon()
      this.skills.forgotten()
      try {
        const snap = this.memory.tombstoneSnapshot()
        this.dossier.scrubByTombstones(snap, (text, o) => this.memory.tombstoned(text, o))
        this.branches.scrubByTombstones(snap, (text, o) => this.memory.tombstoned(text, o))
      } catch (e: any) {
        log.warn('dossier/branch scrub after forget:', e?.message ?? e)
      }
      // An agent proposed for what she forgot (or no longer supported by her chats) is not proposed any more.
      try {
        reconcileSuggestions(this)
      } catch (e: any) {
        log.warn('agent suggestions after a forget:', e?.message ?? e)
      }
    }
    this.memory.afterSettle = () => {
      this.db.shrinkWal()
      this.backups.refreshSoon()
    }
    // A question a forget withdrew leaves every screen at once, not at the next reconnection.
    this.memory.asksWithdrawn = (ids) => {
      for (const id of ids) announceAsk(this.db, id)
    }
    // And what it cleaned that a screen may be showing: the steps of a chat open on her iPhone, the chat's title in the
    // list, a notice (its copy on a lock screen goes too) and the Bitácora are told as they are now.
    this.memory.screensChanged = (rows) => {
      for (const seq of rows.messages ?? []) {
        const id = this.db.get<{ id: string }>('SELECT id FROM messages WHERE seq = ?', seq)?.id
        const m = id ? this.conversations.message(id) : undefined
        // A hidden one (a mark: another agent's answer, a permission's line) shows no words: there is nothing to tell,
        // and «hidden» would read on a screen as taken back, and take the mark off.
        if (m && !m.hidden) bus.publish({ type: 'message.updated', message: publicMessage(m) })
      }
      for (const id of rows.conversations ?? []) {
        const conversation = this.db.get('SELECT 1 FROM conversations WHERE id = ?', id) ? this.conversations.get(String(id)) : undefined
        if (conversation) bus.publish({ type: 'conversation.updated', conversation })
      }
      if (rows.notifications?.length) bus.publish({ type: 'notification.seen', ids: rows.notifications.map(String) })
      if (rows.activity?.length) bus.publish({ type: 'activity' })
    }
    // Forgetting reaches skills and dossier evidence too: lines or nodes citing what she forgot leave them.
    this.memory.scrubMore = (says, memoryId, content, o) => {
      const skillsScrubbed = this.skills.store.scrub(says, memoryId, content, o)
      try {
        this.dossier.scrubByEvidenceIds([memoryId])
      } catch (e: any) {
        log.warn('dossier evidence scrub after forget:', e?.message ?? e)
      }
      return skillsScrubbed
    }
    // A forget during a turn is owed to that turn: when it ends, what the agent wrote meanwhile is cleaned too, and the
    // reasoning blocks a provider needed until then go (memory/memory.ts settleTurn).
    this.memory.running = () => this.runtime.running()
    this.memory.onTurnScrub = (ids) => {
      for (const conversationId of ids) this.runtime.syncScrubbedProgress(conversationId)
    }
    this.conversations.onProgressScrubbed = (conversationId, scrubbed) => {
      this.runtime.syncScrubbedProgress(conversationId, scrubbed)
    }
    // A step waiting for her yes keeps what it will do; its card says when that still carries what she forgot.
    this.memory.pendingSteps = (carries) => this.runtime.carryForgotten(carries)
    this.unwatchForgets = bus.subscribe((e) => {
      // The bus is one per process and this listener lives from the constructor: an App whose database was closed
      // without stop() (tests open many) stops listening here instead of failing on every other App's events.
      if (!this.db.raw.isOpen) return void this.unwatchForgets?.()
      // Faro's Actual was installed, moved to another port or removed: the agents' browser hears it.
      if ((e.type as string) === 'actual.install') return this.bridge.refreshOwnOrigins()
      if (e.type !== 'run.finished' || typeof e.conversationId !== 'string') return
      try {
        this.memory.settleTurn(e.conversationId)
      } catch (err: any) {
        log.warn('forget: settling a turn failed:', err?.message ?? err)
      }
    })
    this.conversations.afterDelete = () => {
      this.db.shrinkWal()
      this.backups.refreshSoon()
    }
    // What she revoked (a rule, a phone, an agent) does not come back with a restored copy either.
    this.policy.afterDelete = () => this.backups.refreshSoon()
    // The same for what she removes from the other places: a bank, a Cofre item, a connector, a routine, a standing
    // instruction. The log of the database forgets it too, like for a conversation.
    const removed = () => {
      this.db.shrinkWal()
      this.backups.refreshSoon()
    }
    this.banking.afterDelete = removed
    this.vault.afterDelete = removed
    this.mcp.afterDelete = removed
    this.tasks.afterDelete = removed
    this.preferences.afterDelete = removed
    if (this.preferences.purgedRemoved) this.backups.refreshSoon()
    this.conversations.filesGone = removeSavedCopies
    // A browser handoff that ends: its notice goes, and «Listo, sigue» lets the agent go on (services/handoff.ts).
    wireHandoffs(this)
    this.db.onWriteFailure = (e) => this.storageTrouble(e)
    let install = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'install_id'")?.value
    if (!install) {
      install = id('faro')
      this.db.run("INSERT INTO meta (key, value) VALUES ('install_id', ?)", install)
    }
    this.installId = install
    this.noteRecovery()
  }

  private mainOnDevice(): boolean {
    const main = this.db.get<{ provider: string }>("SELECT provider FROM agents WHERE role = 'main' AND archived = 0 LIMIT 1")
    return !!main && isOnDevice(this, main.provider)
  }

  /** faro.db was damaged at startup and replaced (db.ts): she hears what was restored, and from when. */
  private noteRecovery() {
    const r = this.db.recovered
    if (!r) return
    const when = r.restoredFrom ? new Date(r.restoredFrom).toLocaleString(language().locale, { dateStyle: 'long', timeStyle: 'short' }) : null
    try {
      this.db.setSetting('backup.recovered', { ...r, at: now() })
      const late = r.restoredFrom ? this.settleRecovered(Date.parse(r.restoredFrom)) : []
      const back = r.restoredFrom ? this.backFromCopy() : { pending: [], watches: [] }
      // What the restored database does not know of her payments (limits, repeated-payment check) was read back from the damaged file.
      const paid = [r.rescued?.payments ? say('app.pagosDeLaCopia', { n: r.rescued.payments }) : '', r.rescued?.incomplete ? say('app.pagosPorRevisar') : ''].filter(Boolean).join(' ')
      const named = (titles: string[]) => {
        const shown = titles.slice(0, NAMED_BACK).map((t) => `«${t}»`)
        return titles.length > NAMED_BACK ? `${shown.join(', ')} ${say('app.yNMas', { n: titles.length - NAMED_BACK })}` : shown.join(', ')
      }
      const body = when
        ? [
            say('app.recupereDeLaCopia', { when }),
            late.length ? say('app.lasHagoComprobando', { join: named(late) }) : '',
            back.pending.length ? say('app.vuelveDeLaCopia', { join: named(back.pending) }) : '',
            back.watches.length ? say('app.vigilanciasDeLaCopia', { join: named(back.watches) }) : '',
            paid,
            r.progress && (r.progress.checks || r.progress.asks) ? say('app.progresoRecuperado', { checks: r.progress.checks, asks: r.progress.asks }) : '',
            r.progress?.incomplete ? say('app.progresoPorRevisar') : '',
          ].filter(Boolean).join(' ')
        : [say('app.empeceDeCero'), paid].filter(Boolean).join(' ')
      this.notifications.send({
        agentId: null,
        title: when ? say('app.recupereTusDatos') : say('app.empezoEnBlanco'),
        body,
        urgency: 'high',
      })
      this.activity.add(null, 'backup', when ? say('app.recupereLinea', { when }) : say('app.empeceDeCeroLinea'), { restoredFrom: r.restoredFrom })
    } catch (e: any) {
      log.warn('recovery notice:', e?.message ?? e)
    }
  }

  /** A damaged faro.db set aside is erased once a newer good copy exists; she is told with a notice. */
  purgeDamaged() {
    try {
      if (!this.backups.purgeDamaged().length) return
      this.notifications.send({ agentId: null, title: say('app.danadaBorradaTitulo'), body: say('app.danadaBorradaCuerpo') })
      this.activity.add(null, 'backup', say('app.danadaBorradaLinea'))
    } catch (e: any) {
      log.warn('damaged file purge:', e?.message ?? e)
    }
  }

  /**
   * Copies of faro.db: a fresh one shortly after start (`firstMs`), then at most one a day, looked for every hour. Each
   * is followed by the purge of a damaged file set aside that it made unnecessary.
   */
  scheduleCopies(firstMs = this.db.migrated ? 30_000 : 120_000) {
    const copies = (force = false) => void this.backups.maybeDaily(force).finally(() => this.purgeDamaged())
    const first = setTimeout(() => copies(this.db.migrated), firstMs)
    first.unref?.()
    this.timers.push(first, setInterval(() => copies(), 3_600_000))
  }

  /**
   * Upload copies past their time, and those of an incognito chat that is gone (a quit before it ended). A copy whose
   * conversation is still at work stays (uploadsInUse).
   */
  sweepUploadCopies() {
    if (!this.db.raw.isOpen) return
    dropUploadCopies(this.options.dataDir, { olderThanMs: UPLOAD_COPY_KEEP_MS, gone: (id) => !this.db.get('SELECT 1 FROM conversations WHERE id = ?', id), busy: (id) => this.uploadsInUse(id) })
  }

  /**
   * A conversation whose page may still send what was uploaded to it: a step of it waits for her (a card stays open
   * for hours), was approved and waits its turn, or runs, or a turn of it is under way.
   */
  uploadsInUse(conversationId: string): boolean {
    if (this.runtime.isRunning(conversationId)) return true
    return !!this.db.get("SELECT 1 FROM approvals WHERE conversation_id = ? AND (status = 'pending' OR step_state IN ('asked', 'queued', 'running')) LIMIT 1", conversationId)
  }

  /**
   * The copies browser_upload makes live for UPLOAD_COPY_KEEP_MS, not until the next upload or the next start: a Faro
   * that stays running (the Mac kept awake) would keep the documents she handed to a form for days. Not paused with the
   * rest of the upkeep: what this does is delete her files' copies, which she wants whatever Faro is doing.
   */
  scheduleUploadSweep(everyMs = 15 * 60_000) {
    this.timers.push(setInterval(() => this.sweepUploadCopies(), everyMs))
  }

  /**
   * A restored copy remembers the schedule as it was when it was made: what ran after that, from the damaged file,
   * would run again on the first beat (a second message, a second email). Routines whose time fell after the copy go on
   * from their next time. One-off tasks whose time fell after it run, each told to check first whether it was already
   * done (runtime.ts taskOrder), and are named in her notice. Returns their titles.
   */
  private settleRecovered(copiedAt: number): string[] {
    const late: Task[] = []
    const overdue = this.tasks.due()
    for (const task of overdue) {
      if (task.schedule.type === 'watch' || !task.nextRunAt || isWakeBrief(this, task)) continue
      if (!(Date.parse(task.nextRunAt) > copiedAt)) continue
      if (task.schedule.type === 'once') {
        late.push(task)
        continue
      }
      const next = nextRun(task.schedule)
      if (next) this.db.update('tasks', task.id, { next_run_at: next.toISOString() })
    }
    this.db.setSetting(CHECK_FIRST, late.map((t) => t.id))
    return late.map((t) => t.title)
  }

  /**
   * What the restored copy brings back as it was when it was made, and goes on at this start as after a restart, though
   * some of it may have been done after the copy: her messages and results waiting in a queue, steps she approved, tasks
   * between agents still open; and the watches, which look again from where the copy left them and may wake on what
   * was already handled. Named in her notice, never dropped.
   */
  private backFromCopy(): { pending: string[]; watches: string[] } {
    const pending = new Set<string>()
    const titled = (title: string | null | undefined) => {
      const t = title?.replace(/\s+/g, ' ').trim()
      if (t) pending.add(t)
    }
    try {
      const left = this.runtime.leftover()
      for (const row of left.rows) {
        // An approved step's own title is named below.
        if (row.kind === 'approved') continue
        const routine = row.kind === 'scheduled' && row.routineId ? this.db.get<{ title: string }>('SELECT title FROM tasks WHERE id = ?', row.routineId)?.title : undefined
        titled(routine ?? this.db.get<{ title: string | null }>('SELECT title FROM conversations WHERE id = ?', row.conversationId)?.title ?? say('app.unaConversacion'))
      }
      for (const step of left.steps) if (step.status === 'approved') titled(step.title)
      for (const task of this.db.all<{ title: string }>("SELECT title FROM agent_tasks WHERE state IN ('submitted','working','input-required') ORDER BY created_at")) titled(task.title)
      for (const check of this.db.all<{ reason: string }>("SELECT reason FROM checks WHERE status IN ('pending','running') ORDER BY due_at")) titled(check.reason)
      for (const ask of this.db.all<{ question: string }>("SELECT question FROM asks WHERE status = 'open' ORDER BY created_at")) titled(ask.question)
    } catch (e: any) {
      log.warn('recovery notice, what comes back:', e?.message ?? e)
    }
    const watches = this.tasks.list().filter((t) => t.enabled && t.schedule.type === 'watch').map((t) => t.title)
    return { pending: [...pending], watches }
  }

  /**
   * The disk refused a write (full or failing). One calm notice at most every 30 minutes, sent live (it cannot be
   * stored); what was being done retries on its own (runtime, approvals).
   */
  private storageTrouble(e: Error) {
    if (Date.now() - this.storageNoticeAt < 30 * 60_000) return
    this.storageNoticeAt = Date.now()
    log.warn('storage:', e.message)
    const full = /full|lleno/i.test(e.message)
    const title = say(full ? 'app.discoLlenoTitulo' : 'app.discoErrorTitulo')
    const body = say(full ? 'app.discoLlenoCuerpo' : 'app.discoErrorCuerpo')
    bus.publish({
      type: 'notification',
      notification: { id: id('ntf'), agentId: null, title, body, preview: body, urgency: 'high', conversationId: null, read: false, seen: false, alert: true, kind: 'notice', nivel: null, why: null, thread: 'storage', replacedBy: null, held: null, createdAt: now() },
    })
  }

  /**
   * The Mac slept (services/sleep.ts): routines that came due meanwhile run once now (each one's next run is counted
   * from now: no burst), and she hears that they ran late and why.
   */
  private wokeUp(slept: Sleep) {
    const minutes = Math.round((slept.to - slept.from) / 60_000)
    log.info(`woke up after ~${minutes} min asleep`)
    try {
      this.db.setSetting('system.lastSleep', { from: new Date(slept.from).toISOString(), to: new Date(slept.to).toISOString() })
      // (A watch only looks again now: nothing of it was «not done».)
      const late = this.tasks.due().filter((t) => t.schedule.type !== 'watch' && t.nextRunAt && Date.parse(t.nextRunAt) >= slept.from - 60_000 && !isWakeBrief(this, t))
      if (!late.length || minutes < 10) return
      const at = (ms: number) => new Date(ms).toLocaleTimeString(language().locale, { hour: '2-digit', minute: '2-digit' })
      this.notifications.send({
        agentId: null,
        title: say('app.tuMacEstuvoDormida'),
        body: say('app.entreLasAtYLasAt2NoPudeHacer', { at: at(slept.from), at2: at(slept.to), join: late.map((t) => `«${t.title}»`).join(', ') }),
        urgency: 'low',
      })
    } catch (e: any) {
      log.warn('wake notice:', e?.message ?? e)
    }
  }

  /**
   * What embeds her memories now (memory/embeddings.ts resolveEmbedder): her main agent's provider, the Mac's model she
   * turned on, or nothing. Kept five minutes, and never past a change of the main agent's provider, of its setup (a key,
   * an address, «En pausa» or on again) or of the Mac's model (turned on or off, ready, failed): her memories go to the
   * one she has now.
   */
  async memoryEmbedder(): Promise<Embedder | undefined> {
    const main = mainProvider(this.db)
    const setup = main ? this.providers.setup(main) : 0
    const local = localEmbeddings(this)
    const mac = local.key()
    const kept = this.embedder
    if (kept && kept.main === main && kept.setup === setup && kept.mac === mac && Date.now() - kept.at < 300_000) return kept.value
    const value = await resolveEmbedder(this.providers, main, local.choice()).catch(() => undefined)
    this.embedder = { at: Date.now(), value, main, setup, mac }
    return value
  }

  /** The model of the embedder the app keeps now, if any (without choosing again): what Ajustes says is in use. */
  embedderModel(): string | undefined {
    return this.embedder?.value?.model
  }

  /** Providers whose key is in the environment but not yet in the Keychain get configured once. */
  async importKeysFromEnv() {
    for (const [provider, env] of Object.entries(ENV_KEYS)) {
      const key = process.env[env]
      const status = this.providers.list().find((p) => p.id === provider)
      if (key && status && !status.configured) {
        await this.providers.configure(provider, { apiKey: key, enabled: true })
        log.info(`configured ${provider} from ${env}`)
      }
    }
  }

  seed() {
    // New capabilities reach the main agent of existing installs once.
    if (!this.db.setting('upgrade.groups.v2', false)) {
      for (const a of this.agents.list()) if (a.role === 'main') this.agents.update(a.id, { tools: [...new Set([...a.tools, 'images', 'plugins'])] as Agent['tools'] })
      this.db.setSetting('upgrade.groups.v2', true)
    }
    // Apple apps (Mail, Contacts, Notes, Shortcuts, reading Messages) reach the existing main agent once.
    if (!this.db.setting('upgrade.groups.v3', false)) {
      for (const a of this.agents.list()) if (a.role === 'main') this.agents.update(a.id, { tools: [...new Set([...a.tools, 'mail', 'contacts', 'notes', 'shortcuts', 'messages'])] as Agent['tools'] })
      this.db.setSetting('upgrade.groups.v3', true)
    }
    // Charts, tables and slide decks in the chat reach the existing main agent once.
    if (!this.db.setting('upgrade.groups.v4', false)) {
      for (const a of this.agents.list()) if (a.role === 'main') this.agents.update(a.id, { tools: [...new Set([...a.tools, 'visuals'])] as Agent['tools'] })
      this.db.setSetting('upgrade.groups.v4', true)
    }
    // Shopping shows what it finds as cards and the agenda draws her week: their agents already made get it once.
    if (!this.db.setting('upgrade.groups.v5', false)) {
      for (const a of this.agents.list()) if (['shopping', 'agenda'].includes(templateOf(a) ?? '')) this.agents.update(a.id, { tools: [...new Set([...a.tools, 'visuals'])] as Agent['tools'] })
      this.db.setSetting('upgrade.groups.v5', true)
    }
    // The morning brief now publishes a structured brief for Hoy instead of a loose notification.
    if (!this.db.setting('upgrade.brief.v1', false)) {
      const briefTask = this.db.setting<string | null>('morningBrief.taskId', null)
      if (briefTask && this.tasks.list().some((t) => t.id === briefTask)) this.tasks.update(briefTask, { instructions: MORNING_BRIEF })
      this.db.setSetting('upgrade.brief.v1', true)
    }
    // Proactivity v2: the brief goes out when she wakes up, not at a fixed hour. The default 08:00 one becomes «al
    // despertar» (08:00 stays its net until her rhythm is learned); a time she picked herself stays fixed.
    if (!this.db.setting('upgrade.brief.v2', false)) {
      const briefTask = this.db.setting<string | null>('morningBrief.taskId', null)
      const task = briefTask ? this.tasks.list().find((t) => t.id === briefTask) : undefined
      if (task) {
        const fixed = task.schedule.type === 'daily' && task.schedule.time !== '08:00'
        this.db.setSetting('morningBrief.mode', fixed ? 'fixed' : 'wake')
        this.tasks.update(task.id, { instructions: MORNING_BRIEF })
      }
      this.db.setSetting('upgrade.brief.v2', true)
    }
    // What she must decide reaches her as a question with buttons in the morning notice, not as a line of text
    // (docs/profundidad/02-proactividad.md A6): the brief's instructions say so once.
    if (!this.db.setting('upgrade.brief.v3', false)) {
      const briefTask = this.db.setting<string | null>('morningBrief.taskId', null)
      if (briefTask && this.tasks.list().some((t) => t.id === briefTask)) this.tasks.update(briefTask, { instructions: MORNING_BRIEF })
      this.db.setSetting('upgrade.brief.v3', true)
    }
    // The brief's last message is written to her: it is what she reads when she opens it from the Bitácora.
    if (!this.db.setting('upgrade.brief.v4', false)) {
      const briefTask = this.db.setting<string | null>('morningBrief.taskId', null)
      if (briefTask && this.tasks.list().some((t) => t.id === briefTask)) this.tasks.update(briefTask, { instructions: MORNING_BRIEF })
      this.db.setSetting('upgrade.brief.v4', true)
    }
    // The «enséñamelo antes» lock is gone: what it left written in her chats no longer tells the agent to stop.
    if (!this.db.setting('upgrade.lockGone', false)) {
      unwriteLock(this.db)
      this.db.setSetting('upgrade.lockGone', true)
    }
    // The profile speaks to the person under «Sobre ti»: an older third-person one is rewritten once.
    migrateProfileVoice(this)
    // Every memory has a scope (Compartido · Solo de un agente · Sensible): existing ones are classified once.
    migrateMemoryScopes(this)
    // Her bank data follows what read it, not the agent: the old mark per agent becomes marks on what holds it, and
    // what the word list once let go is marked again by where it was written.
    migrateBankExposure(this)
    // The corrective one runs once on her real data and nothing ever unmarks: it waits until its dry run has been read
    // on a copy of her database (migrateBankProvenance(app, { dryRun: true })) and the setting says it may go
    // (banking.provenanceReady). Its last review (23 Nov) left one over-mark open, which is why it waits.
    if (this.db.setting<boolean>('banking.provenanceReady', false) || process.env.FARO_BANK_PROVENANCE === '1') migrateBankProvenance(this)
    migrateMemoryOrganization(this)
    // The team thinks with the main agent's model (agents.ts teamFollowsMain): a team that drifted is put right.
    this.agents.teamFollowsMain()
    if (this.agents.list().length) {
      migrateSoloFaro(this)
      const main = this.agents.main()
      if (main) this.branches.ensureTrunk(main.id)
      return
    }
    const configured = this.providers.defaultChoice()
    const choice = configured ?? { provider: 'deepseek', model: 'deepseek-flash' }
    const agent = this.agents.create({ template: 'main', role: 'main', ...choice })
    this.branches.ensureTrunk(agent.id)
    // Without a model this is a fresh install: the Mac's first run greets by name with its "first look" turn.
    if (configured) this.introduce(agent)
    log.info(`created main agent on ${choice.provider}/${choice.model}`)
  }

  /**
   * A new agent greets the person in its own words, so the first screen is a conversation, not a form. The chat is
   * named for meeting it («Conoce a Rumbo»), in her language: never by its hello, whose Markdown is not a title.
   */
  introduce(agent: Agent) {
    const conversation = this.conversations.current(agent.id)
    // One hello only: never on top of the first-look greeting or an earlier introduction.
    if (this.conversations.messages(conversation.id, { includeHidden: true }).some((m) => m.role === 'assistant' && m.source !== 'error')) return
    const name = this.db.setting('user.name', '')
    const text = agent.role === 'main'
      ? say(name ? 'app.saludoConNombre' : 'app.saludoSinNombre', { name, agent: agent.name })
      : say(name ? 'app.saludoEquipoConNombre' : 'app.saludoEquipo', { name, agent: agent.name, tagline: lowerFirst(agent.tagline) })
    if (!conversation.title) this.conversations.update(conversation.id, { title: say('app.conoceA', { agent: agent.name }) })
    this.conversations.add(conversation.id, { role: 'assistant', content: text, source: 'intro', provider: agent.provider, model: agent.model })
  }

  /**
   * Daily morning brief as a routine of the main agent (on by default, editable in Ajustes). «wake»: it runs when she
   * wakes up (services/vigia.ts) and its clock is only the net, her usual waking time + 30 min; «fixed»: at `time`.
   * Without a mode the current one stays, unless a different time is given (she picked one: fixed).
   */
  setMorningBrief(on: boolean, time?: string, mode?: 'wake' | 'fixed') {
    const main = this.agents.main()
    if (!main) return
    const existing = this.db.setting<string | null>('morningBrief.taskId', null)
    let task = existing ? this.tasks.list().find((t) => t.id === existing) : undefined
    const current = task?.schedule.type === 'daily' ? task.schedule.time : undefined
    const chosen = mode ?? (task && time && current && time !== current ? 'fixed' : briefMode(this.db))
    this.db.setSetting('morningBrief.mode', chosen)
    const at = chosen === 'wake' ? rhythm(this.db).netAt : (time ?? current ?? '08:00')
    if (!task && on) {
      task = this.tasks.create({ agentId: main.id, title: 'Resumen de la mañana', instructions: MORNING_BRIEF, schedule: { type: 'daily', time: at }, createdBy: 'user' })
      this.db.setSetting('morningBrief.taskId', task.id)
    } else if (task) this.tasks.update(task.id, { enabled: on, schedule: { type: 'daily', time: at }, instructions: MORNING_BRIEF })
  }

  /**
   * What a restart cut, in this order: what the previous process left in the conversation queues is read before
   * delivering results at this start writes rows of its own (A003, A016); then delegated work recovers, a forget's
   * cut turn settles and the conversation queues run.
   */
  recoverCut() {
    const left = this.runtime.leftover()
    // Screenshots that showed a key, kept out by a turn the restart cut before it ended: they go before anything runs.
    try {
      this.conversations.sweepLeftKeyCaptures()
    } catch (err: any) {
      log.warn('key captures: the sweep at start failed:', err?.message ?? err)
    }
    // Delegated work cut by a restart: what had not acted yet resumes; what had is uncertain, never re-run.
    this.collaboration.recover()
    this.dispatch.recover()
    // Reasoning a forget left to a turn that a restart cut: it goes now.
    try {
      this.memory.settleTurn()
    } catch (err: any) {
      log.warn('forget: settling cut turns failed:', err?.message ?? err)
    }
    // Conversation queues cut by a restart: queued messages and approved steps run; cut turns say so (runtime.ts).
    this.runtime.recover(left)
  }

  async start() {
    try {
      if (process.env.FARO_IMPORT_ENV_KEYS === '1') await this.importKeysFromEnv()
      this.seed()
      // Answers the person waited for and connections to sign in to become notices on every device.
      this.unwatchNotices ??= watchNotices(this)
      // Her messages and approvals count as presence; checks cut by a restart go back to pending.
      this.unwatchPresence ??= watchPresence(this)
      // A check that follows a source (the internal calendar) runs when that source changes, not on the clock.
      this.unwatchCheckSources ??= watchCheckSources(this)
      initProactive(this)
      // Her chats get their short titles from now on (a Faro that is only built, as in a test, gives none by itself).
      this.titles.start()
      // Recovery finishes before any heartbeat can run a task from an unsettled queue.
      endIncognito(this, { all: true })
      this.sweepUploadCopies()
      this.recoverCut()
      recoverVaultEditContinuations(this)
      recoverVaultCreateContinuations(this)
      void this.mcp.connectAll()
      // Copy Apple appointments into Faro while this Mac is awake, without prompting or writing to Apple.
      const calendar = internalCalendar(this)
      void calendar.warmApple().catch(() => undefined)
      this.timers.push(setInterval(() => void calendar.warmApple().catch(() => undefined), 5 * 60_000))
      // Heartbeat: due tasks every 20 s; memory upkeep every 5 min.
      this.timers.push(setInterval(() => this.tick(), 20_000))
      this.timers.push(
        setInterval(() => {
          // Link previews and article bodies past their week go even when nothing new is kept (no model is called).
          this.sweepPreviews()
          if (this.runtime.isPaused()) return // "Pausar Faro": no background model calls either.
          void this.memory.embedPending().catch(() => undefined)
          void this.memoryEmbedder().then((e) => Promise.all([this.dossier.embedPending(e), this.branches.embedPending(e)])).catch(() => undefined)
          void this.reflection.sweep().catch(() => undefined)
          void this.reflection.maybeConsolidate().catch(() => undefined)
          // Skills: a review still owed with nothing scheduled (a sleep, a pause) is scheduled again; and the weekly
          // tidy-up while she is away (archive the unused, merge duplicates).
          this.skills.sweep()
          void this.skills.maybeCurate().catch(() => undefined)
        }, 5 * 60_000),
      )
      // Kept with the other timers, so stop() clears it too: fired after a quick stop it would read a closed database.
      this.timers.push(
        setTimeout(() => {
          if (!this.db.raw.isOpen || this.runtime.isPaused()) return // Started paused: the upkeep waits for the person too.
          void this.memory.embedPending().catch(() => undefined)
          void this.memoryEmbedder().then((e) => Promise.all([this.dossier.embedPending(e), this.branches.embedPending(e)])).catch(() => undefined)
          void this.reflection.sweep().catch(() => undefined)
          // Reviews owed when Faro closed (the minute's timer lives in memory) are scheduled again.
          this.skills.sweep()
        }, 10_000),
      )
      // Periodic SQLite hygiene: prune expired nonces, old delivery/run/activity logs, and refresh query planner stats.
      this.timers.push(setInterval(() => this.pruneRetention(), 6 * 3600_000))
      this.timers.push(setTimeout(() => this.pruneRetention(), 60_000))
      this.scheduleUploadSweep()
      // Images nothing refers to any more (an older version, or a crash between saving and storing): after 'ready',
      // with the other timers (stop() clears it), so a large media folder never delays opening Faro.
      this.timers.push(
        setTimeout(() => {
          if (!this.db.raw.isOpen) return
          try {
            this.sweepMedia()
          } catch (err: any) {
            log.warn('media sweep failed:', err?.message ?? err)
          }
          this.sweepPreviews()
        }, 15_000),
      )
      this.financeReview.tick()
      // Search by meaning on this Mac: she said yes and Faro closed while its model came down, so it comes down again;
      // when it is already here and in use, its worker warms in the background so her first question does not wait.
      try {
        localEmbeddings(this).resume()
        void this.memory.warm().catch(() => undefined)
      } catch (err: any) {
        log.warn('search by meaning on the Mac:', err?.message ?? err)
      }
      // Copies of faro.db: one owed for something she deleted before the last quit is made first; a fresh one shortly
      // after migrations, then at most one a day.
      this.backups.resumeOwed()
      this.scheduleCopies()
      // Actual Budget installed from Faro starts with Faro (or its cut install resumes).
      if (!this.banking.enabled()) void actualInstaller(this).boot().catch(() => undefined)
      this.tick()
    } catch (error) {
      // A failed boot never leaves its background work running against half-recovered state.
      await this.stop().catch(() => undefined)
      throw error
    }
  }

  /** Periodic SQLite hygiene: keeps operational log tables bounded and query planner stats fresh. */
  private pruneRetention() {
    if (!this.db.raw.isOpen) return
    try {
      const tsNow = now()
      const d30 = new Date(Date.now() - 30 * 86_400_000).toISOString()
      const d90 = new Date(Date.now() - 90 * 86_400_000).toISOString()
      const d180 = new Date(Date.now() - 180 * 86_400_000).toISOString()
      this.db.run('DELETE FROM nonces WHERE expires_at < ?', tsNow)
      try { this.db.run('DELETE FROM notice_deliveries WHERE sent_at < ?', d30) } catch {}
      try { this.db.run("DELETE FROM background_runs WHERE started_at < ? AND status != 'running'", d90) } catch {}
      try { this.db.run('DELETE FROM activity WHERE created_at < ?', d180) } catch {}
      this.db.raw.exec('PRAGMA optimize')
    } catch (err: any) {
      log.warn('sqlite retention cleanup failed:', err?.message ?? err)
    }
  }

  /** Files nothing refers to: deleted, unless this start restored an older copy of faro.db (the damaged one still refers to them). */
  sweepMedia(olderThanMs?: number): number {
    return this.conversations.sweepMedia(olderThanMs, this.db.recovered?.damagedAt)
  }

  /** Link previews and the article bodies kept with them, past their week: gone. A file it cannot remove waits for the next sweep. */
  private sweepPreviews() {
    try {
      this.previews.sweep()
    } catch (err: any) {
      log.warn('preview sweep failed:', err?.message ?? err)
    }
  }

  private tick() {
    // A sleep just ended (timers stopped, the wall clock did not): approvals expire by their stored time below.
    const slept = sleepClock.check()
    if (slept) this.wokeUp(slept)
    // A Mac that changed time zone: quiet hours and daily routines follow it (services/zone.ts).
    try {
      followZone(this.db, this.tasks)
    } catch (e: any) {
      log.warn('time zone:', e?.message ?? e)
    }
    this.approvals.expireDue()
    this.runtime.pruneExpired()
    this.challenge.expireDue()
    this.banking.tick()
    this.financeReview.tick()
    // What a full disk refused earlier (approval outcomes, routines' next runs) is written now if it can be.
    this.approvals.retryWrites()
    this.runtime.settle()
    // An incognito chat nobody used for hours has ended.
    endIncognito(this, { idleMs: INCOGNITO_IDLE_MS })
    // Skip idle multi-agent dispatch polling in Solo Faro (single main agent).
    if (this.agents.list().length > 1) this.dispatch.tick()
    void sweepStaleHandoffs(this).catch((e) => log.warn('handoff sweep failed:', e?.message ?? e))
    void passExpiryNotice(this).catch(() => undefined)
    // Unanswered proposals whose moment passed leave Hoy.
    expireProposals(this)
    // Waking up, due checks, the vigía and questions that expired (services/vigia.ts).
    void proactiveTick(this).catch((e) => log.warn('proactive tick failed:', e?.message ?? e))
    // Everything written down as a task: what is due runs, and what waits for a change looks (services/agenda.ts).
    agendaTick(this)
  }

  /**
   * A task runs now (its hour came, or its look found something new: `news`). One run of it at a time. `resume`: a
   * run a restart cut between two of its rounds goes on where it was (agents/runtime.ts recover).
   */
  runTaskNow(task: Task, news?: TaskNews, resume?: RoutineResume) {
    if (this.runningTasks.has(task.id)) return
    this.runningTasks.set(task.id, Date.now())
    // A run that fails before it starts (a throw, not a rejection) must not leave the task «running» until a restart.
    let run: Promise<unknown>
    try {
      run = this.runtime.runTask(task, news, resume)
    } catch (err: any) {
      this.runningTasks.delete(task.id)
      log.warn(`task ${task.id} did not start:`, err?.message ?? err)
      return
    }
    void run.catch(() => undefined).finally(() => this.runningTasks.delete(task.id))
  }

  /** Since when a routine has been under way (launched and not finished), if it is: what is being done is not done again. */
  runningSince(taskId: string): number | undefined {
    return this.runningTasks.get(taskId)
  }

  async stop() {
    for (const t of this.timers) clearInterval(t)
    this.timers.length = 0
    // The Mac's search-by-meaning worker, and a download of its model, end with Faro.
    stopLocalEmbeddings(this)
    stopLocalStt(this)
    this.profiles.stop()
    this.skills.stop()
    this.titles.stop(true)
    // A copy being made is waited for (a moment) before the database closes: it ends scrubbed, or is cut and removed.
    const backupsStopped = this.backups.stop()
    this.unwatchNotices?.()
    this.unwatchPresence?.()
    this.unwatchCheckSources?.()
    this.financeReview.stop()
    this.collaboration.stop()
    this.runtime.stopAll()
    // What a terminal command runs in the foreground does not outlive Faro; what it left in the background does.
    await killShellGroups()
    // A moment for the cut turns to say so in their conversations (what stays queued is on disk already).
    for (let i = 0; i < 20 && this.runtime.running().length; i++) await sleep(50)
    await this.mcp.closeAll()
    await this.banking.stop()
    await actualInstaller(this).shutdown().catch(() => undefined)
    // The cut turns have ended (and settled what a forget owed them).
    this.unwatchForgets?.()
    await backupsStopped
    // Notices still on their way to a phone end here, before the database they write to closes (services/push.ts).
    await stopPushService(this)
    this.db.close()
  }
}
