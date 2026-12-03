import { memo, useLayoutEffect, useMemo, useRef } from 'react'
import { splitProse } from '../components/chat/prose.ts'
import { firstColumnNamesRows } from '../components/chat/table-heading.ts'
import { closeMarkdown } from '../components/chat/steps.ts'
import { markdownHtml } from '../components/markdown.ts'
import { t } from '../i18n/index.ts'

/*
 * What Faro says: text on the paper, from Markdown, through the one sanitizer (components/markdown.ts). This is the
 * only place in the conversation where outside words become HTML (ui/test/markdown-policy.test.ts keeps it so).
 *
 * An answer is drawn in parts (components/chat/prose.ts): while it is being written only the last part is rendered
 * again, and when the reply in flight becomes a stored message with the same words nothing is rebuilt.
 */

const Part = memo(function Part({ text }: { text: string }) {
  const html = useMemo(() => markdownHtml(text), [text])
  const part = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!html.includes('<table')) return
    const observers: ResizeObserver[] = []
    for (const table of part.current?.querySelectorAll('table') ?? []) {
      if (table.parentElement?.classList.contains('prose-table-scroll')) continue
      const headings = Array.from(table.tHead?.rows[0]?.cells ?? [])
      const rows = Array.from(table.tBodies).flatMap((body) => Array.from(body.rows))
      const labels = rows.map((r) => r.cells[0]?.textContent?.trim() ?? '')
      const first = headings[0]?.textContent ?? ''
      const namesRows = firstColumnNamesRows(first, labels)
      const pairs = namesRows && headings.length > 2 && !headings.some((heading) => heading.querySelector('a')) && headings.slice(1).every((heading) => heading.textContent?.trim())
      if (pairs) {
        table.classList.add('table-pairs')
        table.setAttribute('role', 'table')
        for (const group of Array.from(table.children)) group.setAttribute('role', 'rowgroup')
        for (const row of table.rows) row.setAttribute('role', 'row')
        for (const heading of headings) heading.setAttribute('role', 'columnheader')
      }
      for (const heading of headings) heading.scope = 'col'
      for (const row of rows) {
        const firstCell = row.cells[0]
        if (namesRows && row.cells.length > 1 && firstCell?.tagName === 'TD') {
          const heading = document.createElement('th')
          heading.scope = 'row'
          if (firstCell.hasAttribute('align')) heading.align = firstCell.align
          heading.append(...Array.from(firstCell.childNodes))
          firstCell.replaceWith(heading)
        }
        for (const cell of row.cells) {
          if (pairs) {
            cell.setAttribute('role', cell.scope === 'row' ? 'rowheader' : 'cell')
            if (cell.cellIndex > 0) cell.dataset.column = headings[cell.cellIndex]?.textContent ?? ''
          }
          if (cell.textContent?.trim() || cell.children.length) continue
          const dash = document.createElement('span')
          dash.setAttribute('aria-hidden', 'true')
          dash.textContent = '—'
          const empty = document.createElement('span')
          empty.className = 'sr'
          empty.textContent = t('visual.celdaVacia')
          cell.replaceChildren(dash, empty)
        }
      }
      const port = document.createElement('div')
      port.className = 'prose-table-scroll'
      port.setAttribute('role', 'group')
      const name = headings.map((h) => h.textContent?.trim()).filter(Boolean).join(' · ') || t('chat.tablaDeDatos')
      port.setAttribute('aria-label', name)
      table.setAttribute('aria-label', name)
      table.before(port)
      port.append(table)
    }
    for (const port of part.current?.querySelectorAll<HTMLElement>('.prose-table-scroll') ?? []) {
      const table = port.querySelector('table')
      if (!table) continue
      const focusScrollable = () => { port.tabIndex = port.scrollWidth > port.clientWidth + 1 ? 0 : -1 }
      focusScrollable()
      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(focusScrollable)
        observer.observe(port)
        observer.observe(table)
        observers.push(observer)
      }
    }
    return () => observers.forEach((observer) => observer.disconnect())
  }, [html])
  return <div ref={part} className="prose-part" dangerouslySetInnerHTML={{ __html: html }} />
})

/** `messageId`: the answer's own message, as `data-message`, so words she selects in it can say where they came from. */
export const Prose = memo(function Prose({ text, writing = false, className = '', messageId }: { text: string; writing?: boolean; className?: string; messageId?: string }) {
  const parts = useMemo(() => splitProse(text), [text])
  return (
    <div className={`prose selectable${className ? ` ${className}` : ''}`} data-message={messageId}>
      {parts.map((part, i) => (
        // A reply cut mid-word never shows raw markers («**Los…»): what it left open is closed while it is written.
        <Part key={i} text={writing && i === parts.length - 1 ? closeMarkdown(part) : part} />
      ))}
    </div>
  )
})
