import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { sendsOnKey } from '../components/chat/composer-keys.ts'
import { clearDraft, migrateTrunkDraft, readDraft, readDraftEntry, selectDraft, writeDraft, type DraftSelection } from '../api/drafts.ts'
import { ownWords } from '../api/failed.ts'
import { haptic, mobileLayout, platform } from '../api/platform.ts'
import { Recorder, stopSpeaking, transcribe } from '../api/voice.ts'
import { ACCEPT, FILE_LIMIT, FILE_MAX_BYTES, IMAGE_LIMIT, pickAttachments, type DocKind, type Refusal } from '../components/chat/attach.ts'
import { addPointed, type Pointed } from '../components/chat/refs.ts'
import { composerFace, editedDictation, withDictation, type VoicePhase } from '../components/chat/turn.ts'
import { useDictationButton } from '../components/useDictationButton.ts'
import { guardOf } from '../components/private-input.ts'
import { dictate, KeptTake, type Take } from '../components/take.ts'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { DocChip } from './Media.tsx'
import { FieldChips } from './RefChips.tsx'
import { providerKeyIn } from '../../../shared/provider-key.ts'
import { isVaultSecretText } from '../../../shared/vault-chat.ts'
import { codeInChat } from '../../../shared/code-given.ts'
import { getState, useStore } from '../api/store.ts'
import { codePlace } from '../api/codes.ts'

/*
 * Writing to Faro: a field that floats over the paper and grows with what she writes.
 *
 *  - On the Mac, ↩ sends and ⇧↩ makes a new line; on the iPhone the return key makes a new line and the button sends.
 *  - «+» attaches pictures (up to six) and documents (up to five: PDF, Word, Excel, text…), also pasted or dropped:
 *    small thumbnails and calm chips until they are sent.
 *  - With nothing written, the round button is the microphone: hold it to talk and let go, or tap it, talk, and tap
 *    again. What she said waits in the draft until she sends it. If the microphone cannot start, one sentence says so.
 *  - While Faro works, «Detener» stands beside it; what she sends meanwhile waits its turn (the thread shows it).
 *  - What she points to (cards she picked, words she selected: chat/Tray.tsx) waits in it as chips, and leaves with
 *    her words; a message of chips alone is a message. They are not kept in her draft: they go with the conversation.
 *  - Her half-written words wait for her in this conversation (api/drafts.ts) — never when they look like a password
 *    or a key: those are not kept, not shown as a bubble, and go straight to the Cofre.
 *  - While a page or an app waits for a verification code (api/codes.ts), a code written here goes straight there:
 *    the line above the field says where, and it is not kept as a draft either.
 */

export interface Picked {
  mime: string
  /** base64, as the server takes it. */
  data: string
  /** The same picture as a data URL, for the thumbnail and her bubble. */
  preview: string
  bytes: number
}

/** A document on its way out: its name and size for the chip, its bytes for the server. */
export interface PickedDoc {
  name: string
  kind: DocKind
  /** base64, as the server takes it. */
  data: string
  size: number
}

export interface Outgoing {
  text: string
  images: { mime: string; data: string; preview?: string }[]
  files: PickedDoc[]
  /** What she points to with it (components/chat/refs.ts). */
  refs?: Pointed[]
  /** A code, for the page or app that waited for it when she sent it (api/codes.ts): that wait's id. */
  codeWait?: string
}

export interface ComposerHandle {
  /** Puts words in the field (a suggestion) and the caret after them. */
  fill: (text: string) => void
  /** Words to start from, before whatever she had written: nothing of hers is lost. The caret goes to the end. */
  quote: (text: string) => void
  focus: () => void
  submitIfUnchanged: (expected: string) => boolean
  restoreIfEmpty: (value: string) => void
  /** What she points to, as chips in the field (added to those already there), and the caret after her words. */
  point: (pointed: Pointed[]) => void
  /** One calm sentence over the field (something could not be done). */
  say: (sentence: string) => void
}

