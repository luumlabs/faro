import { useEffect, useMemo, useRef, useState } from 'react'
import { AnswerArt } from '../../art/AnswerArt.tsx'
import { ControlArt } from '../../art/ControlArt.tsx'
import { firstColumnNamesRows } from '../../components/chat/table-heading.ts'
import type { DataTable } from '../../components/chat/visual/data.ts'
import { columnKind, sortOrder, tsv, type ColumnKind, type SortDir } from '../../components/chat/visual/sort.ts'
import type { Chart } from '../../components/chat/visual/types.ts'
import { copyText } from '../../components/take.ts'
import { t } from '../../i18n/index.ts'

/*
 * The numbers of a chart, as a table (diseno-visuales.md §1.10): what a screen reader reads instead of the picture,
 * and what she opens with the drawing of the ledger. A heading orders its column when touched (none → going up →
 * going down → none) and says how with `aria-sort`; the total row of a table stays at the bottom; the drawing of the
 * two sheets copies it as tab-separated text, its numbers raw, for a spreadsheet.
 *
 * Closed, a chart's numbers stay in the page, out of sight (`.sr`), so a screen reader always has them and the
 * ledger always points at something; nothing in them can then be reached with Tab. Only while they are few
 * (critica.md §5.8): a long conversation with many charts must not carry tens of thousands of hidden cells.
 */

/** A table with more cells than this is in the page only while it is open. */
export const HIDDEN_CELLS = 300

/** Whether a chart's table stays in the page while it is closed. */
export const keptHidden = (table: DataTable) => table.rows.length * Math.max(1, table.columns.length) <= HIDDEN_CELLS

const SORTS: (SortDir | undefined)[] = [undefined, 'ascending', 'descending']

export function Numbers({ chart, table, locale, id, open }: { chart: Chart; table: DataTable; locale: string; id?: string; open: boolean }) {
  const [sort, setSort] = useState<{ col: number; dir: SortDir }>()
  const [copied, setCopied] = useState(false)
  const done = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(done.current), [])
  // A table's total row is its last one, and it never moves.
  const total = chart.type === 'table' && !!chart.total && table.rows.length > 1
  const body = total ? table.rows.length - 1 : table.rows.length
  const numeric = useMemo(() => table.columns.map((_, j) => table.raw.length > 0 && table.raw.every((r) => r[j] === null || typeof r[j] === 'number') && table.raw.some((r) => typeof r[j] === 'number')), [table])
  const kinds = useMemo<ColumnKind[]>(() => table.columns.map((_, j) => (numeric[j] ? 'number' : columnKind(table.raw.slice(0, body), j))), [table, numeric, body])
  const order = useMemo(() => {
    const rows = sort ? sortOrder(table.raw.slice(0, body), sort.col, sort.dir, kinds[sort.col]!, locale) : Array.from({ length: body }, (_, i) => i)
    return total ? [...rows, body] : rows
  }, [table, sort, kinds, body, total, locale])
  const head = table.columns.some((c) => c.trim())
  const rowHeading = chart.type === 'table' ? firstColumnNamesRows(table.columns[0] ?? '', table.raw.slice(0, body).map((row) => row[0])) : !numeric[0]
  const pairs = rowHeading && table.columns.length > 2 && table.columns.slice(1).every((column) => column.trim())
  const name = chart.title || t('chat.tablaDeDatos')
  const turn = (col: number) => {
    const now = sort?.col === col ? sort.dir : undefined
    const next = SORTS[(SORTS.indexOf(now) + 1) % SORTS.length]
    setSort(next ? { col, dir: next } : undefined)
  }
  const copy = () =>
    void copyText(tsv(table.columns, table.raw, order)).then((ok) => {
      if (!ok) return
      setCopied(true)
      clearTimeout(done.current)
      done.current = setTimeout(() => setCopied(false), 1800)
    })
  const copyName = copied ? t('visual.tablaCopiada') : t('visual.copiarTabla')
  return (
    <div id={id} className={open ? 'pl-numbers' : 'pl-numbers sr'}>
      <div className="vis-scroll" tabIndex={open ? 0 : undefined} role="group" aria-label={name}>
        <table aria-label={name} role={pairs ? 'table' : undefined} className={pairs ? 'table-pairs' : undefined}>
          {head && (
            <thead role={pairs ? 'rowgroup' : undefined}>
              <tr role={pairs ? 'row' : undefined}>
                {table.columns.map((c, j) => {
                  const dir = sort?.col === j ? sort.dir : undefined
                  return (
                    <th key={j} scope="col" role={pairs ? 'columnheader' : undefined} className={numeric[j] ? 'num' : undefined} aria-sort={dir}>
                      {open && body > 1 ? (
                        <button type="button" className="pl-sort" title={t('visual.ordenarPor', { name: c })} aria-label={c.trim() ? undefined : t('visual.ordenarPor', { name: String(j + 1) })} onClick={() => turn(j)}>
                          <span>{c}</span>
                          {dir && <ControlArt name={dir === 'ascending' ? 'sortUp' : 'sortDown'} className="ex-12" />}
                        </button>
                      ) : (
                        c
                      )}
                    </th>
                  )
                })}
              </tr>
            </thead>
          )}
          <tbody role={pairs ? 'rowgroup' : undefined}>
            {order.map((i) => {
              const r = table.rows[i]!
              return (
                <tr key={i} role={pairs ? 'row' : undefined} className={total && i === body ? 'total' : undefined}>
                  {r.map((v, j) => {
                    const isHeading = j === 0 && rowHeading
                    const Cell = isHeading ? 'th' : 'td'
                    return (
                      <Cell key={j} scope={isHeading ? 'row' : undefined} role={pairs ? (isHeading ? 'rowheader' : 'cell') : undefined} data-column={pairs && !isHeading ? table.columns[j] : undefined} className={numeric[j] ? 'num' : undefined}>
                        {v === '—' && table.raw[i]?.[j] == null ? <><span aria-hidden="true">—</span><span className="sr">{t('visual.sinDato')}</span></> : v}
                      </Cell>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {open && (
        <button type="button" className="pl-copy" aria-label={copyName} title={copyName} onClick={copy}>
          <AnswerArt act={copied ? 'copied' : 'copy'} />
        </button>
      )}
    </div>
  )
}
