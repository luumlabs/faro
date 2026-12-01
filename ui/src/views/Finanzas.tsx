import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import type { BankCategory, BankTransaction, BankingView } from '../../../shared/banking.ts'
import { api } from '../api/store.ts'
import { SkyBirds } from '../art/SkyBirds.tsx'
import { Wash } from '../art/Wash.tsx'
import { shownAccess } from '../finanzas/access-model.ts'
import { Accounts } from '../finanzas/Accounts.tsx'
import { Ais } from '../finanzas/Ais.tsx'
import { Connect } from '../finanzas/Connect.tsx'
import { pulseModel, tideModel } from '../finanzas/charts-time.ts'
import { factsFor } from '../finanzas/facts.ts'
import { lensReducer, lensRows, lensTally, plainLens } from '../finanzas/lens.ts'
import { lensCount, lensWhat } from '../finanzas/lens-words.ts'
import { balancesByCurrency, isIsoCurrency, monthPace, rowsInCurrency, splitCents, unitName, type CurrencyBalance } from '../finanzas/model.ts'
import { money, roundMoney } from '../finanzas/money.ts'
import { Movements } from '../finanzas/Movements.tsx'
import { Pulse } from '../finanzas/Pulse.tsx'
import { Quiet } from '../finanzas/Quiet.tsx'
import { Review } from '../finanzas/Review.tsx'
import { Spending } from '../finanzas/Spending.tsx'
import { Tide, type Look } from '../finanzas/Tide.tsx'
import { useBanking, type FinanceView } from '../finanzas/useBanking.ts'
import { reading, type Reading } from '../explore/reading.ts'
import { useWidth } from '../explore/useWidth.ts'
import { t } from '../i18n/index.ts'
import '../styles/finanzas.css'
import { dateKey } from './finance-data.ts'

/*
 * Finanzas: su dinero, sin ruido. Una sola columna, de arriba abajo:
 *   1. Lo que tiene y lo que debe, en grande, y una frase sobre el mes.
 *   2. Te pregunto — solo si Faro necesita algo para ordenar sus movimientos.
 *   3. En qué se fue — el gasto por categoría, en líneas.
 *   4. Movimientos — lo último, de veinte en veinte.
 *   5. Cuentas — al final, en voz baja; y quién puede ver qué.
 * Todo sale de `GET /api/banking` (finanzas/useBanking.ts); las cuentas de la pantalla están en finanzas/model.ts.
 */

/** Una cifra con sus céntimos más pequeños, para que se lea primero lo que importa. */
function Num({ text, selectable }: { text: string; selectable?: boolean }) {
  const { whole, cents, tail } = splitCents(text)
  return (
    <span className={selectable ? 'fz-figure-num selectable' : 'fz-figure-num'}>
      {whole}
      {cents && <small>{cents}</small>}
      {tail}
    </span>
  )
}

/** Una cifra grande con su etiqueta encima. */
function Figure({ label, amount, code, second }: { label: string; amount: number; code: string; second?: boolean }) {
  return (
    <p className={`fz-figure${second ? ' second' : ''}`}>
      <span className="fz-figure-label">{label}</span>
      <Num text={money(amount, code)} selectable />
    </p>
  )
}

/**
 * Lo que tiene y lo que debe. Mientras ella lee la marea, la cifra grande es la ficha: «NETO · 3 NOV» y el neto de
 * ese día, encima de la de siempre (que guarda el sitio: nada salta), y «Debes» se retira.
 */
function Figures({ have, owe, code, look }: { have: number; owe: number; code: string; look: Reading<Look | undefined> }) {
  const shown = look.use()
  return (
    <div className="fz-figures" data-reading={shown ? '' : undefined}>
      <p className="fz-figure fz-figure-main" data-reading={shown ? '' : undefined}>
        <span className="fz-figure-rest">
          <span className="fz-figure-label">{t('dinero.tienes')}</span>
          <Num text={money(have, code)} selectable />
        </span>
        {shown && (
          <span className="fz-figure-look" aria-hidden="true">
            <span className="fz-figure-label">{shown.kicker}</span>
            <Num text={shown.value} />
          </span>
        )}
      </p>
      {owe > 0 && <Figure label={t('dinero.debes')} amount={owe} code={code} second />}
    </div>
  )
}

