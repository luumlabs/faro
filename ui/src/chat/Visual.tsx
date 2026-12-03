import { memo, useContext, useId, useMemo, useState } from 'react'
import { seedOf } from '../art/marks-data.ts'
import { Wash } from '../art/Wash.tsx'
import { chartTable } from '../components/chat/visual/data.ts'
import { fichaOf, saysMore } from '../components/chat/visual/facts.ts'
import { asFigures } from '../components/chat/visual/plot.ts'
import { fileCards, galleryImages, galleryMode, linkCards, readVisual } from '../components/chat/visual/read.ts'
import type { Chart, FilesChart, GalleryChart, LinksChart } from '../components/chat/visual/types.ts'
import { fresh, stillNow } from '../components/explore/motion.ts'
import { t } from '../i18n/index.ts'
import { Safe } from '../ui/Safe.tsx'
import { drawn, Plot, type AxesMode } from './Chart.tsx'
// The three sheets of the visuals cascade in the order they were written: the charts' (Chart.tsx), this one (cards,
// gallery, files, options and plans), the deck's (Deck.tsx). ui/test/cimientos-chat.test.ts keeps it so.
import '../styles/visual.css'
import { Deck } from './Deck.tsx'
import { useVisualMessage } from './context.ts'
import { Facts } from './Facts.tsx'
import { FollowContext } from './follow.ts'
import { LinkCards } from './Links.tsx'
import { FileCards, Gallery } from './Media.tsx'
import { Compare, Track } from './Outline.tsx'
import { Controls } from './plot/Controls.tsx'
import { Large } from './plot/Large.tsx'
import { IN_CHAT, PlotContext } from './plot/context.ts'
import { keptHidden, Numbers } from './plot/Numbers.tsx'
import { Route } from './Route.tsx'
import { sharesAnswers, SlideBlock } from './Slides.tsx'
import { Weather } from './Weather.tsx'
// Then the light over a chart, its controls and its numbers (plot-light.css), and its paint and its way in
// (plot-paint.css), after the three that were one sheet.
import '../styles/plot-light.css'
import '../styles/plot-paint.css'
// The ficha, the weather and the journey (chat/Facts.tsx, Weather.tsx, Route.tsx), after the charts' paint.
import '../styles/piezas-nuevas.css'

/*
 * What a tool showed (show_chart, show_table, show_slides):
 *
 *  - a board is its title and its pieces. A chart is drawn (chat/Chart.tsx: bars, lines, a ring…) and explored, with
 *    its numbers one touch away (the drawing of a ledger beside its title) and a way to see it large; what is not a
 *    picture — a table, a timeline, a comparison — is its table, which sorts and copies;
 *    links are cards with their picture (chat/Links.tsx), pictures a gallery and files of Faro's their cards
 *    (chat/Media.tsx);
 *  - a deck is its slides (chat/Slides.tsx), one at a time on a sheet she slides through and can see large
 *    (chat/Deck.tsx), with a question slide answerable in place.
 *
 * Everything in a visual comes from outside this app's own code: it is shown as plain text (React text nodes, never
 * HTML), the only links are a card's own address, the only pictures the conversation's own by their id, and a shape
 * nobody expected leaves out that one drawing, not the conversation.
 */

function readTable(chart: Chart, locale: string) {
  try {
    return chartTable(chart, locale)
  } catch {
    return undefined
  }
}

/**
 * A chart seen large, over the whole window (diseno-visuales.md §1.7): its title in the large serif, the same chart
 * at the width it is given, explorable as in the conversation, and its numbers one touch away. Esc, or the cross,
 * puts it away and the focus goes back to the drawing that opened it (chat/plot/Large.tsx).
 */
function ChartLarge({ chart, locale, mode, onClose }: { chart: Chart; locale: string; mode: AxesMode; onClose: () => void }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const table = useMemo(() => readTable(chart, locale), [chart, locale])
  const name = chart.title || t('chat.grafica')
  return (
    <Large label={name} className="pl-large" focus=".pl-large-close" onClose={onClose}>
      <div className="pl-large-sheet">
        <header className="pl-large-head">
          {/* Its own watercolour behind the title alone, the same for the same title, faded out before the chart; by night it
              gives light (the large view is the light's showcase at night: diseno-visuales.md §1.7). */}
          <Wash scene="still" seed={seedOf(`large:${name}`)} size="large" glow className="pp-large-wash" />
          <div className="pl-large-words">
            {chart.title && <h2 className="pl-large-title">{chart.title}</h2>}
            {chart.subtitle && <p className="vis-sub">{chart.subtitle}</p>}
          </div>
          <Controls numbers={table ? { open, id: open || keptHidden(table) ? id : undefined, onToggle: () => setOpen(!open) } : undefined} onClose={onClose} />
        </header>
        <Plot chart={chart} locale={locale} mode={mode} tableOpen={open} />
        {table && (open || keptHidden(table)) && <Numbers chart={chart} table={table} locale={locale} id={id} open={open} />}
        {chart.caption && <p className="vis-sub">{chart.caption}</p>}
      </div>
    </Large>
  )
}