const REFUSED: Record<Refusal, Parameters<typeof t>[0]> = {
  type: 'chat.tipoNoAdmitido',
  program: 'chat.programaOComprimido',
  size: 'chat.imagenGrande',
  docSize: 'chat.archivoGrande',
  total: 'chat.adjuntosGrandes',
  count: 'chat.maxImagenes',
  docCount: 'chat.maxArchivos',
}
/** What each refusal's sentence needs to name its limit. */
const refusalVars = (why: Refusal) => (why === 'count' ? { n: IMAGE_LIMIT } : why === 'docCount' ? { n: FILE_LIMIT } : why === 'docSize' ? { mb: FILE_MAX_BYTES / 1_000_000 } : undefined)

/** A file's bytes as base64. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => {
      const url = String(r.result)
      resolve(url.slice(url.indexOf(',') + 1))
    }
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
}

const readImage = async (file: File, mime: string): Promise<Picked> => {
  const data = await readBase64(file)
  return { mime, data, preview: `data:${mime};base64,${data}`, bytes: file.size }
}
const readDoc = async (file: File, kind: DocKind): Promise<PickedDoc> => ({ name: file.name, kind, data: await readBase64(file), size: file.size })

export const Composer = forwardRef<
  ComposerHandle,
  {
    viewKey?: string
    legacyTrunkId?: string
    conversationId: string | undefined
    /** An incognito page: what she is writing on it is never kept on this device. */
    incognito: boolean
    agentName: string
    running: boolean
    /** A question in this conversation takes only its buttons: nothing can be written until it is answered. */
    locked: boolean
    /** Sends. True when the field may stay empty (sent, or kept by a bubble that says it did not go). */
    onSend: (payload: Outgoing, spoken: boolean) => Promise<boolean>
    onStop: () => void
    /** Over the field: the tray of what she picked or selected (chat/Tray.tsx). */
    tray?: ReactNode
  }
