import { useEffect, useMemo, useRef, useState } from 'react'
import { approvable, decideApproval, endOfToday, letter, LETTER_CHARS, LETTER_LINES, MODAL_SELECTOR, moneyHeader, needsCard, needsStrong, typingIn, yesWords, type AlwaysRule, type Decision } from '../api/approvals.ts'
import { haptic, mobileLayout, parseMoney, platform } from '../api/platform.ts'
import { refreshState, toast, useStore, type Approval } from '../api/store.ts'
import { cardRows, clampText, keyAnswer, outsideSource } from '../components/approval-model.ts'
import { fieldLabel, humanValue, visible } from '../components/approval-words.ts'
import { readableCollaborationPermission } from '../components/collaboration-model.ts'
import { clock, currency, dayMonth } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import type { CollaborationPermission } from '../../../shared/collaboration.ts'

/*
 * Un permiso. Solo aparece para lo que de verdad lo pide (dinero, sobre todo), así que cuando aparece dice todo lo
 * que hace falta para decidir sin abrir nada: qué se va a hacer, a quién va, cuánto, dónde, y por qué pregunta.
 *
 * Qué filas van en la tarjeta y cuáles detrás de «Detalles», el aviso de texto de fuera, cuándo responden las
 * teclas y qué se puede aprobar son reglas probadas aparte (components/approval-model.ts, api/approvals.ts): aquí
 * solo se dibujan. Lo que ella ve es lo que aprueba.
 */

const MONO = new Set(['Comando', 'Carpeta'])

