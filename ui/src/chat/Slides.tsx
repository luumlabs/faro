import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { answerAsk, LooksSecret, pendingNow } from '../api/asks.ts'
import { choiceOnly, isVaultOption, protectsConversation, vaultReviewRequired } from '../api/ask-policy.ts'
import { ownWords } from '../api/failed.ts'
import { haptic } from '../api/platform.ts'
import { sendMessage, useStore, type Message } from '../api/store.ts'
import { ControlArt } from '../art/ControlArt.tsx'
import { Wash } from '../art/Wash.tsx'
import { chapterWord, coverScene, quoteSize, skyClass, type CoverScene } from '../components/chat/visual/deck.ts'
import { choiceState, galleryImages, galleryMode, isImageId, linkCards } from '../components/chat/visual/read.ts'
import type { Chart, Slide, StepsChart, Tone } from '../components/chat/visual/types.ts'
import { t } from '../i18n/index.ts'
import { Safe } from '../ui/Safe.tsx'
import { useVisualMessage } from './context.ts'
import { LinkCards } from './Links.tsx'
import { Gallery, Picture, PictureViewer } from './Media.tsx'
import { Track } from './Outline.tsx'
import { Horizon, SlideMark } from './SlideArt.tsx'
import { Agenda, Bullets, Cards, Column, Figures, Kicker, Line, VersusPanel } from './SlideParts.tsx'

/*
 * The slides of a deck (show_slides), each on its sheet: a cover, a section, points, two columns, a picture, a quote,
 * figures, a chart or a table, an agenda, a split editorial panel, cards, steps, versus, a callout, a gallery, links,
 * a question she can answer in place (with options or her own words), and a closing. The deck that holds them and lets
 * her pass from one to the next is chat/Deck.tsx; their look, styles/deck.css; the parts they are made of,
 * chat/SlideParts.tsx; and the hand that draws their marks, art/slide-art.ts.
 *
 * A slide is a sheet of the notebook, not a template: paper, a wash that belongs to what it says, the title in serif,
 * hairlines and brushes where a box would be, and marks drawn by hand where a badge or an icon would be.
 *
 * Everything on a slide comes from outside this app's own code: it is plain text (React text nodes, never HTML), its
 * only pictures are the conversation's own by their id, and a slide that breaks on a shape nobody expected is an
 * empty sheet, not a broken deck. Its speaker notes are never drawn here: only the deck seen large shows them.
 */

/** Watercolour wash scene for a callout's semantic tone. */
function calloutScene(tone: Tone | undefined): CoverScene {
  if (tone === 'accent' || tone === 'warning') return 'dawn'
  if (tone === 'bad') return 'dusk'
  if (tone === 'good') return 'tide'
  return 'still'
}

/**
 * A slide's picture: one of the conversation's, seen large with a tap. With `natural` the print takes the picture's own
 * shape (`--shape`, once it is loaded), so that a picture shown whole sits in its paper margin and nothing else: no flat
 * band above and below it.
 */
function Photo({ image, caption, natural = false }: { image: unknown; caption?: string; natural?: boolean }) {
  const [open, setOpen] = useState(false)
  const [shape, setShape] = useState<number>()
  if (!isImageId(image)) return null
  const picture = { id: image, mime: '', caption }
  return (
    <div className="slide-photo" style={natural && shape ? ({ '--shape': String(shape) } as CSSProperties) : undefined}>
      <Picture image={picture} onOpen={() => setOpen(true)} onShape={natural ? setShape : undefined} />
      {open && <PictureViewer images={[picture]} onClose={() => setOpen(false)} />}
    </div>
  )
}

interface ChoiceOption {
  id?: string
  label: string
  detail?: string
  recommended?: boolean
}

type LocalReply = { kind: 'option' | 'text'; value: string }

/**
 * Bounded session memory of choice-slide replies so answers survive Deck virtualization (unmounting off-screen
 * slides) and stay synchronized between the inline Strip and the Large presenter view without allowing duplicates.
 */
