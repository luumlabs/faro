import { useMemo, useState, type Dispatch } from 'react'
import { ownWords } from '../api/failed.ts'
import { mobileLayout } from '../api/platform.ts'
import { BANK_CATEGORIES, transactionCategory } from '../../../shared/banking-categories.ts'
import type { BankAccount, BankCategory, BankTransaction } from '../../../shared/banking.ts'
import type { DayKey } from '../../../shared/finance-sums.ts'
import { ControlArt } from '../art/ControlArt.tsx'
import { day, dayMonth, dayShort } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { Mark } from '../art/Marks.tsx'
import { transactionDay } from '../views/finance-data.ts'
import type { Facts, Tally } from './facts.ts'
import { beforeCovered, isFiltering, type Lens, type LensAction } from './lens.ts'
import { focusName, lensCount, spanName, thisMonth } from './lens-words.ts'
import { movementMark } from './marks.ts'
import { Days } from './Days.tsx'
import { calmName, movementDate } from './model.ts'
import { money } from './money.ts'

/*
 * Los movimientos: líneas llanas —el día, qué fue, cuánto—, lo último arriba, de veinte en veinte. Un nombre que el
 * banco manda todo en mayúsculas se dice en voz baja en la línea; abierta, enseña el texto del banco tal cual. El gasto va en
 * tinta y sin signo; lo que entra lleva un «+» y un tono más. Al tocar una línea se despliega ahí mismo: de qué
 * cuenta es, qué día, y su categoría, con las catorce en palabras para cambiarla de un toque.
 *
 * Con la lente (diseño de Finanzas §2.7): sin nada elegido, la lista de siempre. Con algo elegido, encima va la línea
 * de la lente («Restaurantes ✗ · noviembre ✗ — 12 movimientos · 210 €»), cada aspa quita solo su faceta, y la lista
 * son exactamente los movimientos que suman esa cifra (finanzas/lens.ts). La línea abierta se queda aunque ella le
 * cambie la categoría y ya no entre en la lente: no le desaparece de las manos hasta que la cierre.
 *
 * Encima de todo, los días del mes de la lente (Days.tsx), como su índice: tocar uno lo pone en la lente.
 */

/** Cuántos se enseñan de entrada y con cada «Ver más»: en el teléfono, los que caben sin deslizar dos pantallas. */
const PAGE = mobileLayout || window.innerWidth <= 720 ? 8 : 20