/** La frase del mes; mientras ella recorre el pulso (o marca un tramo de la marea), la que dice lo que lee. */
function Sentence({ fallback, look, className }: { fallback: string; look: Reading<string | undefined>; className: string }) {
  const shown = look.use()
  return <p className={className}>{shown ?? fallback}</p>
}

/** Cuánto se queda una lectura cuando ella levanta el dedo o saca el puntero (diseño de Finanzas §2.2). */
const LINGER_MS = 6000

/**
 * Escribe en una lectura: lo nuevo, al momento; cuando ya no hay nada que leer, lo último se queda hasta que pasan
 * 6 s, ella desplaza la página o toca otra cosa.
 */
function useLinger<T>(store: Reading<T | undefined>): (value: T | undefined, now?: boolean) => void {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    const drop = () => {
      if (timer.current === undefined) return
      clearTimeout(timer.current)
      timer.current = undefined
      store.set(undefined)
    }
    document.addEventListener('scroll', drop, { capture: true, passive: true })
    document.addEventListener('pointerdown', drop, true)
    return () => {
      clearTimeout(timer.current)
      document.removeEventListener('scroll', drop, { capture: true })
      document.removeEventListener('pointerdown', drop, true)
    }
  }, [store])
  return useCallback(
    (value: T | undefined, now = false) => {
      if (value !== undefined || now) {
        clearTimeout(timer.current)
        timer.current = undefined
        store.set(value)
        return
      }
      if (store.get() === undefined || timer.current !== undefined) return
      timer.current = setTimeout(() => {
        timer.current = undefined
        store.set(undefined)
      }, LINGER_MS)
    },
    [store],
  )
}

/** La Mac y el iPad (≥ 721 px) o el teléfono: el alto de las gráficas de la cabecera. */
const WIDE = '(min-width: 721px)'
function useWide(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const media = window.matchMedia?.(WIDE)
      media?.addEventListener('change', changed)
      return () => media?.removeEventListener('change', changed)
    },
    () => window.matchMedia?.(WIDE).matches ?? true,
    () => true,
  )
}

/** Mientras llega: la marea y una frase. Sin cajas en esbozo ni nada que gire. */
function Reading() {
  return (
    <div className="finanzas" aria-busy="true">
      <header className="fz-head fz-empty">
        <Wash scene="tide" />
        <div className="column fz-head-in rise-in">
          <p className="fz-month" role="status">
            {t('dinero.cargando')}
          </p>
        </div>
      </header>
    </div>
  )
}

