import { useEffect, useState } from 'react'
import { answerAsk, LooksSecret, openCreatedAgent, type Ask } from '../api/asks.ts'
import { askContract, choiceOnly, vaultReviewRequired } from '../api/ask-policy.ts'
import { MODAL_SELECTOR } from '../api/approvals.ts'
import { ownWords } from '../api/failed.ts'
import { haptic } from '../api/platform.ts'
import { toast, useStore } from '../api/store.ts'
import { visible } from '../components/approval-words.ts'
import { suggestedAgentView } from '../components/suggested-agent.ts'
import { Mark } from '../art/Marks.tsx'
import { AnswerArt } from '../art/AnswerArt.tsx'
import { clock, dayShort } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Icon } from './Icon.tsx'

/*
 * Una pregunta de Faro: la frase, por qué la hace si hace falta, y sus respuestas, con la que recomienda primero.
 * Se puede contestar con palabras propias o dejar para más tarde, salvo las que solo admiten botones.
 *
 * Una revisión de cambios en el Cofre es una pregunta distinta: enseña cada cambio entero (qué ficha, de qué
 * cuenta, cómo está y cómo quedaría, o que se borra, con sus sitios y cuándo se guardó) y solo se responde con sus
 * botones, con el sello de la tarjeta que se vio. Si varias fichas encajan con lo que pidió borrar, cada una lleva su
 * «Borrar esta» y ninguna va recomendada: elige ella.
 *
 * Un agente que Faro propone también: su emblema dibujado, su nombre y su línea, lo que podrá usar y sus instrucciones.
 * «Crear» lo crea tal cual (con el sello de la tarjeta que se vio) y abre su chat; «No, gracias» es para siempre en
 * ese tema, y no hay «Más tarde».
 */

/** Lo que estaba escribiendo, por pregunta: si la respuesta no llega, la tarjeta vuelve con sus palabras. */
const kept = new Map<string, string>()

function Sites({ sites }: { sites: string[] }) {
  if (!sites.length) return <span className="faint">{t('choiceCard.vaultNoSites')}</span>
  return (
    <>
      {sites.map((s, i) => (
        <div key={i}>
          <bdi>{visible(s)}</bdi>
        </div>
      ))}
    </>
  )
}

type Picker = { busy: boolean; choose: (option: string) => void }
type Change = NonNullable<Ask['vaultEdit']>['changes'][number]

/** One entry of the review: how it is and how it would be, or that it goes (its sites and when it was saved). */
function VaultChange({ c, picking, option, pick }: { c: Change; picking: boolean; option?: { id: string; label: string }; pick?: Picker }) {
  return (
    <div className="vault-change">
      <p className="vault-item">
        <bdi>{visible(c.name)}</bdi>
        {c.username !== null && (
          <span className="faint">
            {' · '}
            {t('choiceCard.vaultAccount')}: <bdi>{visible(c.username)}</bdi>
          </span>
        )}
      </p>
      {c.remove && (
        <dl className="ask-rows">
          {c.currentSites.length > 0 && (
            <div className="ask-row">
              <dt>{t('choiceCard.vaultSites')}</dt>
              <dd>
                <Sites sites={c.currentSites} />
              </dd>
            </div>
          )}
          {c.savedAt && (
            <div className="ask-row">
              <dt>{t('choiceCard.vaultSavedAt')}</dt>
              <dd>{`${dayShort(c.savedAt)} · ${clock(c.savedAt)}`}</dd>
            </div>
          )}
          {!picking && (
            <div className="ask-row">
              <dt>{t('choiceCard.vaultAfter')}</dt>
              <dd>{t('choiceCard.vaultRemoved')}</dd>
            </div>
          )}
        </dl>
      )}
      {c.pass && <p className="ask-note">{t('choiceCard.vaultFromPass')}</p>}
      {option && pick && (
        <div className="ask-answers">
          <button type="button" className="btn" disabled={pick.busy} aria-label={visible(option.label)} onClick={() => pick.choose(option.id)}>
            {t('choiceCard.vaultPickThis')}
          </button>
        </div>
      )}
      {c.newName !== undefined && (
        <dl className="ask-rows">
          <div className="ask-row">
            <dt>{`${t('choiceCard.vaultName')} · ${t('choiceCard.vaultCurrent')}`}</dt>
            <dd>
              <bdi>{visible(c.name)}</bdi>
            </dd>
          </div>
          <div className="ask-row">
            <dt>{t('choiceCard.vaultAfter')}</dt>
            <dd>
              <bdi>{visible(c.newName)}</bdi>
            </dd>
          </div>
        </dl>
      )}
      {c.sites !== undefined && (
        <>
          <dl className="ask-rows">
            <div className="ask-row">
              <dt>{`${t('choiceCard.vaultSites')} · ${t('choiceCard.vaultCurrent')}`}</dt>
              <dd>
                <Sites sites={c.currentSites} />
              </dd>
            </div>
            <div className="ask-row">
              <dt>{t('choiceCard.vaultAfter')}</dt>
              <dd>
                <Sites sites={c.sites} />
              </dd>
            </div>
          </dl>
          <p className="ask-note">{t('choiceCard.vaultReplaceSites')}</p>
        </>
      )}
    </div>
  )
}