>(function Composer({ conversationId, viewKey = conversationId, legacyTrunkId, incognito, agentName, running, locked, onSend, onStop, tray }, ref) {
  const [text, setText] = useState('')
  const [images, setImages] = useState<Picked[]>([])
  const [docs, setDocs] = useState<PickedDoc[]>([])
  const [pointed, setPointed] = useState<Pointed[]>([])
  const [voice, setVoice] = useState<VoicePhase>('idle')
  const [note, setNote] = useState('')
  const [sentPulse, setSentPulse] = useState(false)
  // A dictation whose upload failed keeps its audio, in memory only, for a retry; the failure line it belongs to is
  // `retryNote` (while another line is shown, or she leaves the chat, it is let go).
  const kept = useRef(new KeptTake())
  const [retryNote, setRetryNote] = useState<string | null>(null)
  const sentTimer = useRef<number | undefined>(undefined)
  const field = useRef<HTMLTextAreaElement>(null)
  const files = useRef<HTMLInputElement>(null)
  const meter = useRef<HTMLSpanElement>(null)
  const microphone = useRef<HTMLButtonElement>(null)
  const recorder = useRef<Recorder | null>(null)
  const voiceRequest = useRef(0)
  const spoken = useRef<[number, number][]>([])
  const draftText = useRef(text)
  draftText.current = text
  const conversation = useRef(conversationId)
  conversation.current = conversationId
  const draftView = useRef(viewKey)
  draftView.current = viewKey
  const previousView = useRef<string | undefined>(undefined)
  const hidden = useRef(incognito)
  hidden.current = incognito

  const selectionToRestore = useRef<{ view: string; range: DraftSelection } | undefined>(undefined)
  // On iOS, entering an unfocused editor with a tap also moves the caret. The first tap after
  // returning to a selection resumes editing it. Later taps and deliberate drags work normally.
  const mobileSelection = useRef<{ view: string; range: DraftSelection } | undefined>(undefined)
  const touchStart = useRef<{ x: number; y: number; at: number } | undefined>(undefined)

  // Each conversation keeps what she was writing in it.
  useLayoutEffect(() => {
    if (!conversationId && previousView.current === viewKey) return
    const sameView = previousView.current === viewKey
    previousView.current = conversationId ? viewKey : undefined
    // A route can change underneath the same editor while a send is in flight.
    // Keep its selection and attachments; the real recipient still controls draft privacy.
    if (sameView && !incognito && !locked) return
    mobileSelection.current = undefined
    touchStart.current = undefined
    const draft = conversationId ? readDraftEntry(viewKey, incognito, conversationId) : undefined
    const restored = draft?.t ?? ''
    selectionToRestore.current = viewKey && draft?.selection && !locked ? { view: viewKey, range: draft.selection } : undefined
    spoken.current = []
    setText(restored)
    setImages([])
    setDocs([])
    setPointed([])
    setNote('')
  }, [conversationId, viewKey, incognito, locked])

  useLayoutEffect(() => {
    const restore = selectionToRestore.current
    const el = field.current
    if (!restore || restore.view !== viewKey || !el || el.value !== text || !text) return
    const draft = readDraftEntry(viewKey, incognito, conversationId)
    if (draft?.t !== text) return
    el.setSelectionRange(restore.range.start, restore.range.end, restore.range.direction)
    if (mobileLayout && document.activeElement !== el && restore.range.start !== restore.range.end) mobileSelection.current = restore
    selectionToRestore.current = undefined
  }, [text, viewKey, conversationId, incognito])

  useEffect(() => {
    if (legacyTrunkId && viewKey && conversationId && !incognito && !locked &&
        migrateTrunkDraft(legacyTrunkId, viewKey, conversationId)) {
      setText(readDraft(viewKey, false, conversationId))
    }
  }, [legacyTrunkId, viewKey, conversationId, incognito, locked])

  useEffect(() => {
    return () => {
      voiceRequest.current++
      recorder.current?.cancel()
      recorder.current = null
      setVoice('idle')
      // Leaving the chat lets go of the audio that waited for a retry.
      kept.current.drop()
      setRetryNote(null)
      clearTimeout(sentTimer.current)
      setSentPulse(false)
    }
  }, [conversationId, viewKey, incognito, locked])

  // The audio waits only as long as the line that offers the retry is on screen.
  useEffect(() => {
    if (retryNote === null || note === retryNote) return
    kept.current.drop()
    setRetryNote(null)
  }, [note, retryNote])

  // The field is as tall as its words, up to its limit (then it scrolls).
  useLayoutEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [text, voice])

  useLayoutEffect(() => {
    const el = field.current
    if (!el) return
    let selected: { before: string; range: [number, number] } | undefined
    const remember = () => {
      selected = el.selectionEnd > el.selectionStart ? { before: el.value, range: [el.selectionStart, el.selectionEnd] } : undefined
    }
    const applied = () => {
      if (selected) {
        spoken.current = editedDictation(selected.before, el.value, spoken.current, selected.range)
        draftText.current = el.value
        selected = undefined
      }
    }
    // WKWebView exposes the selection to beforeinput, paste and cut. After input, React only sees the new value.
    for (const e of ['beforeinput', 'paste', 'cut']) el.addEventListener(e, remember)
    el.addEventListener('input', applied)
    return () => {
      for (const e of ['beforeinput', 'paste', 'cut']) el.removeEventListener(e, remember)
      el.removeEventListener('input', applied)
    }
  }, [voice, viewKey])

  const change = (value: string) => {
    mobileSelection.current = undefined
    spoken.current = editedDictation(draftText.current, value, spoken.current)
    draftText.current = value
    setText(value)
    setNote('')
    // (A password or a key is never kept: writeDraft drops it by itself. Nor is a code something waits for.)
    if (conversationId && getState().codes[conversationId] && codeInChat(value)) clearDraft(viewKey)
    else writeDraft(viewKey, incognito, value, conversationId)
  }

  const add = async (list: FileList | File[] | null | undefined) => {
    const offered = [...(list ?? [])]
    if (!offered.length) return
    const picked = pickAttachments(offered, { images: images.length, docs: docs.length, bytes: images.reduce((n, i) => n + i.bytes, 0) + docs.reduce((n, d) => n + d.size, 0) })
    setNote(picked.refused ? t(REFUSED[picked.refused], refusalVars(picked.refused)) : '')
    if (!picked.images.length && !picked.docs.length) return
    try {
      const [pictures, papers] = await Promise.all([Promise.all(picked.images.map(({ file, mime }) => readImage(file, mime))), Promise.all(picked.docs.map(({ file, kind }) => readDoc(file, kind)))])
      setImages((prev) => [...prev, ...pictures].slice(0, IMAGE_LIMIT))
      setDocs((prev) => [...prev, ...papers].slice(0, FILE_LIMIT))
    } catch {
      setNote(t('chat.noPudeLeerElArchivo'))
    }
  }

  const secret = isVaultSecretText(text)
  // A page or an app waits for a code and this can be nothing but one: where it will go («ok 15» stays her words).
  const waiting = useStore((s) => (conversationId ? s.codes?.[conversationId] : undefined))
  // Messages queued during a burst while Faro is still working on the current turn.
  const queuedCount = useStore((s) =>
    conversationId && running
      ? (s.messages?.[conversationId] ?? []).filter((m) => m.role === 'user' && m.queued && !m.failed && !m.pending).length
      : 0,
  )
  const online = useStore((s) => s.conn === 'online')
  const codeTo = waiting && codeInChat(text) ? codePlace(waiting) : undefined
  const hasContent = !!text.trim() || images.length > 0 || docs.length > 0 || pointed.length > 0
  const disabled = !conversationId || locked || (platform === 'mobile' && !online)
  const face = composerFace({ running, hasContent, voice, phone: mobileLayout })

  const send = async () => {
    const before = draftText.current
    const value = before.trim()
    if (disabled || voice !== 'idle' || (!value && !images.length && !docs.length && !pointed.length)) return
    const shots = images
    const papers = docs
    const refs = pointed
    const dictation = spoken.current
    draftText.current = ''
    spoken.current = []
    setText('')
    setImages([])
    setDocs([])
    setPointed([])
    setNote('')
    setSentPulse(true)
    clearTimeout(sentTimer.current)
    sentTimer.current = window.setTimeout(() => setSentPulse(false), 540)
    clearDraft(viewKey)
    field.current?.focus({ preventScroll: true })
    let ok = false
    try {
      // A code goes to the wait the line above the field named, and to no other that took its place meanwhile.
      ok = await onSend({ text: value, images: shots.map(({ mime, data, preview }) => ({ mime, data, preview })), files: papers, ...(refs.length ? { refs } : {}), ...(codeTo && waiting ? { codeWait: waiting.id } : {}) }, dictation.length > 0 && !secret && !codeTo)
    } catch {
      ok = false
    }
    // It could not even be handed over: her words go back where they were — unless she is somewhere else by now,
    // has started writing again, or they are a secret (those never return to a field).
    if (!ok && draftView.current === viewKey && conversation.current === conversationId && !isVaultSecretText(value) && !codeTo) {
      if (!draftText.current) {
        spoken.current = dictation
        draftText.current = before
        setText(before)
        writeDraft(viewKey, incognito, before, conversationId)
      }
      setImages((now) => (now.length ? now : shots))
      setDocs((now) => (now.length ? now : papers))
      setPointed((now) => (now.length ? now : refs))
    }
  }

  useImperativeHandle(
    ref,
    () => ({
      fill: (value) => {
        spoken.current = []
        setText(value)
        writeDraft(draftView.current, hidden.current, value, conversation.current)
        requestAnimationFrame(() => {
          const el = field.current
          if (!el) return
          el.focus()
          el.setSelectionRange(value.length, value.length)
        })
      },
      quote: (value) => {
        const el = field.current
        const next = el?.value.trim() ? `${value}${el.value}` : value
        spoken.current = editedDictation(draftText.current, next, spoken.current)
        setText(next)
        writeDraft(draftView.current, hidden.current, next, conversation.current)
        requestAnimationFrame(() => {
          const now = field.current
          if (!now) return
          now.focus()
          now.setSelectionRange(next.length, next.length)
        })
      },
      focus: () => field.current?.focus(),
      point: (more) => {
        setPointed((now) => addPointed(now, more))
        setNote('')
        requestAnimationFrame(() => {
          const el = field.current
          if (!el) return
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
        })
      },
      submitIfUnchanged: (expected) => {
        if (disabled || voice !== 'idle' || draftText.current.trim() !== expected || images.length || docs.length || pointed.length || codeTo || secret) return false
        void send()
        return true
      },
      restoreIfEmpty: (value) => {
        if (draftText.current || voice !== 'idle' || images.length || docs.length || pointed.length || locked) return
        change(value)
      },
      say: setNote,
    }),
  )

  // ── The voice ──

  const cancelVoice = useCallback(() => {
    voiceRequest.current++
    recorder.current?.cancel()
    recorder.current = null
    setVoice('idle')
  }, [])

  const cancelFromControl = useCallback(() => {
    // The microphone becomes focusable again after an in-flight transcription is cancelled.
    flushSync(cancelVoice)
    microphone.current?.focus({ preventScroll: true })
  }, [cancelVoice])

  useEffect(() => {
    const hidden = () => { if (document.hidden) cancelVoice() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', cancelVoice)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', cancelVoice)
    }
  }, [cancelVoice])

  const startVoice = async () => {
    if (recorder.current || disabled) return
    stopSpeaking()
    setNote('')
    // A new take replaces the one that waited.
    kept.current.drop()
    const r = new Recorder()
    recorder.current = r
    setVoice('opening')
    void haptic('medium')
    try {
      const result = await r.start(
        (level) => meter.current?.style.setProperty('--level', String(Math.min(1, level * 6))),
        // A full take becomes an editable draft, just like one stopped by hand.
        () => recorder.current === r && void finishVoice(),
        () => { if (recorder.current === r) cancelVoice() },
      )
      if (result === 'permission-granted' && recorder.current === r) {
        recorder.current = null
        setVoice('idle')
        setNote(t('chat.microfonoListo'))
      } else if (recorder.current === r) setVoice('recording')
    } catch {
      r.cancel()
      if (recorder.current !== r) return
      recorder.current = null
      setVoice('idle')
      setNote(t('chat.sinMicrofono'))
    }
  }

  const finishVoice = async () => {
    const r = recorder.current
    if (!r) return
    recorder.current = null
    const take = r.stop()
    if (!take) {
      setVoice('idle')
      setNote(t('chat.noTeOi'))
      return
    }
    await writeDown(take)
  }

  /** Writes a take down: the first time, or again after a failure (a failed upload keeps its audio for that). */
  const writeDown = async (take: Take) => {
    const where = conversationId
    const request = ++voiceRequest.current
    const here = () => conversation.current === where && voiceRequest.current === request
    setVoice('transcribing')
    try {
      const done = await dictate(kept.current, take, where, transcribe, here)
      if ('gone' in done) return
      if ('failed' in done) {
        const why = ownWords(done.failed, 'chat.noPudeEscribirLoQueDijiste')
        setNote(why)
        setRetryNote(why)
        return
      }
      const said = done.said.replace(/\s+/g, ' ').trim()
      const next = withDictation(draftText.current, said)
      if (!next) setNote(t('chat.noTeEntendi'))
      else if (guardOf(said) || guardOf(next)) setNote(t('chat.dictadoPrivado'))
      else {
        change(next)
        spoken.current.push([next.length - said.length, next.length])
        requestAnimationFrame(() => {
          if (!here()) return
          field.current?.focus({ preventScroll: true })
          field.current?.setSelectionRange(next.length, next.length)
        })
      }
    } catch (e) {
      if (here()) setNote(ownWords(e, 'chat.noPudeEscribirLoQueDijiste'))
    } finally {
      if (here()) setVoice('idle')
    }
  }

  const retryVoice = () => {
    if (voice !== 'idle') return
    const again = kept.current.takeOut(conversationId)
    setNote('')
    if (again) void writeDown(again)
  }

  const discardVoice = () => {
    kept.current.drop()
    setNote('')
  }

  useEffect(() => {
    if (voice === 'idle') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      cancelFromControl()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [voice, cancelFromControl])

  const mic = useDictationButton(voice, startVoice, finishVoice, cancelVoice, () => recorder.current?.awaitingPermission === true)

  const placeholder = locked ? t('choiceCard.respuestaPrivada') : running ? t('chat.anadeAlgo') : t('chat.escribeleA', { name: agentName })

  return (
    <div className="composer-wrap">
      <div className="composer-in">
        {tray}
        {/* The live region is always in the page; only its text comes and goes (a region that appears with its text is not announced). */}
        <div role="status" aria-live="polite">
          {(note || codeTo || (secret && !locked)) && (
            <p className="composer-note">
              {note || (codeTo ? t('chat.codigoIraA', { place: codeTo }) : t(providerKeyIn(text) ? 'chat.pareceUnaLlave' : 'chat.pareceUnaClave'))}
              {note !== '' && note === retryNote && voice === 'idle' && (
                <span className="composer-retry">
                  <button type="button" className="round small" aria-label={t('chat.reintentarDictado')} title={t('chat.reintentarDictado')} onClick={retryVoice}>
                    <Icon name="retry" size={14} />
                  </button>
                  <button type="button" className="round small" aria-label={t('chat.descartarDictado')} title={t('chat.descartarDictado')} onClick={discardVoice}>
                    <Icon name="close" size={14} />
                  </button>
                </span>
              )}
            </p>
          )}
        </div>
        {queuedCount > 0 && (
          <p className="composer-queue" role="status" aria-live="polite">
            <span className="composer-queue-dot" aria-hidden="true" />
            <span>{t('chat.enColaUnoOMas', { n: queuedCount })}</span>
          </p>
        )}
        <form
          className={`composer${voice !== 'idle' ? ' talking' : ''}${sentPulse ? ' sent' : ''}${queuedCount > 0 ? ' has-queue' : ''}`}
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
          onDragOver={(e) => {
            if ([...e.dataTransfer.types].includes('Files')) e.preventDefault()
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return
            e.preventDefault()
            e.stopPropagation()
            void add(e.dataTransfer.files)
          }}
        >
          {(images.length > 0 || docs.length > 0 || pointed.length > 0) && (
            <ul className="attached" aria-label={t('chat.adjuntos')}>
              {images.map((img, i) => (
                <li key={`i${i}`}>
                  {img.mime === 'image/heic' ? <span className="attached-none"><Icon name="image" size={18} /></span> : <img src={img.preview} alt="" draggable={false} />}
                  <button type="button" aria-label={t('chat.quitarImagen')} onClick={() => setImages(images.filter((_, k) => k !== i))}>
                    <Icon name="close" size={11} />
                  </button>
                </li>
              ))}
              {docs.map((doc, i) => (
                <li key={`d${i}`} className="attached-doc">
                  <DocChip doc={doc} />
                  <button type="button" aria-label={t('chat.quitarArchivo', { name: doc.name })} onClick={() => setDocs(docs.filter((_, k) => k !== i))}>
                    <Icon name="close" size={11} />
                  </button>
                </li>
              ))}
              <FieldChips refs={pointed.map((p) => p.shown)} onRemove={(i) => setPointed(pointed.filter((_, k) => k !== i))} />
            </ul>
          )}
          {voice === 'idle' ? (
            <button type="button" className="round" aria-label={t('chat.adjuntar')} title={t('chat.adjuntar')} disabled={disabled || (images.length >= IMAGE_LIMIT && docs.length >= FILE_LIMIT)} onClick={() => files.current?.click()}>
              <AnswerArt act="attach" size={22} />
            </button>
          ) : (
            <button type="button" className="round" aria-label={t('chat.cancelar')} title={t('chat.cancelar')} onClick={cancelFromControl}>
              <Icon name="close" />
            </button>
          )}
          <input
            ref={files}
            type="file"
            accept={ACCEPT}
            multiple
            hidden
            tabIndex={-1}
            onChange={(e) => {
              void add(e.target.files)
              e.target.value = ''
            }}
          />
          {face.voiceBar ? (
            <div className="voice" role="status">
              <span ref={meter} className="voice-meter" data-recording={voice === 'recording' || undefined} aria-hidden="true" />
              {voice === 'opening' ? t('chat.abriendoMicrofono') : voice === 'recording' ? t('chat.teEscucho') : t('chat.escribiendoLoQueDijiste')}
            </div>
          ) : (
            <textarea
              ref={field}
              rows={1}
              value={text}
              disabled={disabled}
              maxLength={100_000}
              placeholder={placeholder}
              aria-label={t('chat.mensajePara', { name: agentName })}
              enterKeyHint={mobileLayout ? 'enter' : 'send'}
              autoCapitalize="sentences"
              onChange={(e) => change(e.target.value)}
              onPointerDown={(e) => {
                if (!mobileSelection.current) return
                if (e.isPrimary && (e.pointerType === 'touch' || e.pointerType === 'pen')) {
                  touchStart.current = { x: e.clientX, y: e.clientY, at: performance.now() }
                } else mobileSelection.current = undefined
              }}
              onPointerUp={(e) => {
                const start = touchStart.current
                if (start && (performance.now() - start.at > 550 || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10)) mobileSelection.current = undefined
                touchStart.current = undefined
              }}
              onPointerCancel={() => { mobileSelection.current = undefined; touchStart.current = undefined }}
              onContextMenu={() => { mobileSelection.current = undefined }}
              onClick={(e) => {
                const restore = mobileSelection.current
                mobileSelection.current = undefined
                const el = e.currentTarget
                if (!restore || restore.view !== viewKey || locked || el.value !== readDraft(viewKey, incognito, conversationId)) return
                el.focus({ preventScroll: true })
                el.setSelectionRange(restore.range.start, restore.range.end, restore.range.direction)
              }}
              onSelect={(e) => {
                if (locked || selectionToRestore.current || mobileSelection.current) return
                const el = e.currentTarget
                selectDraft(viewKey, incognito, conversationId, el.value, { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection })
              }}
              onKeyDown={(e) => {
                // On the phone the return key writes a new line and the button sends; Cmd or Ctrl+Return sends there too.
                if (!sendsOnKey({ key: e.key, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing }, mobileLayout)) return
                e.preventDefault()
                void send()
              }}
              onPaste={(e) => {
                // A picture or a file copied somewhere else; plain words are pasted as words.
                const pasted = [...e.clipboardData.files]
                if (!pasted.length) return
                e.preventDefault()
                void add(pasted)
              }}
            />
          )}
          <div className="composer-go">
            {face.stop && (
              <button type="button" className="round halt" aria-label={t('chat.detener')} title={t('chat.detener')} onClick={onStop}>
                {/* While Faro works, the light of its beam goes round the button that stops it. */}
                <span className="halt-ring" aria-hidden="true" />
                <AnswerArt act="stop" size={18} />
              </button>
            )}
            <button
              key="microphone"
              ref={microphone}
              type="button"
              className={`round${voice === 'recording' ? ' dictation-finish' : ''}`}
              aria-label={voice === 'recording' ? t('quick.terminarDictado') : t('chat.hablar')}
              title={voice === 'recording' ? t('quick.terminarDictado') : t('chat.hablarComo')}
              aria-pressed={voice === 'recording'}
              disabled={disabled || voice === 'transcribing'}
              {...mic}
              onContextMenu={e => e.preventDefault()}
            >
              {voice === 'recording' ? t('chat.finDictado') : <AnswerArt act="speak" size={22} />}
            </button>
            {face.go === 'send' && (
              <button key="send" type="submit" className="round send" aria-label={t('chat.enviar')} title={t('chat.enviar')} disabled={disabled}>
                <AnswerArt act="send" size={22} />
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  )
})