/**
 * One chart with what goes with it: its title, the drawing (explorable: chat/Chart.tsx), and two drawn controls
 * beside the title, the ledger (its numbers, which sort and copy: chat/plot/Numbers.tsx) and the open window (seen
 * large). What is not a picture (a table, a calendar, a tree…) is its numbers, open. While they are few, the numbers
 * of a drawing are in the page even closed, for a screen reader.
 */
function ChartBlock({ chart: given, locale }: { chart: Chart; locale: string }) {
  const id = useId()
  const follow = useContext(FollowContext)
  const [open, setOpen] = useState(false)
  const [large, setLarge] = useState(false)
  const [axes, setAxes] = useState(false)
  const mode = { axes, setAxes }
  // A line of a single moment (the first day of a month) is said as its figures, not as a lonely dot (plot.ts).
  const chart = useMemo(() => asFigures(given, locale) ?? given, [given, locale])
  const table = useMemo(() => readTable(chart, locale), [chart, locale])
  const picture = useMemo(() => {
    try {
      return drawn(chart)
    } catch {
      return false
    }
  }, [chart])
  if (!table) return null
  const all = <Numbers chart={chart} table={table} locale={locale} open />
  return (
    // A table is made of words in order like a plan or a set of options: its title has their lettering (styles/outline.css).
    <figure className={chart.type === 'table' ? 'vis-chart vis-ledger' : 'vis-chart'}>
      {(chart.title || chart.subtitle || picture) && (
        <figcaption className={picture ? 'pl-cap' : undefined}>
          {chart.title && <span className="vis-chart-title">{chart.title}</span>}
          {chart.subtitle && <span className="vis-sub">{chart.subtitle}</span>}
          {picture && (
            <Controls
              numbers={{
                open,
                // It points at its numbers only while they are in the page (many, they are there only open).
                id: open || keptHidden(table) ? id : undefined,
                onToggle: () => {
                  // Opening the numbers of something already said must not drag the page.
                  follow?.letGo()
                  setOpen(!open)
                },
              }}
              onLarge={() => setLarge(true)}
            />
          )}
        </figcaption>
      )}
      {picture ? (
        // A drawing that breaks on a shape nobody expected gives way to the numbers themselves.
        <Safe fallback={all}>
          <Plot chart={chart} locale={locale} mode={mode} tableOpen={open} />
          {(open || keptHidden(table)) && <Numbers chart={chart} table={table} locale={locale} id={id} open={open} />}
        </Safe>
      ) : (
        all
      )}
      {chart.caption && <p className="vis-sub">{chart.caption}</p>}
      {large && <ChartLarge chart={chart} locale={locale} mode={mode} onClose={() => setLarge(false)} />}
    </figure>
  )
}

/**
 * Links as cards, pictures as a gallery, or files as their cards, under the title the agent gave them, as written: a
 * piece's title like any other's (.vis-chart-title), under the board's own if it has one.
 */
function Showcase({ chart }: { chart: LinksChart | GalleryChart | FilesChart }) {
  const cards = chart.type === 'links' ? linkCards(chart.items) : []
  const pictures = chart.type === 'gallery' ? galleryImages(chart.images) : []
  const files = chart.type === 'files' ? fileCards(chart.items) : []
  if (!cards.length && !pictures.length && !files.length) return null
  const title = chart.title?.trim()
  const label = title || t(chart.type === 'links' ? 'chat.enlaces' : chart.type === 'gallery' ? 'chat.galeria' : 'chat.archivos')
  return (
    <figure className="vis-chart vis-show">
      {(title || chart.subtitle) && (
        <figcaption className="vis-show-head">
          {title && <span className="vis-chart-title">{title}</span>}
          {chart.subtitle && <span className="vis-sub">{chart.subtitle}</span>}
        </figcaption>
      )}
      {cards.length ? <LinkCards items={cards} label={label} /> : files.length ? <FileCards items={files} label={label} /> : <Gallery images={pictures} mode={chart.type === 'gallery' ? galleryMode(chart.mode) : undefined} label={label} />}
      {chart.caption && <p className="vis-sub">{chart.caption}</p>}
    </figure>
  )
}

/** Options side by side, or a plan as a track of stops (chat/Outline.tsx), under their title. */
function Laid({ chart, locale }: { chart: Extract<Chart, { type: 'comparison' | 'steps' | 'timeline' }>; locale: string }) {
  return (
    <figure className="vis-chart vis-laid">
      {(chart.title || chart.subtitle) && (
        <figcaption>
          {chart.title && <span className="vis-chart-title">{chart.title}</span>}
          {chart.subtitle && <span className="vis-sub">{chart.subtitle}</span>}
        </figcaption>
      )}
      {chart.type === 'comparison' ? <Compare chart={chart} locale={locale} /> : <Track chart={chart} locale={locale} />}
      {chart.caption && <p className="vis-sub">{chart.caption}</p>}
    </figure>
  )
}