/** «Borrar esta» on each entry of a card that asks her which one to delete. */
const isPick = (id: string) => id.startsWith('vault-pick-')

function VaultChanges({ ask, pick }: { ask: Ask; pick?: Picker }) {
  const review = ask.vaultEdit!
  const picking = !!review.pick
  const removing = review.changes.filter((c) => c.remove).length
  return (
    <section className="vault-changes selectable" aria-label={t('choiceCard.vaultChanges')}>
      {review.changes.map((c, i) => (
        <VaultChange key={c.itemId} c={c} picking={picking} option={picking ? ask.options.find((o) => o.id === `vault-pick-${i}`) : undefined} pick={pick} />
      ))}
      {removing > 0 && !picking && <p className="ask-note">{t('choiceCard.vaultRemoveForGood', { n: removing })}</p>}
    </section>
  )
}

/** El agente que Faro propone, como nacería. */
function SuggestedAgent({ ask }: { ask: Ask }) {
  const view = suggestedAgentView(ask)
  if (!view) return null
  return (
    <section className="ask-agent" aria-label={view.name}>
      <div className="ask-agent-who">
        <Mark mark={view.mark} />
        <div>
          <p className="ask-agent-name">
            <bdi>{view.name}</bdi>
          </p>
          {view.line && (
            <p className="ask-agent-line">
              <bdi>{view.line}</bdi>
            </p>
          )}
        </div>
      </div>
      <p className="ask-agent-can">{view.can}</p>
      {view.delicate && <p className="ask-note">{view.delicate}</p>}
      <details className="ask-agent-more">
        <summary>
          {t('choiceCard.agentInstrucciones')}
          <Icon name="chevron" size={12} className="chev" />
        </summary>
        <p className="selectable">
          <bdi>{view.purpose}</bdi>
        </p>
      </details>
    </section>
  )
}

/** Lo que pasa después de responder a un agente propuesto: su chat, o la palabra de que no se vuelve a proponer. */
function afterSuggestion(fresh: Ask | undefined, choice: Parameters<typeof answerAsk>[1]) {
  if (!('option' in choice)) return
  if (choice.option === 'agent-no') toast(t('choiceCard.agentNoMore'))
  else if (choice.option === 'agent-create') void openCreatedAgent(fresh)
}

