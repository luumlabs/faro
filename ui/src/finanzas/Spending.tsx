import { useMemo, type Dispatch } from 'react'
import { reading, type Reading } from '../explore/reading.ts'
import type { BankAccount, BankTransaction } from '../../../shared/banking.ts'
import type { DayKey } from '../../../shared/finance-sums.ts'
import { Mark } from '../art/Marks.tsx'
import { t } from '../i18n/index.ts'
import { transactionDay } from '../views/finance-data.ts'
import type { Facts } from './facts.ts'
import { beforeCovered, spanDays, type Focus, type Lens, type LensAction } from './lens.ts'
import { categoryMark } from './marks.ts'
import { isIsoCurrency, MAX_LINES, rowsInCurrency, spendLines, unitName, type SpendLine } from './model.ts'
import { lensWhen, Months, type Said } from './Months.tsx'
import { money, roundMoney } from './money.ts'

/*
 * En qué se fue: una línea por categoría, con su nombre, su cifra y una raya de tinta tan larga como su parte. Como
 * mucho siete; lo pequeño se dobla en «Otros». Lo que nadie ha ordenado va aparte, en aguada, para que la lista sume
 * lo gastado sin dar por ordenado lo que no lo está.
 *
 * Cada línea es un botón de la lente (diseño de Finanzas §2.5): al tocarla queda en tinta, con su pincelada, y las
 * demás se retiran; la lista de Movimientos enseña justo lo que suma su cifra. «Otros», elegida, sigue llevando lo
 * que llevaba cuando ella la tocó, aunque cambie el tiempo (finanzas/lens.ts). Las líneas enseñan el tiempo de la
 * lente: este mes si no hay ninguno, y si no, el que ella eligió (un día de la marea, un mes, un tramo). Encima, los
 * meses (Months.tsx) eligen ese tiempo: cualquier mes que haya y cualquier tramo de meses, y su lectura dice cuál es.
 *
 * Las monedas no se mezclan: si hay gasto en más de una, cada una tiene su lista; la de la lente va primero. Tocar
 * una línea de otra moneda lleva la lente a esa moneda.
 */

/** La línea como lo que la lente mira: «Sin ordenar» y «Otros» son facetas como una categoría. */
const focusOf = (line: SpendLine): Focus => line.id

/**
 * Lo que suman las líneas. Mientras la luz lee otro tiempo en los meses (su cifra, encima, es de ese tiempo), el total
 * dice de cuál es el suyo: «2.503 € en total · noviembre, hasta hoy». En reposo, la lectura y las líneas hablan del
 * mismo tiempo y basta la cifra.
 */
function Total({ amount, currency, several, look, when }: { amount: string; currency: string; several: boolean; look: Reading<Said | undefined>; when: string }) {
  const reading = look.use()
  return (
    <p className="fz-total">
      {t(reading ? 'dinero.enTotalDe' : 'dinero.enTotal', { amount, when })}
      {several && <span> · {isIsoCurrency(currency) ? currency.toUpperCase() : unitName(currency)}</span>}
    </p>
  )
}

/** `width`: el de los meses, si quien la pinta ya lo sabe (una prueba). */
export function Spending({ transactions, accounts, currencies, lens, dispatch, facts, today, width }: { transactions: BankTransaction[]; accounts: BankAccount[]; currencies: string[]; lens: Lens; dispatch: Dispatch<LensAction>; facts: Facts; today: DayKey; width?: number }) {
  const look = useMemo(() => reading<Said | undefined>(undefined), [])
  const when = lensWhen(facts, lens, today)
  const { from, to } = spanDays(lens.span, today)
  const held = lens.focus === 'other' ? lens.folded : undefined
  const lists = useMemo(() => {
    const rows = from > to ? [] : transactions.filter((row) => {
      const day = transactionDay(row.date)
      return !!day && day >= from && day <= to
    })
    // La moneda de la lente, primero; las demás, en el orden de siempre.
    const order = [lens.currency, ...currencies.filter((c) => c !== lens.currency)].filter((c) => currencies.includes(c))
    return order.map((currency) => ({ currency, ...spendLines(rowsInCurrency(rows, accounts, currency), MAX_LINES, held, currency === lens.currency && lens.focus && lens.focus !== 'loose' ? lens.focus : undefined) })).filter((list) => list.total > 0)
  }, [transactions, accounts, currencies, lens.currency, from, to, held, lens.focus])
  const several = lists.length > 1
  const outside = lists.length === 0 && beforeCovered(facts, lens.span) !== null

  /** Una línea de otra moneda lleva la lente allí, con esa línea elegida (sin soltarla si ya lo estaba). */
  const choose = (currency: string, line: SpendLine) => {
    const focus = focusOf(line)
    const pick: LensAction = focus === 'other' ? { type: 'focus', focus, folded: line.folded ?? [] } : { type: 'focus', focus }
    if (currency !== lens.currency) {
      dispatch({ type: 'currency', currency })
      if (lens.focus !== focus) dispatch(pick)
      return
    }
    dispatch(pick)
  }

  return (
    <section className="fz-section" aria-labelledby="fz-spend">
      <div className="fz-section-head">
        <h2 id="fz-spend" className="bt-label">
          {t('dinero.enQueSeFue')}
        </h2>
      </div>
      <Months facts={facts} lens={lens} dispatch={dispatch} today={today} width={width} look={look} />
      {lists.length === 0 ? (
        <p className="fz-quiet">{outside ? t('dinero.sinDatosTramo') : t('dinero.sinGastos')}</p>
      ) : (
        lists.map((list) => {
          // Las demás se retiran solo si la elegida está en esta lista (en otra moneda puede no haberla).
          const looking = list.currency === lens.currency && list.lines.some((line) => focusOf(line) === lens.focus)
          return (
            <div key={list.currency} className="fz-spend">
              <ul className="fz-lines" data-focus={looking ? '' : undefined}>
                {list.lines.map((line) => {
                  const pressed = looking && lens.focus === focusOf(line)
                  return (
                    <li key={line.id} className={line.id === 'loose' ? 'loose' : undefined}>
                      <button type="button" className="fz-line" aria-pressed={pressed} onClick={() => choose(list.currency, line)}>
                        <Mark mark={categoryMark(line.id)} />
                        <span className="fz-line-name">{line.id === 'loose' ? t('dinero.loose') : t(`dinero.cat_${line.id}`)}</span>
                        <span className="fz-num">{money(line.amount, list.currency)}</span>
                        <span className="fz-bar" aria-hidden="true">
                          <i style={{ width: `${Math.max(1.5, line.bar * 100)}%` }} />
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
              {/* Con una sola línea, la línea ya es el total: no se dice dos veces. */}
              {(list.lines.length > 1 || several) && <Total amount={roundMoney(list.total, list.currency)} currency={list.currency} several={several} look={look} when={when} />}
            </div>
          )
        })
      )}
    </section>
  )
}