const MAX_LOCAL_REPLIES = 200
const localReplies = new Map<string, LocalReply>()
const inFlightReplies = new Set<string>()
const replyListeners = new Set<() => void>()

function readLocalReply(key: string): LocalReply | undefined {
  return key ? localReplies.get(key) : undefined
}

function writeLocalReply(key: string, reply: LocalReply): void {
  if (!key) return
  if (localReplies.has(key)) localReplies.delete(key)
  else if (localReplies.size >= MAX_LOCAL_REPLIES) {
    const oldest = localReplies.keys().next().value
    if (oldest !== undefined) localReplies.delete(oldest)
  }
  localReplies.set(key, reply)
  for (const notify of replyListeners) notify()
}

const norm = (v: string) => v.trim().toLowerCase()

/** Whether a message shows a question without a card of its own that offers `label`: another slide she may have answered. */
function offers(m: Message, label: string): boolean {
  const v = m.visual as { kind?: string; deck?: { slides?: unknown } } | undefined
  const slides = v?.kind === 'deck' && Array.isArray(v.deck?.slides) ? (v.deck.slides as Slide[]) : []
  return slides.some((s) => s?.layout === 'choice' && !s.ask && Array.isArray(s.options) && s.options.some((o) => norm(String(o?.label ?? '')) === norm(label)))
}

/**
 * What she answered a question without a card of its own: her first message in the conversation after the one that
 * showed it, when it is one of its options (tapping one sends its words). A reload, or another screen, has no memory of
 * the tap, only the conversation. Her first message decides: if she said something else, she passed the question by,
 * and the same words said later, to something else, are not its answer. A later question that offers those words is
 * the one she answered. A failed message is not an answer: it can be tried again.
 */
function spokenAfter(list: Message[] | undefined, shown: string | undefined, labels: string[]): string | undefined {
  const at = list && shown ? list.findIndex((m) => m.id === shown) : -1
  if (!list || at < 0) return undefined
  const hers = list.findIndex((m, i) => i > at && m.role === 'user' && !m.failed)
  if (hers < 0) return undefined
  const hit = labels.find((l) => norm(l) === norm(list[hers]!.content))
  if (!hit) return undefined
  for (let i = at + 1; i < hers; i++) if (offers(list[i]!, hit)) return undefined
  return hit
}

/**
 * Whether another question of the deck offers the same answers: her words in the conversation cannot say which of the
 * two they answered, so neither is taken from them.
 */
export function sharesAnswers(slides: readonly Slide[], i: number): boolean {
  const own = slides[i]
  if (own?.layout !== 'choice' || own.ask) return false
  const words = (c: Extract<Slide, { layout: 'choice' }>) => (Array.isArray(c.options) ? c.options.map((o) => norm(String(o?.label ?? ''))).sort().join('|') : '')
  return slides.some((o, j) => j !== i && o.layout === 'choice' && !o.ask && words(o) === words(own))
}

/**
 * A question as an editorial slide: watercolour paper wash, crisp ink option cards (carrying both label and detail,
 * with a soft brush highlight on the recommended option), and a discreet line right below so she can also answer in
 * her own words — either answering the linked `ask_person` question or replying straight into the conversation.
 */
