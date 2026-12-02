import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { sendsOnKey } from '../components/chat/composer-keys.ts'
import { clearDraft, migrateTrunkDraft, readDraft, writeDraft } from '../api/drafts.ts'
import { ownWords } from '../api/failed.ts'
import { haptic, mobileLayout, platform } from '../api/platform.ts'
import { Recorder, stopSpeaking, transcribe } from '../api/voice.ts'
import { ACCEPT, FILE_LIMIT, FILE_MAX_BYTES, IMAGE_LIMIT, pickAttachments, type DocKind, type Refusal } from '../components/chat/attach.ts'
import { addPointed, type Pointed } from '../components/chat/refs.ts'
import { composerFace, type VoicePhase } from '../components/chat/turn.ts'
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
 *    again. What she said is written down by the Mac and sent. If the microphone cannot start, one sentence says so.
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
/** Held this long, the microphone is «hold to talk»; let go sooner and it keeps listening until tapped again. */
const HOLD_MS = 450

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
  const recorder = useRef<Recorder | null>(null)
  const downAt = useRef(0)
  const conversation = useRef(conversationId)
  conversation.current = conversationId
  const draftView = useRef(viewKey)
  draftView.current = viewKey
  const previousView = useRef<string | undefined>(undefined)
  const hidden = useRef(incognito)
  hidden.current = incognito

  // Each conversation keeps what she was writing in it.
  useLayoutEffect(() => {
    if (!conversationId && previousView.current === viewKey) return
    const sameView = previousView.current === viewKey
    previousView.current = conversationId ? viewKey : undefined
    // A route can change underneath the same editor while a send is in flight.
    // Keep its selection and attachments; the real recipient still controls draft privacy.
    const restored = conversationId ? readDraft(viewKey, incognito, conversationId) : ''
    if (sameView && !incognito && !locked) return
    setText(restored)
    setImages([])
    setDocs([])
    setPointed([])
    setNote('')
  }, [conversationId, viewKey, incognito, locked])

  useEffect(() => {
    if (legacyTrunkId && viewKey && conversationId && !incognito && !locked &&
        migrateTrunkDraft(legacyTrunkId, viewKey, conversationId)) {
      setText(readDraft(viewKey, false, conversationId))
    }
  }, [legacyTrunkId, viewKey, conversationId, incognito, locked])

  useEffect(() => {
    return () => {
      recorder.current?.cancel()
      recorder.current = null
      setVoice('idle')
      // Leaving the chat lets go of the audio that waited for a retry.
      kept.current.drop()
      setRetryNote(null)
      clearTimeout(sentTimer.current)
      setSentPulse(false)
    }
  }, [viewKey, incognito])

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

  useImperativeHandle(
    ref,
    () => ({
      fill: (value) => {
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
      say: setNote,
    }),
    [],
  )

  const change = (value: string) => {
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
      ? (s.messages?.[conversationId] ?? []).filter((m) => m.role === 'user' && !m.failed && (m.queued || m.pending)).length
      : 0,
  )
  const online = useStore((s) => s.conn === 'online')
  const codeTo = waiting && codeInChat(text) ? codePlace(waiting) : undefined
  const hasContent = !!text.trim() || images.length > 0 || docs.length > 0 || pointed.length > 0
  const disabled = !conversationId || locked || (platform === 'mobile' && !online)
  const face = composerFace({ running, hasContent, voice, phone: mobileLayout })

  const send = async () => {
    const value = text.trim()
    if (disabled || (!value && !images.length && !docs.length && !pointed.length)) return
    const shots = images
    const papers = docs
    const refs = pointed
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
      ok = await onSend({ text: value, images: shots.map(({ mime, data, preview }) => ({ mime, data, preview })), files: papers, ...(refs.length ? { refs } : {}), ...(codeTo && waiting ? { codeWait: waiting.id } : {}) }, false)
    } catch {
      ok = false
    }
    // It could not even be handed over: her words go back where they were — unless she is somewhere else by now,
    // has started writing again, or they are a secret (those never return to a field).
    if (!ok && draftView.current === viewKey && conversation.current === conversationId && !isVaultSecretText(value) && !codeTo) {
      setText((now) => now || value)
      setImages((now) => (now.length ? now : shots))
      setDocs((now) => (now.length ? now : papers))
      setPointed((now) => (now.length ? now : refs))
    }
  }

  // ── The voice ──

  const cancelVoice = useCallback(() => {
    recorder.current?.cancel()
    recorder.current = null
    setVoice('idle')
  }, [])

  const startVoice = async () => {
    if (recorder.current || disabled) return
    stopSpeaking()
    setNote('')
    // A new take replaces the one that waited.
    kept.current.drop()
    const r = new Recorder()
    recorder.current = r
    setVoice('recording')
    void haptic('medium')
    try {
      await r.start(
        (level) => meter.current?.style.setProperty('--level', String(Math.min(1, level * 6))),
        // The longest take: it ends and is sent as if she had stopped it.
        () => recorder.current === r && void finishVoice(),
      )
    } catch {
      if (recorder.current === r) {
        recorder.current = null
        setVoice('idle')
      }
      r.cancel()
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
    setVoice('transcribing')
    try {
      const done = await dictate(kept.current, take, where, transcribe, () => conversation.current === where)
      if ('gone' in done) return
      if ('failed' in done) {
        const why = ownWords(done.failed, 'chat.noPudeEscribirLoQueDijiste')
        setNote(why)
        setRetryNote(why)
        return
      }
      const said = done.said.replace(/\s+/g, ' ').trim()
      if (!said) setNote(t('chat.noTeEntendi'))
      else await onSend({ text: said, images: [], files: [] }, true)
    } catch (e) {
      if (conversation.current === where) setNote(ownWords(e, 'chat.noPudeEscribirLoQueDijiste'))
    } finally {
      if (conversation.current === where) setVoice('idle')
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
    if (voice !== 'recording') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      cancelVoice()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [voice, cancelVoice])

  const micDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || voice !== 'idle') return
    downAt.current = performance.now()
    // The release counts wherever the finger ends up.
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {}
    void startVoice()
  }
  const micUp = () => {
    // Held: letting go ends it. A tap leaves it listening until the next tap.
    if (voice === 'recording' && downAt.current && performance.now() - downAt.current > HOLD_MS) void finishVoice()
  }
  const micClick = (e: React.MouseEvent) => {
    // The click that ends the press that started it is not a second tap.
    if (e.detail !== 0 && performance.now() - downAt.current < HOLD_MS + 60) return
    if (voice === 'idle') {
      // From the keyboard (↩ or Space on the button): tap to talk, the same key again to send.
      downAt.current = 0
      void startVoice()
    } else if (voice === 'recording') void finishVoice()
  }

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
          ) : voice === 'recording' ? (
            <button type="button" className="round" aria-label={t('chat.cancelar')} title={t('chat.cancelar')} onClick={cancelVoice}>
              <Icon name="close" />
            </button>
          ) : (
            <span className="round-gap" />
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
              <span ref={meter} className="voice-meter" aria-hidden="true" />
              {voice === 'recording' ? t('chat.teEscucho') : t('chat.escribiendoLoQueDijiste')}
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
            {face.go === 'send' ? (
              <button key="send" type="submit" className="round send" aria-label={t('chat.enviar')} title={t('chat.enviar')} disabled={disabled}>
                <AnswerArt act="send" size={22} />
              </button>
            ) : (
              <button
                key="microphone"
                type="button"
                className={`round${voice === 'recording' ? ' send' : ''}`}
                aria-label={voice === 'recording' ? t('chat.terminarYEnviar') : t('chat.hablar')}
                title={voice === 'recording' ? t('chat.terminarYEnviar') : t('chat.hablarComo')}
                aria-pressed={voice === 'recording'}
                disabled={disabled || voice === 'transcribing'}
                onPointerDown={micDown}
                onPointerUp={micUp}
                onPointerCancel={micUp}
                onClick={micClick}
              >
                {voice === 'recording' ? <Icon name="check" /> : <AnswerArt act="speak" size={22} />}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  )
})