function Answers({ ask }: { ask: Ask }) {
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)
  const [error, setError] = useState('')
  // Her words read as a password and did not go: the sentence that says so offers «Enviar tal cual».
  const [asWritten, setAsWritten] = useState(false)
  const [writing, setWriting] = useState(() => !!kept.get(ask.id))
  const [text, setText] = useState(() => kept.get(ask.id) ?? '')
  const buttonsOnly = choiceOnly(ask)
  const review = vaultReviewRequired(ask)
  // A proposed agent is a yes or a no now: «No, gracias» already means not this theme again.
  const noLater = !!ask.agentSuggestion
  // La recomendada va primero; si no recomienda ninguna, la primera.
  const options = [...ask.options].sort((a, b) => Number(b.recommended) - Number(a.recommended))
  const first = options.find((o) => o.recommended) ?? options[0]

  useEffect(() => {
    if (text.trim()) kept.set(ask.id, text)
    else kept.delete(ask.id)
  }, [ask.id, text])

  const answer = async (choice: Parameters<typeof answerAsk>[1]) => {
    if (busy) return
    setBusy(true)
    setPicked('option' in choice ? choice.option : 'later' in choice ? '__later__' : '__text__')
    setError('')
    setAsWritten(false)
    try {
      const fresh = await answerAsk(ask.id, choice, ask.vaultEdit?.token, ask.agentSuggestion?.token)
      kept.delete(ask.id)
      void haptic('success')
      if (ask.agentSuggestion) afterSuggestion(fresh, choice)
    } catch (e) {
      const message = ownWords(e, 'chat.noPudeResponder')
      // Rechazada por el servidor (por ejemplo, porque parecía una contraseña): lo escrito no se guarda para después.
      const status = (e as { status?: number })?.status
      if (typeof status === 'number' && status >= 400 && status < 500) kept.delete(ask.id)
      // It read as a password and never left this screen: her words stay in the field, and the sentence says so there.
      if (e instanceof LooksSecret) setAsWritten(e.asWritten)
      // La tarjeta se va mientras la respuesta viaja y vuelve si no llegó: el motivo se dice donde se vea.
      else toast(ask.question.slice(0, 80), message, 'error')
      setError(message)
      setPicked(null)
      setBusy(false)
    }
  }

  // Una revisión del Cofre que no trae sus cambios no se puede decidir desde aquí.
  if (review && !ask.vaultEdit) return <p className="ask-note">{t('choiceCard.vaultOpenFullReview')}</p>
  // Elegir cuál borrar: cada ficha con su botón, y aquí abajo solo «Ninguna».
  const picking = !!ask.vaultEdit?.pick
  if (writing && !buttonsOnly && !review)
    return (
      <form
        className="ask-write rise"
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim()) void answer({ text: text.trim() })
        }}
      >
        <input
          autoFocus
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            // Changed words are not the ones it held: the offer to send those as written goes with its sentence.
            if (asWritten) {
              setAsWritten(false)
              setError('')
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !document.querySelector(MODAL_SELECTOR)) {
              e.preventDefault()
              e.stopPropagation()
              setWriting(false)
            }
          }}
          placeholder={t('ui.tuRespuesta')}
          aria-label={t('ui.tuRespuesta')}
          maxLength={1000}
        />
        <button type="submit" className="btn primary" disabled={busy || !text.trim()}>
          {t('ui.responder')}
        </button>
        <button type="button" className="btn quiet" onClick={() => setWriting(false)}>
          {t('ui.volver')}
        </button>
        {error && (
          <p className="ask-error" role="alert">
            {error}
            {asWritten && (
              <>
                {' '}
                <button type="button" className="link" disabled={busy || !text.trim()} onClick={() => void answer({ text: text.trim(), plain: true })}>
                  {t('chat.enviarTalCual')}
                </button>
              </>
            )}
          </p>
        )}
      </form>
    )
  return (
    <>
      {picking && <VaultChanges ask={ask} pick={{ busy, choose: (option) => void answer({ option }) }} />}
      <div className="ask-answers">
        {options.filter((o) => !(picking && isPick(o.id))).map((o) => (
          <button key={o.id} type="button" className={`btn${o === first ? ' primary' : ''}${picked === o.id ? ' picked' : ''}`} disabled={busy} aria-label={o.recommended ? `${o.label} (${t('ui.recomendada')})` : undefined} onClick={() => void answer({ option: o.id })}>
            {picked === o.id && <AnswerArt act="chosen" size={16} />}
            <bdi>{visible(o.label)}</bdi>
          </button>
        ))}
        {!buttonsOnly && !review && (
          <>
            <button type="button" className="btn quiet" disabled={busy} onClick={() => setWriting(true)}>
              {t('ui.otraCosa')}
            </button>
            {!noLater && (
              <button type="button" className="btn quiet" disabled={busy} onClick={() => void answer({ later: true })}>
                {t('ui.masTarde')}
              </button>
            )}
          </>
        )}
      </div>
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

export function AskCard({ ask }: { ask: Ask }) {
  const agent = useStore((s) => s.agents.find((x) => x.id === ask.agentId))
  // Una pregunta ya contestada, retirada o caducada no ofrece botones vivos.
  if (ask.status !== 'open') return null
  return (
    <article className={`ask${ask.agentSuggestion ? ' ask-agent-card' : ''}`} role="group" aria-label={`${agent?.name ?? 'Faro'}: ${ask.question}`}>
      <p className="ask-what selectable">
        <bdi>{visible(ask.question)}</bdi>
      </p>
      {ask.agentSuggestion ? (
        <SuggestedAgent ask={ask} />
      ) : (
        ask.why && (
          <p className="ask-why selectable">
            <bdi>{visible(ask.why)}</bdi>
          </p>
        )
      )}
      {vaultReviewRequired(ask) && ask.vaultEdit && !ask.vaultEdit.pick && <VaultChanges ask={ask} />}
      {/* Si cambia lo que se pregunta o cómo se puede responder, lo escrito y lo elegido empiezan de cero. */}
      <Answers key={askContract(ask)} ask={ask} />
    </article>
  )
}