/** One piece of a board or of a slide: a chart with its numbers, options or a plan laid out, links as cards, a gallery, or files. */
function Piece({ chart, locale }: { chart: Chart; locale: string }) {
  // A ficha, the weather and a journey are drawings made of words: what they say is their own text, not a table.
  if (chart.type === 'facts' || chart.type === 'weather' || chart.type === 'route') return <Safe>{chart.type === 'facts' ? <Facts chart={chart} /> : chart.type === 'weather' ? <Weather chart={chart} locale={locale} /> : <Route chart={chart} />}</Safe>
  if (chart.type !== 'links' && chart.type !== 'gallery' && chart.type !== 'files' && chart.type !== 'comparison' && chart.type !== 'steps' && chart.type !== 'timeline') return <ChartBlock chart={chart} locale={locale} />
  // One piece that breaks on a shape nobody expected is left out; the ones beside it stay.
  return <Safe>{chart.type === 'links' || chart.type === 'gallery' || chart.type === 'files' ? <Showcase chart={chart} /> : <Laid chart={chart} locale={locale} />}</Safe>
}

/** Parts of a whole, a dial, a web and two figures read well at half the width, beside another piece. */
const HALF = new Set(['pie', 'donut', 'gauge', 'radar'])

/**
 * How wide a piece of a board asks to be: what the model said, else half for the pieces that read well small, when there
 * is another piece to stand beside. Whether it gets it is `spansOf`'s to say. A ficha that says more than a few words a
 * fact takes the row whatever is asked: at half of it, its values and notes were a narrow column of broken lines.
 */
export function spanOf(c: Chart, pieces: number): 'full' | 'half' {
  if (c.type === 'facts' && saysMore(fichaOf(c))) return 'full'
  if (c.span === 'full' || c.span === 'half') return c.span
  if (pieces < 2) return 'full'
  // More than five parts is one bar split in its parts (layout.ts `layoutParts`): a bar wants the width, not half of it.
  if ((c.type === 'pie' || c.type === 'donut') && Array.isArray(c.slices) && c.slices.filter((x) => x && Number.isFinite(x.value) && x.value > 0).length > 5) return 'full'
  return HALF.has(c.type) || (c.type === 'kpi' && Array.isArray(c.items) && c.items.length <= 2) ? 'half' : 'full'
}

/**
 * How wide each piece of a board is. A half stays half only beside another half, the two sharing a row: one on its own
 * (the next piece is whole, or there is none) takes the row, and its figures go side by side, rather than leave half of
 * the row bare paper. Two halves share a row only from a window of 721 px, where the board is 560 px wide
 * (styles/plot-paint.css).
 */
export function spansOf(charts: readonly Chart[]): ('full' | 'half')[] {
  const asked = charts.map((c) => spanOf(c, charts.length))
  const out: ('full' | 'half')[] = []
  for (let i = 0; i < asked.length; i++) {
    if (asked[i] === 'half' && asked[i + 1] === 'half') {
      out.push('half', 'half')
      i++
    } else out.push('full')
  }
  return out
}

export const Visual = memo(function Visual({ visual }: { visual: unknown }) {
  const v = useMemo(() => readVisual(visual), [visual])
  // What arrived moments ago draws itself in, once (components/explore/motion.ts); the history is already drawn.
  const message = useVisualMessage()
  const [arrived] = useState(() => !!message && fresh(message.id, message.createdAt) && !stillNow())
  if (!v) return null
  // A slide's chart is a piece of a board, in the visual's language.
  const piece = (chart: Chart) => <Piece chart={chart} locale={v.locale} />
  const spans = v.kind === 'board' ? spansOf(v.charts) : []
  return (
    <Safe>
      {v.kind === 'board' ? (
        <PlotContext value={arrived ? FRESH_IN_CHAT : IN_CHAT}>
          <section className="vis selectable pp-board" aria-label={v.title || t('chat.loQueTeMuestro')}>
            {v.title && <p className="vis-title vis-board-title">{v.title}</p>}
            <div className="pp-pieces">
              {v.charts.map((c, i) => (
                <div key={i} className="pp-piece" data-span={spans[i]} data-type={c.type}>
                  <Piece chart={c} locale={v.locale} />
                </div>
              ))}
            </div>
          </section>
        </PlotContext>
      ) : (
        <section className="vis vis-deck selectable">
          <Deck label={v.deck.title || t('chat.loQueTeMuestro')}>
            {v.deck.slides.map((s, i) => (
              <SlideBlock key={i} slide={s} locale={v.locale} piece={piece} twin={sharesAnswers(v.deck.slides, i)} />
            ))}
          </Deck>
        </section>
      )}
    </Safe>
  )
})

/** In the conversation, just arrived: it draws itself in. */
const FRESH_IN_CHAT = { ...IN_CHAT, fresh: true }