function ChoiceBlock({ slide, twin }: { slide: Extract<Slide, { layout: 'choice' }>; twin: boolean }) {
  const message = useVisualMessage()
  const ask = useStore((s) => (slide.ask && Array.isArray(s?.asks) ? s.asks.find((a) => a.id === slide.ask) : undefined))
  const owed = !!ask && pendingNow(ask)
  const directConversationId = (message as { conversationId?: string } | undefined)?.conversationId
  const conversationId = useStore((s) => {
    if (directConversationId) return directConversationId
    if (!message?.id || !s?.messages || typeof s.messages !== 'object') return undefined
    for (const [cid, list] of Object.entries(s.messages)) {
      if (Array.isArray(list) && list.some((m) => m.id === message.id)) return cid
    }
    return undefined
  })
  const conversationLocked = useStore((s) => !!conversationId && Array.isArray(s?.asks) && s.asks.some((a) => protectsConversation(a, conversationId)))
  const saved = choiceState(slide)
  const slideOpts: ChoiceOption[] = Array.isArray(slide.options) ? slide.options.filter((o) => !!o && typeof o.label === 'string') : []
  const spoken = useStore((s) => (slide.ask || twin || !conversationId ? undefined : spokenAfter(s.messages[conversationId], message?.id, slideOpts.map((o) => o.label))))
  const replyKey = slide.ask
    ? `ask:${slide.ask}`
    : conversationId
      ? `chat:${conversationId}:${message?.id ?? ''}:${slide.title}:${slideOpts.map((o) => o.label).join('|')}`
      : ''

  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState('')
  const [localReplyState, setLocalReplyState] = useState<LocalReply | undefined>(() => readLocalReply(replyKey))
  const [freeText, setFreeText] = useState('')
  const [error, setError] = useState('')
  const [asWritten, setAsWritten] = useState(false)
  const inFlight = useRef(false)

  useEffect(() => {
    setLocalReplyState(readLocalReply(replyKey))
    if (!replyKey) return
    const sync = () => setLocalReplyState(readLocalReply(replyKey))
    replyListeners.add(sync)
    return () => {
      replyListeners.delete(sync)
    }
  }, [replyKey])

  const localReply = (replyKey ? readLocalReply(replyKey) : undefined) ?? localReplyState
  const recordReply = (reply: LocalReply) => {
    if (replyKey) writeLocalReply(replyKey, reply)
    setLocalReplyState(reply)
  }

  const source: ChoiceOption[] =
    slide.ask && ask
      ? ask.options.map((o) => {
          const match = slideOpts.find((s) => (s.id && s.id === o.id) || norm(s.label) === norm(o.label))
          const rawDetail = (o as { detail?: unknown }).detail
          return {
            id: o.id,
            label: o.label,
            detail: (typeof rawDetail === 'string' && rawDetail.trim() ? rawDetail : undefined) || match?.detail,
            recommended: o.recommended ?? match?.recommended,
          }
        })
      : slideOpts
  const options = [...source.filter((o) => o.recommended), ...source.filter((o) => !o.recommended)].slice(0, 4)
  const question = (slide.ask && ask?.question) || slide.title
  const why = slide.ask && ask ? ask.why : slide.subtitle
  const cover = coverScene(question || 'choice')

  // Fail-closed before the canonical ask hydrates: honour vault option hints on the slide and keep free text closed
  // until the hydrated ask confirms neither `vaultReviewRequired` nor `choiceOnly`.
  const slideHasVault = slideOpts.some((o) => typeof o.id === 'string' && isVaultOption(o.id))
  const review = (!!ask && vaultReviewRequired(ask)) || (!!slide.ask && !ask && slideHasVault)
  const openAsk = !!slide.ask && (ask ? pendingNow(ask) : saved?.status === 'open' && !saved.later)
  const status = ask?.status ?? saved?.status
  const freeAnswer = ask?.answer?.text || saved?.text || (localReply?.kind === 'text' ? localReply.value : undefined)
  const chosenOptionId = ask?.answer?.option || saved?.option || undefined
  const chosenLabel =
    (ask?.answer?.option ? ask.answer.label || options.find((o) => o.id === ask.answer!.option)?.label : undefined) ||
    (!saved?.text ? saved?.label : undefined) ||
    (saved?.option ? options.find((o) => o.id === saved.option)?.label : undefined) ||
    (localReply?.kind === 'option' ? localReply.value : undefined) ||
    spoken

  const closed =
    status === 'expired'
      ? t('choiceCard.estaPreguntaCaduco')
      : status === 'withdrawn'
        ? t('chat.preguntaRetirada')
        : (ask ? ask.later : saved?.later) && status === 'open'
          ? t('choiceCard.loDejamosParaMasTarde')
          : freeAnswer
            ? t('visual.respondiste', { text: freeAnswer })
            : chosenLabel
              ? t('chat.elegisteLabel', { label: chosenLabel })
              : ''

  const directInteractive = !slide.ask && !!conversationId && !conversationLocked && !localReply && !spoken
  const canAnswer = !review && !localReply && (slide.ask ? openAsk : directInteractive)
  const canFreeText = canAnswer && (!slide.ask || (!!ask && !choiceOnly(ask)))

  const isChosen = (o: ChoiceOption) => {
    if (chosenOptionId && o.id === chosenOptionId) return true
    if (chosenLabel && norm(o.label) === norm(chosenLabel)) return true
    return false
  }

  const choose = async (o: ChoiceOption) => {
    if (!canAnswer || busy || inFlight.current || (replyKey && inFlightReplies.has(replyKey))) return
    if (slide.ask && !o.id) return
    const key = o.id ?? o.label
    inFlight.current = true
    if (replyKey) inFlightReplies.add(replyKey)
    setBusy(true)
    setPicking(key)
    setError('')
    try {
      if (slide.ask) {
        await answerAsk(slide.ask, { option: o.id! })
        recordReply({ kind: 'option', value: o.label })
      } else if (conversationId) {
        const ok = await sendMessage(conversationId, { text: o.label, images: [] })
        if (ok === false) throw new Error(t('chat.noPudeResponder'))
        recordReply({ kind: 'option', value: o.label })
      }
      void haptic('success')
    } catch (e) {
      setPicking('')
      setError(ownWords(e, 'chat.noPudeResponder'))
    } finally {
      inFlight.current = false
      if (replyKey) inFlightReplies.delete(replyKey)
      setBusy(false)
    }
  }

  /** Her words; `plain`: as she wrote them («Enviar tal cual»), after this slide held them as a password. */
  const replyText = async (e: FormEvent | null, plain = false) => {
    e?.preventDefault()
    const clean = freeText.trim()
    if (!clean || !canFreeText || busy || inFlight.current || (replyKey && inFlightReplies.has(replyKey))) return
    inFlight.current = true
    if (replyKey) inFlightReplies.add(replyKey)
    setBusy(true)
    setError('')
    setAsWritten(false)
    try {
      if (slide.ask) {
        await answerAsk(slide.ask, plain ? { text: clean, plain: true } : { text: clean })
        recordReply({ kind: 'text', value: clean })
      } else if (conversationId) {
        const ok = await sendMessage(conversationId, { text: clean, images: [] })
        if (ok === false) throw new Error(t('chat.noPudeResponder'))
        recordReply({ kind: 'text', value: clean })
      }
      setFreeText('')
      void haptic('success')
    } catch (err) {
      setError(ownWords(err, 'chat.noPudeResponder'))
      // They read as a password and stayed in the field: the sentence that says so can send them as she wrote them.
      setAsWritten(err instanceof LooksSecret && err.asWritten)
    } finally {
      inFlight.current = false
      if (replyKey) inFlightReplies.delete(replyKey)
      setBusy(false)
    }
  }

  const hasChosen = options.some(isChosen)

  return (
    <>
      <Wash scene="dawn" seed={cover.seed} className={skyClass('dawn', 'slide-choice-wash')} />
      {/* A question of hers shown here is its own card: while it waits for her, «Te toca» (chat/Needs.tsx) finds it by this mark. */}
      <div className={`vis-choice slide-choice${busy ? ' busy' : ''}`} data-needs={owed ? `ask:${slide.ask}` : undefined} tabIndex={owed ? -1 : undefined}>
        <Kicker>{t('visual.tuEleccion')}</Kicker>
        <h3 className="slide-title">{question}</h3>
        {why && <p className="slide-sub">{why}</p>}
        {review ? (
          <p className="vis-sub">{t('choiceCard.vaultOpenFullReview')}</p>
        ) : (
          <>
            {options.length > 0 && (
              <div className="slide-choice-grid" data-n={options.length} role="group" aria-label={question}>
                {options.map((o, i) => {
                  const key = o.id ?? `${i}:${o.label}`
                  const selected = isChosen(o)
                  const activePick = picking === (o.id ?? o.label)
                  const cls = [
                    'slide-choice-opt',
                    o.recommended ? 'is-recommended' : '',
                    selected ? 'is-chosen' : '',
                    activePick ? 'is-picking' : '',
                    !canAnswer && hasChosen && !selected ? 'is-dim' : '',
                    !canAnswer ? 'is-static' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                  const content = (
                    <>
                      <span className="slide-choice-mark" aria-hidden="true">
                        <ControlArt name={selected || activePick ? 'picked' : 'ring'} />
                      </span>
                      <span className="slide-choice-body">
                        <span className="slide-choice-head">
                          <span className="slide-choice-label">{o.label}</span>
                          {o.recommended && <span className="slide-choice-rec">{t('visual.recomendada')}</span>}
                        </span>
                        {o.detail && <span className="slide-choice-detail">{o.detail}</span>}
                      </span>
                    </>
                  )
                  return canAnswer ? (
                    <button key={key} type="button" className={cls} style={{ '--i': i } as CSSProperties} disabled={busy || (!!slide.ask && !o.id)} onClick={() => void choose(o)}>
                      {content}
                    </button>
                  ) : (
                    <div key={key} className={cls} style={{ '--i': i } as CSSProperties}>
                      {content}
                    </div>
                  )
                })}
              </div>
            )}
            {canFreeText && (
              <form className="slide-choice-say" onSubmit={(e) => void replyText(e)}>
                <input
                  type="text"
                  className="slide-choice-input"
                  value={freeText}
                  onChange={(e) => {
                    setFreeText(e.target.value)
                    // Changed words are not the ones it held: the offer to send those as written goes with its sentence.
                    if (asWritten) {
                      setAsWritten(false)
                      setError('')
                    }
                  }}
                  placeholder={t('visual.oDiselo')}
                  aria-label={t('visual.oDiselo')}
                  disabled={busy}
                />
                <button type="submit" className="slide-choice-send" aria-label={t('visual.enviarRespuesta')} title={t('visual.enviarRespuesta')} disabled={busy || !freeText.trim()}>
                  <ControlArt name="next" className="ex-24" />
                </button>
              </form>
            )}
            {closed && (
              <p className="vis-closed slide-choice-done" role="status">
                <SlideMark name="stepDone" className="slide-choice-done-mark" />
                <span>{closed}</span>
              </p>
            )}
          </>
        )}
        {error && (
          <p className="ask-error" role="alert">
            {error}
            {asWritten && (
              <>
                {' '}
                <button type="button" className="link" disabled={busy || !freeText.trim()} onClick={() => void replyText(null, true)}>
                  {t('chat.enviarTalCual')}
                </button>
              </>
            )}
          </p>
        )}
      </div>
    </>
  )
}

/**
 * One slide, on its sheet. A cover carries a wash of watercolour, or its picture; a slide with a picture sets it
 * beside its words on a wide sheet and over them on a narrow one (deck.css). The letter is sized in `em`, so the
 * same slide reads larger when the deck is seen large.
 *
 * A slide that carries a chart, a table, a timeline or a comparison draws it as a piece of a board does: `piece` is
 * the board's own drawing of it (chat/Visual.tsx), handed in so that the two files do not import each other.
 */
export function SlideBlock({ slide, locale, piece, twin = false }: { slide: Slide; locale: string; piece: (chart: Chart) => ReactNode; twin?: boolean }) {
  const s = slide as Slide & Record<string, unknown>
  const title = typeof s.title === 'string' ? s.title : ''
  const sub = typeof s.subtitle === 'string' ? s.subtitle : ''
  const head = (
    <>
      {title && <h3 className="slide-title">{title}</h3>}
      {sub && <p className="slide-sub">{sub}</p>}
    </>
  )
  const pictured = slide.layout !== 'image' && slide.layout !== 'split' && 'image' in slide && isImageId(slide.image)
  let body: ReactNode = null
  switch (slide.layout) {
    case 'choice':
      body = <ChoiceBlock slide={slide} twin={twin} />
      break
    case 'title': {
      // Its own watercolour, from its title: every deck has one, and always the same. By night the cover gives light.
      const cover = coverScene(title)
      body = (
        <>
          {!pictured && <Wash scene={cover.scene} seed={cover.seed} size="large" glow className={skyClass(cover.scene, 'slide-cover-wash')} />}
          <div className="slide-words">
            {slide.kicker && <Kicker>{slide.kicker}</Kicker>}
            {head}
            {slide.byline && <p className="slide-by">{slide.byline}</p>}
          </div>
          <Photo image={slide.image} />
        </>
      )
      break
    }
    case 'section': {
      // A chapter page: its number, its title with the brush of light under it, and a wash of its own behind, softly.
      const chapter = coverScene(title)
      body = (
        <>
          <Wash scene={chapter.scene} seed={chapter.seed} size="large" glow className={skyClass(chapter.scene, 'slide-chapter-wash')} />
          {slide.number && <p className={chapterWord(slide.number) ? 'slide-number word' : 'slide-number'}>{slide.number}</p>}
          {head}
        </>
      )
      break
    }
    case 'bullets':
    case 'closing': {
      const end = coverScene(title)
      body = (
        <>
          <div className="slide-words">
            {head}
            <Bullets bullets={slide.bullets} />
            {slide.layout === 'closing' && slide.contact && <p className="slide-by slide-contact">{slide.contact}</p>}
          </div>
          {slide.layout === 'bullets' && <Photo image={slide.image} />}
          {/* The closing: a still wash rising from below and the horizon over it, the cover's quiet end. */}
          {slide.layout === 'closing' && (
            <>
              <Wash scene="still" seed={end.seed} className="slide-low" />
              <Horizon seed={end.seed} />
            </>
          )}
        </>
      )
      break
    }
    case 'columns':
      body = (
        <>
          {head}
          <div className="vis-columns">
            <Column column={slide.left} />
            <Column column={slide.right} />
          </div>
        </>
      )
      break
    case 'image':
      body = (
        <>
          {head}
          <Photo image={slide.image} caption={slide.caption} natural={slide.fit === 'contain'} />
          {slide.caption && <p className="slide-by">{slide.caption}</p>}
          <Bullets bullets={slide.bullets} />
        </>
      )
      break
    case 'quote':
      body = (
        <>
          {head}
          {/* Her quotation marks are drawn, not typed: two pairs of brush strokes in light under the ink. */}
          <blockquote className="slide-quote" data-size={quoteSize(slide.quote)}>
            <ControlArt name="quoteOpen" className="slide-qmark slide-qopen" />
            {slide.quote}
            <ControlArt name="quoteClose" className="slide-qmark slide-qclose" />
          </blockquote>
          {(slide.author || slide.role) && (
            <p className="slide-by slide-author">
              {slide.author && <span>{slide.author}</span>}
              {slide.role && <span className="slide-role">{slide.role}</span>}
            </p>
          )}
        </>
      )
      break
    case 'metric':
      body = (
        <>
          {head}
          <Figures metrics={slide.metrics} locale={locale} />
          {slide.caption && <p className="slide-by">{slide.caption}</p>}
        </>
      )
      break
    case 'chart':
    case 'table':
    case 'timeline':
    case 'comparison':
      body = (
        <>
          {head}
          {slide.chart && typeof slide.chart === 'object' && piece(slide.chart)}
          {slide.takeaway && <p className="vis-take">{slide.takeaway}</p>}
        </>
      )
      break
    case 'agenda':
      body = (
        <>
          {head}
          <Agenda items={slide.items} current={slide.current} />
        </>
      )
      break
    case 'split': {
      const media = 'chart' in slide && slide.chart && typeof slide.chart === 'object' ? piece(slide.chart) : 'image' in slide ? <Photo image={slide.image} caption={slide.caption} /> : null
      body = (
        <div className="slide-split" data-side={slide.side ?? 'right'}>
          <div className="slide-split-copy">
            {head}
            {slide.text && (
              <p className="slide-split-text">
                <Line text={slide.text} />
              </p>
            )}
            <Figures metrics={slide.metrics} locale={locale} compact />
            <Bullets bullets={slide.bullets} />
            {slide.takeaway && <p className="vis-take">{slide.takeaway}</p>}
          </div>
          <div className="slide-split-media">
            {media}
            {slide.caption && <p className="slide-by">{slide.caption}</p>}
          </div>
        </div>
      )
      break
    }
    case 'cards': {
      const items = Array.isArray(slide.items) ? slide.items.filter((c) => !!c && typeof c === 'object' && typeof c.title === 'string') : []
      body = (
        <>
          {head}
          <Cards items={items} locale={locale} />
          {slide.takeaway && <p className="vis-take">{slide.takeaway}</p>}
        </>
      )
      break
    }
    case 'steps': {
      const items = Array.isArray(slide.items) ? slide.items.filter((it) => !!it && typeof it === 'object' && typeof it.title === 'string') : []
      // A slide's plan is the plan a board draws (chat/Outline.tsx), in the slide's letter: numbered, or a list of what
      // is done and what is not. A «track» is that list running across the sheet when all of its stops fit in a line
      // of the box it stands in (styles/deck.css measures it), and down it otherwise.
      const plan: StepsChart = { type: 'steps', style: slide.style === 'checklist' || slide.style === 'track' ? 'checklist' : 'numbered', items }
      body = (
        <>
          {head}
          <div className="slide-steps-box">
            <Track chart={plan} locale={locale} across={slide.style === 'track'} />
          </div>
          {slide.takeaway && <p className="vis-take">{slide.takeaway}</p>}
        </>
      )
      break
    }
    case 'versus':
      body = (
        <>
          {head}
          <div className="slide-versus">
            <VersusPanel side={slide.left} index={0} />
            <div className="slide-versus-mid" aria-hidden="true">
              <span>{t('visual.vs')}</span>
            </div>
            <VersusPanel side={slide.right} index={1} />
          </div>
          {slide.verdict && (
            <p className="vis-take slide-versus-verdict">
              <Line text={slide.verdict} />
            </p>
          )}
        </>
      )
      break
    case 'callout': {
      const tone = slide.tone ?? 'neutral'
      body = (
        <>
          <Wash scene={calloutScene(slide.tone)} seed={coverScene(title || slide.body || 'callout').seed} className={skyClass(calloutScene(slide.tone), 'slide-callout-wash')} />
          <div className="slide-callout-frame" data-tone={tone}>
            {slide.kicker && <Kicker tone={slide.tone} washed>{slide.kicker}</Kicker>}
            {head}
            {slide.body && (
              <p className="slide-callout-body">
                <Line text={slide.body} />
              </p>
            )}
            <Figures metrics={slide.metrics} locale={locale} compact />
            <Bullets bullets={slide.bullets} />
            {slide.source && <p className="slide-by slide-source">{slide.source}</p>}
          </div>
        </>
      )
      break
    }
    case 'gallery': {
      const imgs = galleryImages(slide.images)
      const mode = galleryMode(slide.mode)
      body = (
        <>
          {head}
          {imgs.length > 0 && <Gallery images={imgs} mode={mode} label={title || t('chat.galeria')} />}
          {slide.caption && <p className="slide-by">{slide.caption}</p>}
          {slide.takeaway && <p className="vis-take">{slide.takeaway}</p>}
        </>
      )
      break
    }
    case 'links': {
      const cards = linkCards(slide.items)
      body = (
        <>
          {head}
          {cards.length > 0 && <LinkCards items={cards} label={title || t('chat.enlaces')} />}
          {slide.caption && <p className="slide-by">{slide.caption}</p>}
          {slide.takeaway && <p className="vis-take">{slide.takeaway}</p>}
        </>
      )
      break
    }
    default:
      body = head
  }
  return (
    <article
      className={`slide${pictured ? ' pictured' : ''}`}
      data-layout={slide.layout}
      data-fit={slide.layout === 'image' ? slide.fit : undefined}
      data-tone={slide.layout === 'callout' ? (slide.tone ?? 'neutral') : undefined}
    >
      {/* A slide that breaks on a shape nobody expected is an empty sheet: the ones around it go on. */}
      <Safe>{body}</Safe>
    </article>
  )
}
