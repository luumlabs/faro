import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { loadAsks, pendingNow } from '../api/asks.ts'
import { heldWhy } from '../api/browser-control.ts'
import { protectsConversation } from '../api/ask-policy.ts'
import { runningOnTrunk, trunkIds, trunkSeen } from '../components/chat/trunk.ts'
import { showingConversation } from '../api/notifications.ts'
import { haptic, mobileLayout, platform } from '../api/platform.ts'
import { ApiError } from '../api/client.ts'
import { keepUnsent } from '../api/drafts.ts'
import { api, consumeComposerFocus, dropLocal, getState, loadEarlier, loadMessages, rememberUnsent, sendCode, sendMessage, sendRoutedMessage, setTaskProgress, takeComposerText, takeRequest, takeSay, unsentPayload, useStore, type Agent, type BranchSendOptions, type TaskChoice } from '../api/store.ts'
import { speak, stopSpeaking } from '../api/voice.ts'
import { Lighthouse } from '../art/Lighthouse.tsx'
import { SkyBirds } from '../art/SkyBirds.tsx'
import { Wash } from '../art/Wash.tsx'
import { ControlArt } from '../art/ControlArt.tsx'
import { Composer, type ComposerHandle, type Outgoing } from '../chat/Composer.tsx'
import { ModelUsage } from '../chat/ModelUsage.tsx'
import { Needs } from '../chat/Needs.tsx'
import { FollowContext, useFollowEnd } from '../chat/follow.ts'
import { HeldControlBar } from '../chat/Handoff.tsx'
import { GuestDesktopButton } from '../chat/GuestDesktop.tsx'
import { clearPicks } from '../chat/picks.ts'
import { ReaderHost } from '../chat/Reader.tsx'
import { Sessions, type Conversation } from '../chat/Sessions.tsx'
import { useTrunk } from '../chat/useTrunk.ts'
import { Thread } from '../chat/Thread.tsx'
import { Tray, TrayContext, type TrayActions } from '../chat/Tray.tsx'
import { pendingHandoff } from '../components/chat/steps.ts'
import { readStretch, threadRows } from '../components/chat/thread.ts'
import { loginComplete, loginPrefill, saveProblem, type LoginPrefill } from '../components/chat/vault-create.ts'
import { returnBrowser, returnMac } from '../components/chat/live.ts'
import { isMark, type ChatMessage } from '../components/chat/turn.ts'
import { locale, t, type Key } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { TopSlot } from '../ui/TopSlots.tsx'
import { providerKeyIn } from '../../../shared/provider-key.ts'
import { privateAsWritten } from '../../../shared/as-written.ts'
import { isOneTimeCodeText, isVaultSecretText } from '../../../shared/vault-chat.ts'
import { codeInChat } from '../../../shared/code-given.ts'

/** Why her login was not saved, by what the server answered; the private form opens right after, in any case. */
const NOT_SAVED = { missing: 'chat.secretoFalta', changed: 'chat.secretoAhoraNo', failed: 'chat.noPudeGuardarlo', unproven: 'chat.cuentaSinFaceId' } as const

/*
 * Faro: one conversation. What she says goes on the right, on sunk paper; what Faro says is text on the paper;
 * what it does meanwhile is one calm line that opens. Above, its name: behind it, with whom she talks and in which
 * session. Below, the field.
 *
 * This file holds which conversation is on screen and what leaves it (a message, a stop, a retry). The thread is
 * chat/Thread.tsx, the field chat/Composer.tsx, the sheet chat/Sessions.tsx; what each row means is decided in
 * components/chat/ (pure, tested).
 */

const MOBILE_CHAT_KEY = 'faro.mobile.chat'

function readSessionChat(): { agentId: string; conversation: Conversation; focused?: boolean } | null {
  if (platform !== 'mobile' || typeof sessionStorage === 'undefined') return null
  try {
    const parsed = JSON.parse(sessionStorage.getItem(MOBILE_CHAT_KEY) ?? 'null')
    if (parsed && typeof parsed.agentId === 'string' && parsed.conversation && typeof parsed.conversation.id === 'string' && !parsed.conversation.incognito) {
      return parsed
    }
  } catch {}
  return null
}

function saveSessionChat(next: { agentId: string; conversation: Conversation; focused?: boolean } | null) {
  if (platform !== 'mobile' || typeof sessionStorage === 'undefined') return
  try {
    if (!next || next.conversation.incognito) sessionStorage.removeItem(MOBILE_CHAT_KEY)
    else sessionStorage.setItem(MOBILE_CHAT_KEY, JSON.stringify(next))
  } catch {}
}

/** Where she was, for as long as the page (or iOS WebView session) lives: coming back returns to the same conversation. */
let remembered: { agentId: string; conversation: Conversation; focused?: boolean } | null = readSessionChat()

/**
 * What she reads when a request failed: the server's own sentence (already in her language), else this screen's —
 * never what the browser says of a request that did not get through («Load failed», «The operation was aborted.»).
 */
const failedWords = (e: unknown, fallback: Key) => (e instanceof ApiError && e.message ? e.message : t(fallback))

/** Conversations whose last message she spoke: their answer is read aloud when it is done (if she wants that). */
const spokenTo = new Set<string>()

/**
 * Her message, held while the private form it opened is open (or the line under a whole login the Cofre took), for
 * «Enviar tal cual»: in this view's memory only, never in a draft, storage or the outbox, and dropped when the form goes.
 */