function Detail({ row, account, busy, error, onChoose }: { row: BankTransaction; account: BankAccount | undefined; busy: boolean; error: string; onChoose: (category: BankCategory) => void }) {
  const choice = transactionCategory(row)
  const date = movementDate(row.date)
  const where = account ? [account.institution, account.name].filter(Boolean).join(' · ') : t('dinero.cuentaDesconocida')
  // «lunes, 2 de noviembre»; de otro año, con su año detrás.
  const when = date ? (date.getFullYear() === new Date().getFullYear() ? day(date) : `${day(date)} · ${date.getFullYear()}`) : t('dinero.sinFecha')
  const saved = choice.source === 'user' || choice.source === 'automatic'
  return (
    <div className="fz-mov-more rise">
      <p className="fz-mov-meta selectable">
        {where}
        <span> — {when}</span>
      </p>
      {row.pending && <p className="fz-faint">{t('dinero.esPendiente')}</p>}
      <p className="fz-mov-cat">
        {saved ? (
          <>
            {t(`dinero.cat_${choice.id}`)}
            <span> — {choice.source === 'automatic' ? t('dinero.laPusoFaro') : t('dinero.laElegisteTu')}</span>
          </>
        ) : choice.source === 'suggestion' ? (
          <span>{t('dinero.meParece', { name: t(`dinero.cat_${choice.id}`) })}</span>
        ) : (
          <span>{t('dinero.sinCategoria')}</span>
        )}
      </p>
      <div className="fz-words" role="group" aria-label={t('dinero.cambiarCategoria')}>
        {BANK_CATEGORIES.map((id) => (
          <button key={id} type="button" className="fz-cat" aria-pressed={saved && choice.id === id} disabled={busy} onClick={() => onChoose(id)}>
            {t(`dinero.cat_${id}`)}
          </button>
        ))}
      </div>
      {error && (
        <p className="fz-bad" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** Una faceta de la lente con su aspa dibujada: la palabra en tinta con su pincelada, y el aspa que la quita. */
function Facet({ word, onClear }: { word: string; onClear?: () => void }) {
  return (
    <span className={onClear ? 'fz-lens-facet' : 'fz-lens-facet implied'}>
      <span className="fz-lens-word">{word}</span>
      {onClear && (
        <button type="button" className="fz-lens-x" aria-label={t('explorar.dejarDeMirar', { what: word })} title={t('explorar.dejarDeMirar', { what: word })} onClick={onClear}>
          <ControlArt name="close" />
        </button>
      )}
    </span>
  )
}

/** La línea de la lente: lo que mira, cuándo, cuántos movimientos y cuánto. */
function LensLine({ lens, dispatch, tally, n, facts, today }: { lens: Lens; dispatch: Dispatch<LensAction>; tally: Tally; n: number; facts: Facts; today: DayKey }) {
  return (
    <p className="fz-lens">
      {lens.focus && <Facet word={focusName(lens.focus)} onClear={() => dispatch({ type: 'clear', facet: 'focus' })} />}
      {lens.focus && <span aria-hidden="true">·</span>}
      {/* Sin tiempo elegido la categoría se mira en este mes: se dice, sin aspa (no hay nada que quitar). */}
      <Facet word={spanName(lens.span ?? thisMonth(today), today)} onClear={lens.span ? () => dispatch({ type: 'clear', facet: 'span' }) : undefined} />
      <span className="fz-lens-count">
        <span className="fz-lens-dash" aria-hidden="true">
          —{' '}
        </span>
        {lensCount(lens, tally, n, facts)}
      </span>
    </p>
  )
}

export function Movements({
  transactions,
  accounts,
  rows,
  lens,
  dispatch,
  facts,
  tally,
  today,
  onCategory,
}: {
  transactions: BankTransaction[]
  accounts: BankAccount[]
  /** Lo que enseña la lente (finanzas/lens.ts `lensRows`): sin filtrar, todos, lo último primero. */
  rows: BankTransaction[]
  lens: Lens
  dispatch: Dispatch<LensAction>
  facts: Facts
  /** Las cuentas de esa lista (`lensTally`), o null si la lente no filtra. */
  tally: Tally | null
  today: DayKey
  onCategory: (row: BankTransaction, category: BankCategory) => Promise<void>
}) {
  const [shown, setShown] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [failed, setFailed] = useState<{ id: string; text: string } | null>(null)
  // Otra lente: de vuelta a la primera página, y lo que estaba abierto se cierra (era de la lista de antes).
  const [seen, setSeen] = useState(lens)
  if (seen !== lens) {
    setSeen(lens)
    setShown(PAGE)
    setOpen(null)
  }
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts])
  // La abierta se queda en su sitio aunque ya no entre en la lente (ella le acaba de cambiar la categoría).
  const listed = useMemo(() => {
    if (!open || rows.some((r) => r.id === open)) return rows
    const row = transactions.find((r) => r.id === open)
    if (!row) return rows
    const at = transactionDay(row.date) ?? ''
    const i = rows.findIndex((r) => (transactionDay(r.date) ?? '') < at)
    const out = rows.slice()
    out.splice(i < 0 ? out.length : i, 0, row)
    return out
  }, [rows, open, transactions])
  const page = listed.slice(0, shown)
  const filtering = isFiltering(lens)
  const first = filtering ? beforeCovered(facts, lens.span) : null

  const choose = async (row: BankTransaction, category: BankCategory) => {
    if (busy) return
    setBusy(row.id)
    setFailed(null)
    try {
      await onCategory(row, category)
    } catch (e) {
      setFailed({ id: row.id, text: ownWords(e, 'dinero.algoFallo') })
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="fz-section" aria-labelledby="fz-movs">
      <h2 id="fz-movs" className="bt-label">
        {t('dinero.movimientos')}
      </h2>
      <Days facts={facts} lens={lens} dispatch={dispatch} today={today} />
      {filtering && tally && <LensLine lens={lens} dispatch={dispatch} tally={tally} n={rows.length} facts={facts} today={today} />}
      {first && <p className="fz-faint fz-lens-note">{t('dinero.fueraDeLoGuardado', { day: dayMonth(new Date(`${first}T12:00:00`)) })}</p>}
      {listed.length === 0 ? (
        filtering ? null : <p className="fz-quiet">{t('dinero.sinMovimientos')}</p>
      ) : (
        <ul className="fz-movs">
          {page.map((row, i) => {
            const account = byId.get(row.accountId)
            const date = movementDate(row.date)
            const label = date ? dayShort(date) : t('dinero.sinFecha')
            // El día se escribe una vez: las líneas siguientes del mismo día lo callan.
            const repeated = i > 0 && transactionDay(page[i - 1]!.date) === transactionDay(row.date)
            const isOpen = open === row.id
            const income = row.amount > 0
            const amount = account ? money(Math.abs(row.amount), account.currency) : money(Math.abs(row.amount), '')
            return (
              <li key={row.id} className={`fz-mov${isOpen ? ' open' : ''}${row.pending ? ' pending' : ''}`}>
                <button type="button" className="fz-mov-line" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : row.id)}>
                  <time className={repeated ? 'same' : undefined} dateTime={transactionDay(row.date) ?? undefined}>
                    {repeated ? <span className="sr">{label}</span> : label}
                  </time>
                  <Mark mark={movementMark(row)} />
                  <span className="fz-mov-what">
                    <span className="fz-mov-name">{(isOpen ? row.description.trim() : calmName(row.description)) || t('dinero.sinDescripcion')}</span>
                    {row.pending && <small className="fz-mov-pending">{t('dinero.pendiente')}</small>}
                  </span>
                  <span className={`fz-num${income ? ' in' : ''}`}>{income ? `+${amount}` : amount}</span>
                </button>
                {isOpen && <Detail row={row} account={account} busy={busy === row.id} error={failed?.id === row.id ? failed.text : ''} onChoose={(category) => void choose(row, category)} />}
              </li>
            )
          })}
        </ul>
      )}
      {listed.length > shown && (
        <button type="button" className="fz-word fz-more" onClick={() => setShown(shown + PAGE)}>
          {t('dinero.verMas')}
        </button>
      )}
    </section>
  )
}