/** Lo que queda cuando el permiso está a punto de caducar (los dos últimos minutos); null antes. */
function useLastMinutes(until: string, windowMs = 120_000): number | null {
  const end = Date.parse(until)
  const [now, setNow] = useState(() => Date.now())
  const inWindow = end - now <= windowMs
  useEffect(() => {
    if (!Number.isFinite(end)) return
    if (!inWindow) {
      const wait = setTimeout(() => setNow(Date.now()), Math.max(0, end - Date.now() - windowMs) + 50)
      return () => clearTimeout(wait)
    }
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [inWindow, end, windowMs])
  return Number.isFinite(end) && inWindow ? Math.max(0, end - now) : null
}

/** Una fila: su nombre en el idioma de ella, el de su petición («Para» en un correo no es «Para» en un agente nuevo), y su valor entero, con lo invisible a la vista. */
function Row({ name, value, mono, tool }: { name: string; value: string; mono?: boolean; tool?: string }) {
  return (
    <div className="ask-row">
      <dt>{fieldLabel(name, tool)}</dt>
      <dd className={mono ? 'mono' : undefined}>
        <bdi>{visible(humanValue(name, value))}</bdi>
      </dd>
    </div>
  )
}

/** Un permiso entre agentes: quién le pide a quién, para qué, y exactamente qué se comparte, se usa y dura. */
function Scope({ permission: p }: { permission: CollaborationPermission }) {
  const field = (f: string) => (f === 'text' ? t('collaboration.requestText') : f === 'non_private_context' ? t('collaboration.shareableContext') : f.replaceAll('_', ' '))
  const duration = p.duration.kind === 'once' ? t('collaboration.once') : p.duration.kind === 'until_revoked' ? t('collaboration.untilRevoked') : t('collaboration.until', { date: `${dayMonth(p.duration.expiresAt)}, ${clock(p.duration.expiresAt)}` })
  const list = (title: string, items: string[]) =>
    items.length > 0 && (
      <div className="ask-row">
        <dt>{title}</dt>
        <dd>
          {items.map((x, i) => (
            <div key={i}>
              <bdi>{visible(x)}</bdi>
            </div>
          ))}
        </dd>
      </div>
    )
  return (
    <>
      <p className="ask-why selectable">
        <bdi>{visible(p.purpose)}</bdi>
      </p>
      <dl className="ask-rows selectable">
        <div className="ask-row">
          <dt>{t('collaboration.data')}</dt>
          <dd>
            {p.sharedData.length
              ? p.sharedData.map((d, i) => (
                  <div key={i}>
                    <bdi>{visible(d.preview)}</bdi>
                    {d.fields.length > 0 && <div className="faint">{t('collaboration.fields', { fields: d.fields.map(field).join(', ') })}</div>}
                  </div>
                ))
              : t('collaboration.noData')}
          </dd>
        </div>
        {list(t('collaboration.capabilities'), p.capabilities)}
        {list(t('collaboration.resources'), p.resources.map((r) => `${r.origin}${r.accountLabel ? ` · ${r.accountLabel}` : ''}`))}
        {list(t('collaboration.allowed'), p.allowedActions)}
        {list(t('collaboration.forbidden'), p.forbiddenActions)}
        <div className="ask-row">
          <dt>{t('collaboration.duration')}</dt>
          <dd>{duration}</dd>
        </div>
      </dl>
    </>
  )
}

export function PermissionCard({ approval: a, keys = false }: { approval: Approval; keys?: boolean }) {
  const agent = useStore((s) => s.agents.find((x) => x.id === a.agentId))
  const messages = useStore((s) => (a.conversationId ? s.messages[a.conversationId] : undefined))
  const [busy, setBusy] = useState<Decision | null>(null)
  const [error, setError] = useState('')
  const [more, setMore] = useState(false)
  const [whole, setWhole] = useState(false)
  const [wholeLetter, setWholeLetter] = useState(false)
  const [always, setAlways] = useState(false)
  const [cap, setCap] = useState('')
  const armedAt = useRef(Date.now())
  const alive = useRef(true)
  const left = useLastMinutes(a.expiresAt)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const money = moneyHeader(a)
  const amount = money ? currency(money.amountCents / 100, money.currency) : ''
  const site = a.action.domain ?? a.action.merchant ?? a.details.Sitio
  const store = a.details.Tienda && String(a.details.Tienda).toLowerCase() !== String(site ?? '').toLowerCase() ? a.details.Tienda : undefined
  const noCard = needsCard(a)
  const between = a.tool === 'agent_collaborate' || !!a.action.collaboration
  const scope = between && readableCollaborationPermission(a.action.collaboration) ? (a.action.collaboration as CollaborationPermission) : null
  const can = approvable(a)
  const rows = useMemo(() => cardRows(a.details, { money: !!money, site, store, noCard }), [a.details, money?.amountCents, site, store, noCard])
  const outside = outsideSource(a.tainted, messages)
  const offered = !!a.always?.offered && can && !between
  const proof = needsStrong(a, 'approve') ? (mobileLayout ? 'Face ID' : platform === 'desktop' && (window.faroDesktop as { strongProof?: string } | undefined)?.strongProof === 'password' ? t('ui.tuContrasena') : 'Touch ID') : ''
  const name = agent?.name ?? 'Faro'

  const fail = (message: string) => {
    // Su tarjeta puede haberse ido mientras decidía (caducó, se decidió en otro sitio): el resultado se dice igual.
    if (alive.current) {
      setError(message)
      setBusy(null)
    } else toast(a.title, message, 'error')
  }
  const decide = async (decision: Decision, rule?: AlwaysRule) => {
    if (busy) return
    if (decision !== 'deny' && !can) {
      if (noCard) window.dispatchEvent(new Event('faro:open-settings'))
      return
    }
    if (decision === 'always' && !offered) return
    setBusy(decision)
    setError('')
    try {
      await decideApproval(a, decision, rule)
      void haptic(decision === 'deny' ? 'light' : 'success')
      // El aviso del servidor quita la tarjeta; si se perdió por el camino, el estado se vuelve a leer.
      void refreshState().catch(() => undefined)
    } catch (e) {
      const status = (e as { status?: number } | null)?.status
      if (status === 404 || status === 409) void refreshState().catch(() => undefined)
      fail(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(e))
    }
  }
  const alwaysRule = (today: boolean): AlwaysRule | null => {
    const conditions: AlwaysRule['conditions'] = {}
    if (money && cap.trim()) {
      const max = parseMoney(cap)
      if (!max) {
        setError(t('approvalCard.elMaximoNoEsUnNumeroValido'))
        return null
      }
      conditions.maxAmountCents = max
    }
    return today ? { conditions, expiresAt: endOfToday() } : { conditions }
  }

  // Las teclas cuentan desde que esta tarjeta las recibe, no desde que apareció: la pulsación que respondió a la
  // anterior nunca responde a esta.
  useEffect(() => {
    if (keys) armedAt.current = Date.now()
  }, [keys, a.id])
  // ⌘↩ y Esc: solo la tarjeta que más lleva esperando, solo cuando se ha podido leer, nunca mientras escribe en un
  // campo ni con una hoja abierta encima.
  useEffect(() => {
    if (!keys) return
    const onKey = (e: KeyboardEvent) => {
      if (typingIn(e.target) || always || document.querySelector(MODAL_SELECTOR)) return
      const answer = keyAnswer(e, Date.now() - armedAt.current)
      if (!answer) return
      e.preventDefault()
      void decide(answer === 'yes' ? 'approve' : 'deny')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const run = rows.run.map(([k, v]) => [k, v.trim(), clampText(v)] as const)
  const cut = run.some(([, , c]) => c.more)
  const body = rows.body ? letter(rows.body[1]) : ''
  const bodyClamp = clampText(body, LETTER_LINES, LETTER_CHARS)
  const receipt = [String(a.details.Concepto ?? '').trim(), !noCard ? humanValue('Tarjeta', String(a.details.Tarjeta ?? '')).trim() : ''].filter(Boolean).join(' · ')
  const yes = noCard ? t('ui.anadirTarjeta') : scope ? t('collaboration.approve') : money ? t('approvalCard.pagarAmount', { amount }) : yesWords(a)

  return (
    <article className={`ask permit${busy ? ' busy' : ''}`} role="group" aria-busy={!!busy} aria-label={`${t('ui.necesitaTuPermiso', { name })}: ${a.title}`}>
      <p className="ask-who">
        {t('ui.necesitaTuPermiso', { name })}
        {/* Solo las palabras: una frase quieta hasta el último medio minuto, y entonces los segundos. Cuándo caduca no cambia. */}
        {left !== null && <span className="ask-left">{left > 30_000 ? t('approvalCard.caducaEnseguida') : t('approvalCard.quedanCeilS', { ceil: Math.ceil(left / 1000) })}</span>}
      </p>
      {money ? (
        <p className="ask-what selectable">
          {/* The amount alone on its line; under it, who is paid and where: the name she knows first, then the site. */}
          <span className="permit-amount">{amount}</span>
          {store || site ? (
            <span className="permit-where">
              {store ? <bdi>{visible(store)}</bdi> : null}
              {store && site ? ' · ' : null}
              {site ? (
                <b className="permit-site">
                  <bdi>{visible(String(site))}</bdi>
                </b>
              ) : null}
            </span>
          ) : null}
        </p>
      ) : scope ? (
        <p className="ask-what selectable">
          <bdi>{visible(scope.requester.name)}</bdi> → <bdi>{visible(scope.recipient.name)}</bdi>: {t(scope.operation === 'knowledge' ? 'collaboration.knowledgeTitle' : 'collaboration.taskTitle', { name: scope.recipient.name })}
        </p>
      ) : (
        <p className="ask-what selectable">
          <bdi>{visible(a.title)}</bdi>
        </p>
      )}
      {money && receipt && (
        <p className="ask-why selectable">
          <bdi>{visible(receipt)}</bdi>
        </p>
      )}
      {noCard && <p className="ask-note">{t('ui.sinTarjeta')}</p>}
      {a.carriesForgotten && <p className="ask-note">{t('approvalCard.llevaAlgoOlvidado')}</p>}
      {between && !scope && <p className="ask-note">{t('collaboration.invalid')}</p>}
      {scope && <Scope permission={scope} />}

      {!scope && (rows.lead.length > 0 || run.length > 0) && (
        <dl className="ask-rows selectable">
          {rows.lead.map(([k, v]) => (
            <Row key={k} name={k} value={v} tool={a.tool} />
          ))}
          {run.map(([k, v, c]) => (
            <Row key={k} name={k} value={whole || !c.more ? v : `${c.shown}…`} mono={MONO.has(k)} tool={a.tool} />
          ))}
        </dl>
      )}
      {cut && (
        <button type="button" className="link" onClick={() => setWhole(!whole)} aria-expanded={whole}>
          {whole ? t('approvalCard.verMenos') : t('approvalCard.verEntero')}
        </button>
      )}
      {body && (
        <>
          <p className="ask-letter selectable">
            <bdi>{visible(wholeLetter || !bodyClamp.more ? body : `${bodyClamp.shown}…`)}</bdi>
          </p>
          {bodyClamp.more && (
            <button type="button" className="link" onClick={() => setWholeLetter(!wholeLetter)} aria-expanded={wholeLetter}>
              {wholeLetter ? t('approvalCard.verMenos') : t('approvalCard.verEntero')}
            </button>
          )}
        </>
      )}
      {outside && <p className="ask-note">{t('approvalCard.estaConversacionIncluyeTexto', { outside: t(`approvalCard.${outside}`) })}</p>}

      {!scope && (rows.technical.length > 0 || rows.why) && (
        <>
          <button type="button" className="link" onClick={() => setMore(!more)} aria-expanded={more}>
            {t('ui.detalles')}
          </button>
          {more && (
            <dl className="ask-rows selectable rise">
              {rows.technical.map(([k, v]) => (
                <Row key={k} name={k} value={v} tool={a.tool} />
              ))}
              {rows.why && <Row name={t('ui.porQue')} value={rows.why} />}
            </dl>
          )}
        </>
      )}

      {always && offered ? (
        <div className="permit-always rise">
          <p>{a.always?.scope ?? t('ui.siempreEsto')}</p>
          {a.always?.caveat && <p className="faint">{a.always.caveat}</p>}
          {money && (
            <label className="permit-cap">
              {t('ui.hastaPorCompra')}
              <input
                inputMode="decimal"
                value={cap}
                onChange={(e) => setCap(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setAlways(false)
                  }
                }}
                placeholder={(money.amountCents / 100).toFixed(2)}
              />
            </label>
          )}
          <div className="ask-answers">
            <button type="button" className="btn primary" autoFocus disabled={!!busy} aria-label={proof ? `${t('approvalCard.siempre')} · ${proof}` : undefined} onClick={() => { const r = alwaysRule(false); if (r) void decide('always', r) }}>
              {t('approvalCard.siempre')}
            </button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => { const r = alwaysRule(true); if (r) void decide('always', r) }}>
              {t('ui.soloHoy')}
            </button>
            <button type="button" className="btn quiet" onClick={() => setAlways(false)}>
              {t('ui.volver')}
            </button>
          </div>
        </div>
      ) : (
        <div className="ask-answers">
          <button type="button" className="btn primary" disabled={!!busy || (!can && !noCard)} aria-label={proof && can ? `${yes} · ${proof}` : undefined} onClick={() => void decide('approve')}>
            {yes}
          </button>
          <button type="button" className="btn" disabled={!!busy} onClick={() => void decide('deny')}>
            {scope ? t('collaboration.deny') : t('approvalCard.ahoraNo')}
          </button>
          {offered && (
            <button type="button" className="btn quiet" disabled={!!busy} onClick={() => setAlways(true)}>
              {t('ui.noPreguntesMas')}
            </button>
          )}
          {proof && can && (
            <span className="ask-proof">{proof}</span>
          )}
        </div>
      )}
      {error && (
        <p className="ask-error" role="alert">
          {error}
        </p>
      )}
    </article>
  )
}