interface Held {
  payload: Outgoing
  spoken: boolean
  /** The key her words already went to the Cofre with: sent again under it, a Mac that still reads them as a password keeps nothing twice. */
  requestId?: string
}

/** A login she began to give while talking: its private form, or the line under a whole one the Cofre took (`saved`). */
interface Login {
  key: number
  prefill: LoginPrefill
  requestId?: string
  held?: Held
  saved?: boolean
}

const IDEAS = ['chat.idea1', 'chat.idea2', 'chat.idea3'] as const

/** The agent a conversation opens with when nothing says otherwise. */
const mainOf = (list: Agent[]) => list.find((a) => a.role === 'main') ?? list[0]

export function Faro({ selected = true, reconnecting = false }: { selected?: boolean; reconnecting?: boolean }) {
  const active = selected && !reconnecting
  const agents = useStore((s) => s.agents)
  const name = useStore((s) => String(s.settings?.userName ?? '').trim())
  const [agentId, setAgentId] = useState(() => remembered?.agentId ?? mainOf(agents)?.id ?? '')
  // Coming back, what she left is on screen at once (its messages are still in the store) while it is read again.
  const [conversation, setConversation] = useState<Conversation | null>(() => remembered?.conversation ?? null)
  const [focused, setFocused] = useState(remembered?.focused === true)
  const [problem, setProblem] = useState('')
  const [sheet, setSheet] = useState(false)
  const [taskReceipt, setTaskReceipt] = useState<{ agent: string; conversationId: string; title: string; created: boolean; redirect?: 'moved' | 'already-received' } | null>(null)
  const [taskChoice, setTaskChoice] = useState<(TaskChoice & { origin: string; text: string }) | null>(null)
  const pickedTask = useRef<{ id: string; requestId: string; origin: string; text: string } | null>(null)
  const lastSend = useRef(0)
  // A login she began to give while talking: its private form in the thread (a site and an address are kept here to
  // write them again, never the secret; and, while it is open, her message as she wrote it, for «Enviar tal cual»).
  const [login, setLogin] = useState<Login | null>(null)
  const loginNow = useRef(login)
  loginNow.current = login
  const agent = agents.find((a) => a.id === agentId) ?? mainOf(agents)
  const agentRef = useRef(agent)
  agentRef.current = agent
  const convAgentRef = useRef(conversation?.agentId)
  convAgentRef.current = conversation?.agentId
  const id = conversation?.id
  const treeChat = agent?.role === 'main' && !!conversation && !conversation.incognito && (!conversation.kind || conversation.kind === 'chat')
  const unified = treeChat && !focused
  const trunk = useTrunk(unified, id ?? '', active)
  const scopeId = unified ? `trunk:${agentId}` : id
  const shownId = useRef(id)
  shownId.current = id
  // In the trunk, what waits for her and what works is any of its branches', not only the one this screen last sent to.
  const onTrunk = useMemo(() => (unified ? trunkIds(trunk.page, trunk.groups, id) : undefined), [unified, trunk.page, trunk.groups, id])
  // What she saw last there: the Mac decides from it which branch she answers (memory/branch-router.ts trunkContext).
  const seen = useRef<number | undefined>(undefined)
  seen.current = unified ? trunkSeen(trunk.groups) : undefined
  const loaded = useStore((s) => (id ? !!s.messages[id] : false))
  const running = useStore((s) => (id ? id in s.running : false))
  // Nothing said yet and nothing waiting on her here: the lighthouse and three ways to begin.
  const blank = useStore((s) => {
    if (!id || !s.messages[id]) return false
    if (id in s.running || s.messages[id]!.some((m) => !m.hidden || isMark(m))) return false
    return !s.approvals.some((a) => a.conversationId === id) && !s.asks.some((a) => a.conversationId === id && pendingNow(a)) && !pendingHandoff(s, id) && !s.codes[id]
  })
  const readable = loaded || (unified && !!trunk.page)
  const empty = blank && !login && !(unified && trunk.groups?.some(g => g.rows.length))
  // A question that takes only its buttons is open here (in the trunk, in any of its branches): nothing can be written
  // until it is answered, as the Mac would refuse it.
  const locked = useStore((s) => onTrunk
    ? s.asks.some((a) => [a.conversationId, a.originConversationId].some((c) => !!c && onTrunk.has(c) && protectsConversation(a, c)))
    : id ? s.asks.some((a) => protectsConversation(a, id)) : false)
  // The turn «Detener» stops: this conversation's, or in the trunk the one at work lowest on it.
  const working = useStore((s) => (onTrunk ? runningOnTrunk(trunk.groups, onTrunk, s.running) : id && id in s.running ? id : undefined))
  const workingNow = useRef(working)
  workingNow.current = working
  const version = useStore((s) => s.versions.conversation ?? 0)
  // A new connection: whatever happened while it was away (a Mac restart ends the incognito chats) is read again.
  const epoch = useStore((s) => s.connectionEpoch)
  const online = useStore((s) => s.conn === 'online')
  const guestDesktop = useStore(s => s.guestDesktop)

  const chatEl = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const tail = useRef<HTMLDivElement>(null)
  const who = useRef<HTMLButtonElement>(null)
  const composer = useRef<ComposerHandle>(null)
  const { atEnd, follow, onScroll, herInput } = useFollowEnd({ scroller, content, tail, hold: running, resetKey: `${scopeId ?? ''}:${readable}:${empty}` })

  // ── What came before the first page ──

  const branchMore = useStore((s) => (id ? !!s.reach[id]?.more : false))
  const more = unified && trunk.page ? trunk.page.hasMore : branchMore
  const [fetching, setFetching] = useState(false)
  /** How far from the end she was when she asked: the rows she was reading stay where they are when the earlier ones come in above. */
  const fromEnd = useRef<number | null>(null)
  const branchFirst = useStore((s) => (id ? s.messages[id]?.[0]?.id : undefined))
  const firstId = unified && trunk.page ? trunk.page.messages[0]?.id : branchFirst
  const earlier = async () => {
    const el = scroller.current
    if (!id || !el || fetching) return
    follow.letGo()
    fromEnd.current = el.scrollHeight - el.scrollTop
    setFetching(true)
    try {
      if (unified && trunk.page) await trunk.earlier()
      else await loadEarlier(id)
    } catch {
      fromEnd.current = null
    } finally {
      setFetching(false)
    }
  }
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || fromEnd.current === null) return
    el.scrollTop = el.scrollHeight - fromEnd.current
    fromEnd.current = null
  }, [firstId])
  // Nothing came (there was nothing before), or she went to another conversation meanwhile: no place is owed.
  useEffect(() => {
    if (!fetching) fromEnd.current = null
  }, [fetching, id])

  // ── Which conversation ──

  const attempt = useRef(0)
  const knownTrunk = useRef<{ agent: string; id: string; client: ReturnType<typeof api> } | null>(null)
  useEffect(() => {
    if (unified && trunk.page?.trunkId) knownTrunk.current = { agent: agentId, id: trunk.page.trunkId, client: api() }
  }, [unified, trunk.page?.trunkId, agentId])
  /** The conversation the last opening asked for: «Reintentar» asks for that one again, not for the agent's current. */
  const asked = useRef<string | undefined>(undefined)
  const open = useCallback(async (toAgent: string, conversationId?: string, focus = !!conversationId) => {
    const mine = ++attempt.current
    setTaskChoice(null)
    pickedTask.current = null
    asked.current = conversationId
    setProblem('')
    setSheet(false)
    setFocused(focus)
    setAgentId(toAgent)
    setConversation((c) => (conversationId && c?.id === conversationId ? c : null))
    try {
      let found: Conversation | undefined
      // A conversation that is gone (deleted on the other device: the server says 404) falls back to the agent's
      // current one. Any other failure (a timeout, no network, a 500) is not «gone»: it says so, and «Reintentar» asks again.
      if (conversationId)
        found = await api()
          .get<Conversation>(`/api/conversations/${conversationId}`)
          .catch((e) => {
            if (e instanceof ApiError && e.status === 404) return undefined
            throw e
          })
      let keepFocus = focus && !!found && !found.isTrunk
      const olderChat = found?.kind === 'chat' && found.isTrunk === undefined && keepFocus
      if ((!found || olderChat) && getState().agents.some(a => a.id === toAgent && a.role === 'main')) {
        const client = api()
        const cached = knownTrunk.current
        let trunkId = cached?.agent === toAgent && cached.client === client ? cached.id : undefined
        if (!trunkId) {
          try {
            trunkId = (await client.get<{ trunkId?: string }>('/api/branches'))?.trunkId
          } catch (error) {
            if (!(error instanceof ApiError && error.status === 404)) throw error
          }
        }
        if (mine !== attempt.current) return
        if (trunkId) {
          knownTrunk.current = { agent: toAgent, id: trunkId, client }
          if (!found) found = await client.get<Conversation>(`/api/conversations/${trunkId}`)
          if (found.id === trunkId) keepFocus = false
        }
      }
      found ??= await api().get<Conversation>(`/api/agents/${toAgent}/current`)
      if (mine !== attempt.current) return
      asked.current = found.id
      setFocused(keepFocus)
      setAgentId(found.agentId || toAgent)
      setConversation(found)
      if (found.taskProgress) setTaskProgress(found.id, found.taskProgress)
      remembered = { agentId: found.agentId || toAgent, conversation: found, focused: keepFocus }
      await loadMessages(found.id)
    } catch (e) {
      if (mine === attempt.current) setProblem(failedWords(e, 'chat.noPudeAbrirla'))
    }
  }, [])

  // On opening: what a notice or the Mac's menu asked for, else where she was, else the main agent's conversation.
  useEffect(() => {
    const requested = () => {
      const r = takeRequest()
      if (!r) return false
      const known = getState().agents.some((a) => a.id === r.agentId)
      void open(known ? r.agentId : (mainOf(getState().agents)?.id ?? r.agentId), known ? r.conversationId || undefined : undefined)
      return true
    }
    if (!requested()) {
      const list = getState().agents
      const back = remembered && list.some((a) => a.id === remembered!.agentId) ? remembered : null
      const first = back?.agentId ?? mainOf(list)?.id
      if (first) void open(first, back?.conversation.id, back?.focused === true)
    }
    const onRequest = () => void requested()
    window.addEventListener('faro:open-conversation', onRequest)
    return () => {
      window.removeEventListener('faro:open-conversation', onRequest)
      // A voice reading an answer does not follow her to another place.
      stopSpeaking()
    }
  }, [open])

  // The agent on screen was removed: back to the main one.
  useEffect(() => {
    if (agentId && agents.length && !agents.some((a) => a.id === agentId)) void open(mainOf(agents)!.id)
  }, [agents, agentId, open])

  // Retry a failed opening once per connection. A persistent server error leaves the manual retry available.
  const retriedEpoch = useRef(-1)
  useEffect(() => {
    if (online && problem && agent && retriedEpoch.current !== epoch) {
      retriedEpoch.current = epoch
      void open(agent.id, asked.current, focused)
    }
  }, [online, epoch, problem, agent, open, focused])

  // Its title is the server's (her first words): it arrives a moment after she sends them.
  useEffect(() => {
    if (!id || !version) return
    let alive = true
    api()
      .get<Conversation>(`/api/conversations/${id}`)
      .then((c) => {
        if (!alive) return
        if (c.taskProgress) setTaskProgress(c.id, c.taskProgress)
        setConversation((now) => (now?.id === c.id ? { ...now, title: c.title, updatedAt: c.updatedAt } : now))
      })
      .catch((e) => {
        // It is gone (deleted on another screen, or an incognito chat that ended): on to the agent's current one,
        // not a blank thread with a field that cannot send.
        if (alive && (e as { status?: number } | null)?.status === 404 && agentId) {
          remembered = null
          void open(agentId)
        }
      })
    return () => {
      alive = false
    }
  }, [id, version, epoch, agentId, open])

  useEffect(() => {
    saveSessionChat(remembered)
  }, [agentId, conversation])

  // On the Mac the field has the caret as the conversation opens; on the iPhone only when she asked to write.
  useEffect(() => {
    if (!id || !loaded) return
    const asked = consumeComposerFocus()
    if (active && (asked || !mobileLayout)) composer.current?.focus()
  }, [scopeId, loaded, active])

  // Words to start from (she touched «Hablar sobre esto» under what Faro learned): in the field of the chat in
  // front, as soon as it is, with the caret after them.
  useEffect(() => {
    const take = () => {
      if (!id || !loaded || !active) return
      const words = takeComposerText()
      if (words) composer.current?.quote(words)
    }
    take()
    window.addEventListener('faro:composer-text', take)
    return () => window.removeEventListener('faro:composer-text', take)
  }, [id, loaded, active])

  // A private form belongs to the conversation it was opened in; so do the cards she picked (never kept).
  useEffect(() => {
    setLogin(null)
    setTaskReceipt(null)
    setTaskChoice(null)
    pickedTask.current = null
    clearPicks()
  }, [id])

  // ── What leaves ──

  const deliver = useCallback(async (
    origin: string, payload: Parameters<typeof sendMessage>[1], route: BranchSendOptions | undefined, spoken: boolean, retryOf?: string,
  ) => {
    if (!route) return sendMessage(origin, payload, retryOf)
    const viewAtSend = attempt.current
    const sendAtStart = lastSend.current
    const routed = await sendRoutedMessage(origin, payload, route, retryOf)
    if (routed.taskChoice || routed.choiceIssue) {
      if (spoken) spokenTo.delete(origin)
      if (shownId.current === origin && !focused && attempt.current === viewAtSend && lastSend.current === sendAtStart) {
        if (routed.taskChoice) setTaskChoice({ ...routed.taskChoice, origin, text: payload.text })
        else composer.current?.say(t(routed.choiceIssue === 'ambiguous' ? 'chat.demasiadasTareas' : 'chat.eleccionVencida'))
        if (retryOf) composer.current?.restoreIfEmpty(payload.text)
      }
      return 'draft' as const
    }
    if (routed.ok && routed.conversationId !== origin) {
      if (spoken) {
        spokenTo.delete(origin)
        spokenTo.add(routed.conversationId)
      }
      if (routed.task) {
        if (shownId.current === origin && !focused && attempt.current === viewAtSend && agentRef.current) {
          setTaskReceipt({ agent: agentRef.current.id, conversationId: routed.conversationId, title: routed.task.title, created: routed.decision?.reason === 'task-assignment', redirect: routed.task.redirect })
        }
        return true
      }
      if (shownId.current === origin && !focused && attempt.current === viewAtSend) {
        const curAgent = agentRef.current
        const next: Conversation = {
          id: routed.conversationId, agentId: curAgent?.id ?? convAgentRef.current ?? '',
          title: routed.branch?.title ?? routed.decision?.title ?? '', updatedAt: new Date().toISOString(), incognito: false,
        }
        asked.current = next.id
        setConversation(next)
        if (curAgent) {
          remembered = { agentId: curAgent.id, conversation: next, focused: false }
          saveSessionChat(remembered)
        }
      }
    }
    return routed.ok
  }, [focused])

  const retryBubble = useCallback(async (origin: string, localId: string) => {
    const bubble = getState().messages[origin]?.find(m => m.id === localId)
    if (!bubble?.failed) return
    ++lastSend.current
    setTaskChoice(null)
    const payload = unsentPayload(localId) ?? { text: bubble.content, images: [] }
    const ok = await deliver(origin, { ...payload, requestId: bubble.requestId, plain: bubble.plain }, bubble.retryRoute, spokenTo.has(origin), localId)
    if (!ok && getState().messages[origin]?.find(m => m.id === localId)?.refused) dropLocal(origin, localId)
  }, [deliver])

  const post = useCallback(
    async (payload: Outgoing, spoken: boolean) => {
      if (!id) return false
      ++lastSend.current
      const selection = pickedTask.current
      pickedTask.current = null
      setTaskChoice(null)
      setTaskReceipt(null)
      if (selection && (selection.text !== payload.text || selection.origin !== id || focused || !treeChat ||
        payload.images.length || payload.files.length || payload.refs?.length || payload.codeWait)) return false
      // What she says next ends the offer under a whole login the Cofre took: that message is no longer her last one.
      if (loginNow.current?.saved) setLogin(null)
      // A page or an app waits for a verification code and this can be nothing but one: it goes straight there, never
      // to Faro's words, and the thread shows her bubble masked. To the wait the composer named when she sent it (one
      // that took its place meanwhile refuses it, in the Mac's words). Under «Te toca» the control goes back with it,
      // as «Listo, sigue» would (if that fails, the card is still there to press).
      const wait = payload.codeWait ?? getState().codes[id]?.id
      const code = wait && !payload.images.length && !payload.files?.length ? codeInChat(payload.text) : undefined
      if (wait && code) {
        try {
          const went = await sendCode(id, code, wait)
          void haptic('success')
          if (went.kind === 'handoff') await (went.surface === 'mac' ? returnMac(api(), id) : returnBrowser(api().post, id, getState().control[id]?.controlId)).catch(() => undefined)
        } catch (e) {
          composer.current?.say(failedWords(e, 'chat.codigoNoLlego'))
        }
        follow.toEnd()
        return true
      }
      // A one-time code belongs in the page that asked for it: it is not sent, kept, or shown. When that page is in
      // her hands right now, the sentence says where it is.
      if (isOneTimeCodeText(payload.text)) {
        composer.current?.say(t(heldWhy(getState().control, id) ? 'chat.codigoEnTeToca' : 'chat.codigoPrivado'))
        return true
      }
      // A model provider's key is not the Cofre's: the Mac keeps her words with the key masked and opens that
      // provider's private form in the thread. No bubble with it, no draft, no retry copy.
      if (providerKeyIn(payload.text)) {
        await sendMessage(id, { text: payload.text, images: [] }).catch(() => composer.current?.say(t('chat.noSeEnvio')))
        follow.toEnd()
        return true
      }
      // A password or a key goes to the Cofre, never into the conversation: no bubble, no draft, no retry copy. A
      // whole login goes by the store's private path (the server answers with its receipts); anything less, or one
      // the server would not take, gets a private form in the thread, so she is never left without a way.
      if (isVaultSecretText(payload.text)) {
        // The same key for the private form: if the first try did reach the Mac and only its answer was lost, the
        // form's save is that same login, not a second one.
        const requestId = crypto.randomUUID()
        // If these words are no password after all, «Enviar tal cual» sends them as she wrote them; never what is
        // private by its shape alone (a key's token), which the Mac would not take that way either.
        const held = privateAsWritten(payload.text) ? undefined : { payload, spoken }
        const form = (sent = false) => {
          setLogin({ key: Date.now(), prefill: loginPrefill(payload.text), ...(sent ? { requestId } : {}), ...(held ? { held: { ...held, ...(sent ? { requestId } : {}) } } : {}) })
          follow.toEnd()
        }
        if (!loginComplete(payload.text)) {
          form()
          return true
        }
        try {
          await sendMessage(id, { text: payload.text, images: [], requestId })
          // A whole login the Cofre took: its receipts say so, and a line under them can still send it as she wrote it.
          if (held) setLogin({ key: Date.now(), prefill: {}, saved: true, held: { ...held, requestId } })
        } catch (e) {
          // A fixed sentence chosen by the server's status, never its text: that could repeat what she typed.
          composer.current?.say(t(NOT_SAVED[saveProblem((e as { status?: number } | null)?.status, (e as { name?: string } | null)?.name)]))
          form(true)
        }
        return true
      }
      follow.toEnd()
      void haptic('light')
      if (spoken) spokenTo.add(id)
      const requestId = selection?.requestId ?? crypto.randomUUID()
      const route = treeChat && !payload.refs?.length ? (focused ? { pinnedBranchId: id } : { trunk: true, seenSeq: seen.current, ...(selection ? { taskChoiceId: selection.id } : {}) }) : undefined
      const ok = await deliver(id, { ...payload, requestId }, route, spoken)
      if (ok === 'draft') return false
      if (!ok) {
        const failed = getState().messages[id]?.find((m) => m.failed && m.requestId === requestId)
        if (failed?.refused) {
          // The Mac refused these words: a question here takes only its buttons, and this screen did not know yet.
          // The bubble leaves, nothing of it is kept for another try, and the question is fetched so its buttons
          // are what she sees.
          dropLocal(id, failed.id)
          spokenTo.delete(id)
          void loadAsks()
          composer.current?.say(t('choiceCard.respuestaPrivada'))
        } else if (failed?.fileRefusal) {
          // The Mac did not take one of the documents: trying again would end the same way. Its sentence is said,
          // the bubble leaves, and her words and attachments go back to the field so she can take that one out.
          dropLocal(id, failed.id)
          spokenTo.delete(id)
          composer.current?.say(failed.fileRefusal)
          return false
        } else if (failed) {
          // The bubble says it did not go; what it carried is kept on this screen for «Reintentar».
          rememberUnsent(failed.id, { text: payload.text, images: payload.images.map(({ mime, data }) => ({ mime, data })), files: payload.files, refs: payload.refs })
          // And her words wait in the field's draft too, so a relaunch before she retries does not lose them.
          keepUnsent(scopeId, !!conversation?.incognito, payload.text, id, requestId)
        }
      }
      return true
    },
    [id, scopeId, conversation?.incognito, follow, focused, treeChat, deliver],
  )

  const chooseTask = (taskId: string) => {
    if (!taskChoice || taskChoice.origin !== id || !unified || !active || !online || locked) return
    pickedTask.current = { id: taskId, origin: id, requestId: taskChoice.requestId, text: taskChoice.text }
    if (!composer.current?.submitIfUnchanged(taskChoice.text)) {
      pickedTask.current = null
      setTaskChoice(null)
      composer.current?.say(t('chat.revisaBorradorTarea'))
      composer.current?.focus()
    }
  }

  /**
   * «Enviar tal cual»: the message that opened the private form, or that the Cofre took whole, goes as she wrote it,
   * as any message does (her bubble, the queue while Faro works, «Reintentar»). Once: the form leaves before it goes.
   * A Mac that does not take it that way (one that still reads it as a password) gets the form back, with her words
   * held again and without this way, and the field says it did not go.
   */
  const asWritten = useCallback(async () => {
    const was = loginNow.current
    if (!id || !was?.held) return
    loginNow.current = null
    setLogin(null)
    const { payload, spoken, requestId } = was.held
    follow.toEnd()
    void haptic('light')
    if (spoken) spokenTo.add(id)
    if (await sendMessage(id, { ...payload, plain: true, ...(requestId ? { requestId } : {}) })) return
    const failed = getState().messages[id]?.find((m) => m.failed && m.plain && m.content === payload.text && !unsentPayload(m.id))
    if (failed?.refused) {
      dropLocal(id, failed.id)
      spokenTo.delete(id)
      // A question here may take only its buttons now: its card is fetched so they are what she sees.
      void loadAsks()
      // Back only where it was opened: in another conversation it would save to another agent.
      if (shownId.current !== id) return
      if (!was.saved) setLogin({ ...was, key: Date.now(), held: undefined })
      composer.current?.say(t('chat.talCualNoSalio'))
    } else if (failed) {
      // The bubble says it did not go; what it carried waits on this screen for «Reintentar» (never in the draft).
      rememberUnsent(failed.id, { text: payload.text, images: payload.images.map(({ mime, data }) => ({ mime, data })), files: payload.files, refs: payload.refs })
    }
  }, [id, follow])

  // The tray (chat/Tray.tsx): what she points to goes to the field as chips, or leaves at once as her message.
  const sendNow = useRef(post)
  sendNow.current = post

  // What she wrote in the field at the top of the Bitácora: sent here as hers, as soon as this chat is in front.
  useEffect(() => {
    const say = () => {
      if (!id || !loaded || !active) return
      const words = takeSay()
      if (words) void sendNow.current({ text: words, images: [], files: [] }, false)
    }
    say()
    window.addEventListener('faro:say', say)
    return () => window.removeEventListener('faro:say', say)
  }, [id, loaded, active])
  const tray = useMemo<TrayActions>(
    () => ({
      ask: (pointed) => composer.current?.point(pointed),
      send: (text, refs) => void sendNow.current({ text, images: [], files: [], refs }, false),
    }),
    [],
  )

  const stop = useCallback(() => {
    const target = workingNow.current ?? id
    if (!target) return
    void haptic('medium')
    spokenTo.delete(target)
    stopSpeaking()
    void api()
      .post(`/api/conversations/${target}/stop`)
      .catch(() => undefined)
  }, [id])

  /** «Reintentar» under a turn that broke: in the conversation it broke in (in the trunk, not always the one in front). */
  const retry = useCallback((conversationId?: string) => {
    const target = conversationId ?? id
    if (!target) return
    void api()
      .post(`/api/conversations/${target}/retry`)
      .catch((e) => composer.current?.say(failedWords(e, 'chat.noPudeReintentar')))
  }, [id])

  const creating = useRef(false)
  const startNew = useCallback(async (incognito = false) => {
    setSheet(false)
    if (!agent || creating.current) return
    // A page not yet written on is already new: no second empty session is made (an ordinary one, asked for
    // again; an incognito one is always its own page, marked before a word is written on it).
    const list = id ? getState().messages[id] : undefined
    if (!unified && !incognito && !conversation?.incognito && id && list && !list.some((m) => !m.hidden) && !(id in getState().running)) return composer.current?.focus()
    creating.current = true
    const mine = ++attempt.current
    try {
      let c: Conversation
      if (incognito) {
        c = await api().post<Conversation>(`/api/agents/${agent.id}/conversations`)
        // Marked on the server before it is shown: if that fails there is no page, never an ordinary one in its place.
        c = await api().put<Conversation>(`/api/conversations/${c.id}/incognito`, { on: true })
        if (!c.incognito) throw new Error(t('chat.noPudeAbrirla'))
      } else if (agent.role !== 'main') {
        c = await api().post<Conversation>(`/api/agents/${agent.id}/conversations`)
      } else {
        try {
          const fresh = await api().post<{ conversationId: string; branch: { id: string; title: string; updatedAt: string } }>('/api/faro/fresh', {})
          c = { id: fresh.conversationId, agentId: agent.id, title: fresh.branch.title, updatedAt: fresh.branch.updatedAt, incognito: false }
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) c = await api().post<Conversation>(`/api/agents/${agent.id}/conversations`)
          else throw err
        }
      }
      if (mine !== attempt.current) return
      setConversation(c)
      setFocused(true)
      remembered = { agentId: agent.id, conversation: c, focused: true }
      saveSessionChat(remembered)
      await loadMessages(c.id)
    } catch (e) {
      composer.current?.say(failedWords(e, 'chat.noPudeAbrirla'))
    } finally {
      creating.current = false
    }
  }, [agent, id, conversation?.incognito, unified])

  // The Mac's menu: «Nueva conversación» and «Detener» act on what is on screen.
  const menu = useRef({ startNew, stop })
  menu.current = { startNew, stop }
  useEffect(() => {
    const onNew = (e: Event) => void menu.current.startNew((e as CustomEvent<{ incognito?: boolean } | undefined>).detail?.incognito === true)
    const onStop = () => menu.current.stop()
    const onSessions = () => setSheet(true)
    window.addEventListener('faro:new-conversation', onNew)
    window.addEventListener('faro:stop', onStop)
    window.addEventListener('faro:sessions', onSessions)
    return () => {
      window.removeEventListener('faro:new-conversation', onNew)
      window.removeEventListener('faro:stop', onStop)
      window.removeEventListener('faro:sessions', onSessions)
    }
  }, [])

  // She spoke: when the answer is whole, it is read back to her only if she switched that on (Ajustes › Cómo trabajo).
  const wasRunning = useRef<{ id?: string; running: boolean }>({ id, running: false })
  useEffect(() => {
    const prev = wasRunning.current
    if (prev.id === id && prev.running && !running && id && spokenTo.delete(id) && getState().settings?.voiceAutoSpeak === true) {
      const rows = threadRows((getState().messages[id] ?? []) as ChatMessage[], { running: false }).rows
      const last = rows.findLast((r) => r.kind === 'agent')
      const stretch = last?.kind === 'agent' ? last.stretches[last.stretches.length - 1] : undefined
      const reading = stretch ? readStretch(stretch, id).reading : undefined
      if (reading?.answer.trim()) void speak(reading.answer, reading.answerIds[0] ?? id, id).catch(() => undefined)
    }
    wasRunning.current = { id, running }
  }, [running, id])

  const closeSheet = useCallback(() => {
    setSheet(false)
    who.current?.focus()
  }, [])

  // La conversación que está mirando no le manda avisos de sí misma («Tu respuesta está lista»).
  useEffect(() => (id && agent ? showingConversation(agent.id, id) : undefined), [agent?.id, id])

  // What the thread draws of it: never her words, only whether they can go as she wrote them.
  const loginView = useMemo(() => login && { key: login.key, prefill: login.prefill, requestId: login.requestId, asWritten: !!login.held, saved: login.saved }, [login])

  const title = unified && trunk.page ? t('chat.tronco') : conversation?.title?.trim()
  return (
    <FollowContext.Provider value={follow}>
      {/* An article she opens from a card is read here (chat/Reader.tsx): beside the chat on a wide window, over it on a narrow one. */}
      <TrayContext.Provider value={tray}>
        <ReaderHost scope={chatEl} reset={scopeId} foot={<Tray inReader />}>
          <div ref={chatEl} className="chat">
            <Wash scene="tide" seed={7} className="chat-sky" />
            <SkyBirds variant="chat" />
            {/* Which conversation this is, and the lamp of its model, go up in the app's one bar while Faro is the place
                in front (ui/TopSlots.tsx): the thread starts right under it. */}
            <TopSlot where="context" shown={selected}>
              {/* Back to the whole trunk, before the branch's name: a word on a wide bar, the arrow alone on the phone. */}
              {focused && (treeChat || (agent?.role === 'main' && conversation?.kind === 'task' && !conversation.incognito)) && (
                <button className="trunk-return" type="button" aria-label={t('chat.volverTronco')} title={t('chat.volverTronco')} onClick={() => agent && void open(agent.id, undefined, false)}>
                  <Icon name="back" size={16} />
                  <span className="trunk-return-words">{t('chat.volverTronco')}</span>
                </button>
              )}
              <button ref={who} type="button" className="who" aria-haspopup="dialog" aria-expanded={sheet} aria-label={`${agent?.name ?? 'Faro'}${title ? ` · ${title}` : ''}. ${t('chat.temas')}`} onClick={() => { void haptic('soft'); setSheet(!sheet) }}>
                <b>{agent?.name ?? 'Faro'}</b>
                {title && title !== (agent?.name ?? 'Faro') && <span className="who-title">· {title}</span>}
                {conversation?.incognito && <span className="who-title">· {t('chat.efimero')}</span>}
                <Icon name="down" size={14} />
              </button>
            </TopSlot>
            <TopSlot where="tools" shown={selected}>
              <ModelUsage agentId={agent?.id} />
              {id && guestDesktop && <GuestDesktopButton key={id} conversation={id} connected={!reconnecting} />}
            </TopSlot>
            <div className="chat-top">
              <HeldControlBar currentConversationId={id} />
            </div>

            <div className="thread-wrap">
              <div
                ref={scroller}
                className="thread"
                tabIndex={0}
                role="region"
                aria-label={t('chat.conversacionCon', { name: agent?.name ?? 'Faro' })}
                onScroll={onScroll}
                onWheel={herInput}
                onTouchMove={herInput}
                onPointerDown={(e) => e.target === e.currentTarget && herInput()}
                onKeyDown={(e) => ['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(e.key) && herInput()}
              >
                {problem ? (
                  <div className="chat-empty">
                    {/* La frase es de Faro; el motivo, tal cual lo dijo el servidor, va debajo y en pequeño. */}
                    <p className="chat-problem" role="alert">
                      {t('chat.noPudeAbrirla')}
                    </p>
                    {problem !== t('chat.noPudeAbrirla') && <p className="chat-why selectable">{problem}</p>}
                    <button type="button" className="btn" onClick={() => agent && void open(agent.id, asked.current, focused)}>
                      {t('ui.reintentar')}
                    </button>
                  </div>
                ) : !id || !readable ? null : empty ? (
                  <div className="chat-empty rise-in">
                    <Lighthouse size={104} />
                    <h1>{name ? t('chat.enQueTeAyudoNombre', { name }) : t('chat.enQueTeAyudo')}</h1>
                    <div className="chat-ideas">
                      {IDEAS.map((k) => (
                        <button key={k} type="button" className="idea" onClick={() => { void haptic('soft'); composer.current?.fill(t(k)) }}>
                          {t(k)}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div ref={content} className="thread-in">
                    {/* A long conversation opens on its last page; what came before is one press away. */}
                    {more && (
                      <button type="button" className="thread-earlier" disabled={fetching} onClick={() => void earlier()}>
                        {t('chat.mensajesAnteriores')}
                      </button>
                    )}
                    {(unified && trunk.groups ? trunk.groups : [{ id, rows: undefined, title: undefined }]).map((group, index, groups) => {
                      const last = index === groups.length - 1
                      // The trunk shows a branch in as many stretches as other topics cut it into. Only the latest
                      // stretch of a conversation is where its turn is live and where what waits for her (a
                      // permission, a question) is drawn; the earlier ones are what was already said.
                      const history = groups.findLastIndex((g) => g.id === group.id) !== index
                      const topic = unified && group.rows?.length && group.id !== trunk.page?.trunkId
                        ? group.title || (group.id === id ? conversation?.title : '')
                        : ''
                      return <div className="thread-segment" key={group.rows?.[0]?.id ?? group.id}>
                        {topic && <button type="button" className="thread-topic" onClick={() => agent && void open(agent.id, group.id)} aria-label={t('chat.abrirRama', { name: topic })}>{topic}</button>}
                        <Thread conversationId={group.id} snapshot={group.rows} history={history} agentId={conversation?.agentId || agent?.id || ''} login={last ? loginView : null} onLoginClose={() => setLogin(null)} onLoginAsWritten={() => void asWritten()} onRetry={retry} onRetryBubble={retryBubble} />
                      </div>
                    })}
                    {unified && trunk.error && <button type="button" className="link" onClick={() => trunk.refresh.current()}>{t('chat.recargarTronco')}</button>}
                  </div>
                )}
                <div ref={tail} className="thread-tail" aria-hidden="true" />
              </div>
              {!atEnd && !empty && (
                <button type="button" className="round to-end" aria-label={t('chat.irAlFinal')} title={t('chat.irAlFinal')} onClick={() => { void haptic('soft'); follow.toEnd(true) }}>
                  {/* Drawn, as every control over a piece or a slide is (art/controls.ts), not a stock chevron. */}
                  <ControlArt name="down" />
                </button>
              )}
            </div>

            {unified && taskChoice && taskChoice.origin === id && <section className="task-choice" aria-label={t('chat.elegirTarea')}>
              <p role="status">{t('chat.elegirTarea')}</p>
              <div className="task-choice-options">{taskChoice.options.map(option => {
                const date = new Date(option.nextRunAt ?? option.createdAt)
                const stamp = date.toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
                const matches = taskChoice.options.filter(other => other.title === option.title &&
                  Math.floor(Date.parse(other.nextRunAt ?? other.createdAt) / 60_000) === Math.floor(date.getTime() / 60_000))
                return <button type="button" key={option.id} disabled={!online || locked} onClick={() => chooseTask(option.id)}>
                  <span>{option.title}</span>
                  <small>{t(option.nextRunAt ? 'chat.fechaTareaProgramada' : 'chat.fechaTareaCreada', { date: stamp })}{matches.length > 1 && ` · ${option.id}`}</small>
                </button>
              })}</div>
              <button type="button" className="link" onClick={() => { setTaskChoice(null); composer.current?.focus() }}>{t('chat.cancelar')}</button>
            </section>}
            {unified && taskReceipt && <div className="task-receipt" role="status">
              <button type="button" className="link" onClick={() => void open(taskReceipt.agent, taskReceipt.conversationId)}>
                {t(taskReceipt.redirect === 'moved' ? 'chat.indicacionTrasladada' : taskReceipt.redirect === 'already-received' ? 'chat.indicacionYaLeida' : taskReceipt.created ? 'chat.abrirTareaCreada' : 'chat.seguimientoEnTarea', { title: taskReceipt.title })}
              </button>
            </div>}
            <Composer ref={composer} viewKey={scopeId} legacyTrunkId={unified ? (trunk.page?.trunkId ?? (trunk.legacy ? id : undefined)) : undefined} conversationId={loaded ? id : undefined} incognito={!!conversation?.incognito} agentName={agent?.name ?? 'Faro'} running={!!working} locked={locked} onSend={post} onStop={stop} tray={<><Needs scroller={scroller} /><Tray /></>} />

            {sheet && agent && (
              <Sessions
                agent={agent}
                current={unified && trunk.page ? trunk.page.trunkId : id}
                inTrunk={unified}
                onTrunk={(trunkId) => void open(agent.id, trunkId, false)}
                onAgent={(next) => void open(next)}
                onOpen={(c) => {
                  void haptic('selection')
                  void open(c.agentId || agent.id, c.id)
                }}
                onNew={() => {
                  void haptic('selection')
                  void startNew()
                }}
                onNewIncognito={() => {
                  void haptic('selection')
                  void startNew(true)
                }}
                onDeleted={(gone) => {
                  void haptic('medium')
                  if (gone === id) void open(agent.id)
                }}
                onClose={closeSheet}
              />
            )}
          </div>
        </ReaderHost>
      </TrayContext.Provider>
    </FollowContext.Provider>
  )
}