/** No llegó: lo dice en una frase; debajo, el motivo tal cual (en pequeño) y, si sirve de algo, «Reintentar». */
function Failed({ title, say, detail, onRetry }: { title: string; say?: string; detail?: string; onRetry?: () => void }) {
  return (
    <div className="finanzas">
      <div className="fz-head">
        <div className="column fz-head-in rise-in">
          <h1 className="fz-title">{title}</h1>
          {say && <p className="fz-month">{say}</p>}
          {detail && (
            <p className="fz-faint fz-why selectable" role="alert">
              {detail}
            </p>
          )}
          {onRetry && (
            <div className="fz-first-action">
              <button type="button" className="btn" onClick={onRetry}>
                {t('dinero.reintentar')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** Todavía sin banco: una aguada, qué hará Finanzas y un solo botón. */
function Empty({ apply, reload }: { apply: (view: BankingView | undefined) => void; reload: () => void }) {
  const [connecting, setConnecting] = useState(false)
  return (
    <div className="finanzas">
      <header className="fz-head fz-empty">
        <Wash scene="tide" />
        <div className="column fz-head-in rise-in">
          <h1 className="fz-title">{t('dinero.vacioTitulo')}</h1>
          <p className="fz-month">{t('dinero.vacioFrase')}</p>
          {!connecting && (
            <div className="fz-first-action">
              <button type="button" className="btn primary" onClick={() => setConnecting(true)}>
                {t('dinero.conectarMiBanco')}
              </button>
            </div>
          )}
        </div>
      </header>
      {connecting && (
        <div className="column fz-body">
          <Connect connected={[]} onCancel={() => setConnecting(false)} onFailed={reload} onConnected={apply} />
        </div>
      )}
    </div>
  )
}

function monthLine(data: FinanceView, main: CurrencyBalance | undefined, today: string): string {
  if (!main) return t('dinero.sinCuentas')
  const { spent, pace } = monthPace(rowsInCurrency(data.transactions, data.accounts, main.currency), new Date(`${today}T12:00:00`))
  if (spent <= 0) return t('dinero.mes_zero')
  return t(`dinero.mes_${pace}`, { amount: roundMoney(spent, main.currency) })
}

/** El nombre corto de una moneda: su código, o el de la unidad del proveedor. */
const currencyName = (code: string) => (isIsoCurrency(code) ? code.toUpperCase() : unitName(code))

export function Finanzas() {
  const { data, error, online, load, apply, setData } = useBanking()

  if (!data) {
    if (error) return <Failed title={t('dinero.algoFallo')} detail={error} onRetry={() => void load()} />
    if (!online) return <Failed title={t('ui.sinConexion')} say={t('dinero.sinConexion')} />
    return <Reading />
  }
  if (data.connections.length === 0 && data.accounts.length === 0) return <Empty apply={apply} reload={() => void load()} />

  /** Su elección se ve al momento; si el servidor no la guarda, la página vuelve a lo que hay de verdad. */
  const categorize = async (row: BankTransaction, category: BankCategory) => {
    setData((d) => d && { ...d, transactions: d.transactions.map((r) => (r.id === row.id ? { ...r, category, categorySource: 'user' as const } : r)) })
    try {
      apply(await api().put<BankingView>('/api/banking/category', { transactionId: row.id, category }))
    } catch (e) {
      void load()
      throw e
    }
  }
  return <Page data={data} apply={apply} reload={() => void load()} onCategory={categorize} />
}

/**
 * La página con sus datos, y la lente (diseño de Finanzas §2): una moneda, un tiempo y una categoría para toda la
 * página. Vive aquí, en memoria (`useReducer`), y se pierde al salir: nunca se guarda en el dispositivo.
 */
export function Page({ data, apply, reload, onCategory }: { data: FinanceView; apply: (view: BankingView | undefined) => void; reload: () => void; onCategory: (row: BankTransaction, category: BankCategory) => Promise<void> }) {
  const today = dateKey(new Date())
  const balances = useMemo(() => balancesByCurrency(data.accounts), [data.accounts])
  const currencies = useMemo(() => balances.map((b) => b.currency), [balances])
  const main = balances[0]
  const [lens, dispatch] = useReducer(lensReducer, main?.currency ?? '', plainLens)
  // La moneda de la lente ya no está (desconectó ese banco): de vuelta a lo de siempre, en la principal.
  const gone = !!main && !currencies.includes(lens.currency)
  useEffect(() => {
    if (gone) dispatch({ type: 'reset', currency: main.currency })
  }, [gone, main?.currency])
  const shown = (gone ? main : balances.find((b) => b.currency === lens.currency)) ?? main
  const facts = useMemo(() => factsFor(data.transactions, data.accounts, shown?.currency ?? '', today), [data.transactions, data.accounts, shown?.currency, today])
  const rows = useMemo(() => lensRows(data.transactions, facts, lens), [data.transactions, facts, lens])
  const tally = useMemo(() => lensTally(facts, lens), [facts, lens])
  const sentence = useMemo(() => monthLine(data, shown, today), [data, shown, today])

  // Lo que oye el lector de pantalla cuando cambia la lente (no cada día que pasa bajo el dedo).
  const said = useMemo(() => (tally ? t('dinero.ahoraMiras', { what: lensWhat(lens, today), count: lensCount(lens, tally, rows.length, facts) }) : t('dinero.todoDeNuevo')), [lens, tally, rows.length, today, facts])
  const [live, setLive] = useState('')
  const first = useRef(true)
  const facets = `${lens.currency}|${JSON.stringify(lens.span)}|${lens.focus}`
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    // Solo cuando cambia la lente: datos nuevos bajo la misma lente no son noticia.
    setLive(said)
  }, [facets])

  const canSee = shownAccess(data.grants) === 'transactions'
  const others = balances.filter((b) => b !== shown)

  // La marea y el pulso, de la moneda de la lente; lo que ella lee en ellos lo dicen la cifra grande y la frase.
  const tide = useMemo(() => (shown ? tideModel(data.history, shown.currency) : null), [data.history, shown?.currency])
  const pulse = useMemo(() => (shown ? pulseModel(facts, today) : null), [facts, today, shown])
  const look = useMemo(() => ({ figure: reading<Look | undefined>(undefined), sentence: reading<string | undefined>(undefined) }), [])
  const figure = useLinger(look.figure)
  const phrase = useLinger(look.sentence)
  // Un tramo de la marea dice en la frase lo que hizo el neto; un día lo dice la cifra. Cuando la marea ya no tiene
  // tramo, su frase se va al momento (la del pulso, al levantar el dedo, se queda un poco).
  const fromTide = useRef(false)
  const onTide = useCallback(
    (l: Look | undefined) => {
      figure(l)
      if (l?.sentence) {
        fromTide.current = true
        phrase(l.sentence)
      } else if (fromTide.current) {
        fromTide.current = false
        phrase(undefined, !!l)
      }
    },
    [figure, phrase],
  )
  const onPulse = useCallback(
    (l: Look | undefined) => {
      fromTide.current = false
      phrase(l?.sentence)
    },
    [phrase],
  )
  const wide = useWide()
  const [tideBox, tideWidth] = useWidth()
  const [lowBox, lowWidth] = useWidth()

  return (
    <div className="finanzas">
      <header className="fz-head">
        <Wash scene="tide" />
        <SkyBirds variant="header" />
        <div className="column fz-head-in rise-in">
          <h1 className="sr">{t('dinero.titulo')}</h1>
          {shown ? <Figures have={shown.have} owe={shown.owe} code={shown.currency} look={look.figure} /> : null}
          {others.length > 0 && (
            <ul className="fz-also" aria-label={t('dinero.tambien')}>
              {/* Cada moneda es un botón: la lente pasa a ella y la que era principal baja aquí. */}
              {others.map((b) => (
                <li key={b.currency}>
                  <button type="button" className="fz-also-btn" title={t('dinero.verEn', { currency: currencyName(b.currency) })} onClick={() => dispatch({ type: 'currency', currency: b.currency })}>
                    {money(b.have, b.currency)}
                    {b.owe > 0 && <span> · {t('dinero.yDebes', { amount: money(b.owe, b.currency) })}</span>}
                    <span className="sr"> {t('dinero.verEn', { currency: currencyName(b.currency) })}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {/* La marea, a todo el ancho de la ventana (medido, nunca 100vw); fuera de las columnas que entran con
            movimiento, para que su aguada se pose sobre el papel y el mar de la cabecera. */}
        <div className="fz-tide-wrap" hidden={!tide}>
          <div ref={tideBox}>{tide && shown && <Tide model={tide} currency={shown.currency} width={tideWidth} wide={wide} lensSpan={lens.span} dispatch={dispatch} today={today} onRead={onTide} />}</div>
        </div>
        <div className="column fz-head-in fz-head-low">
          <Sentence className={shown ? 'fz-month' : 'fz-title'} fallback={sentence} look={look.sentence} />
          <div ref={lowBox}>{pulse && shown && <Pulse model={pulse} currency={shown.currency} width={lowWidth} wide={wide} lensSpan={lens.span} dispatch={dispatch} today={today} onRead={onPulse} />}</div>
        </div>
      </header>

      <div className="column fz-body rise-in">
        <Review review={data.review} agentId={data.agentId} grants={data.grants} canSee={canSee} onChanged={reload} />
        {data.accounts.length > 0 && <Spending transactions={data.transactions} accounts={data.accounts} currencies={currencies} lens={lens} dispatch={dispatch} facts={facts} today={today} />}
        {data.accounts.length > 0 && <Movements transactions={data.transactions} accounts={data.accounts} rows={rows} lens={lens} dispatch={dispatch} facts={facts} tally={tally} today={today} onCategory={onCategory} />}
        {data.accounts.length > 0 && <Ais transactions={data.transactions} accounts={data.accounts} today={today} />}
        <Accounts data={data} apply={apply} reload={reload} />
        <Quiet data={data} apply={apply} />
      </div>
      <p className="sr" aria-live="polite">
        {live}
      </p>
    </div>
  )
}
