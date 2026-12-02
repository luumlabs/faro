import { useRef, useState, type CSSProperties } from 'react'
import { blotStrokes } from '../art/blot.ts'
import { Sketch } from '../art/Sketch.tsx'
import { fichaOf, saysMore, valueParts } from '../components/chat/visual/facts.ts'
import type { FactsChart } from '../components/chat/visual/types.ts'
import { t } from '../i18n/index.ts'
import { hasWhiteGround, whiteGround } from './Links.tsx'
import { Picture, PictureViewer } from './Media.tsx'
import { usePlotEnv } from './plot/context.ts'

/*
 * A ficha: a subject and what is known of it, drawn as a page of a field notebook (styles/piezas-nuevas.css). Its
 * picture is mounted like a print, with a margin of paper and its long soft shadow, and opens large with a tap; its
 * name is Faro's, in serif, with the light's brush stroke under it; the facts are two quiet columns, the label small
 * and faint and the value in ink, the figure that opens it in Faro's letter, with a hairline of dots between one and
 * the next and no grid; the last line is Faro's sentence about it, in serif. Without a picture, a small wash painted
 * from its name stands in its place (art/blot.ts), never a grey box. A ficha that says more than a few words a fact
 * (figures with their notes, like a report) goes down the page fact by fact: its label a rubric in the light's ink,
 * its figures larger, its note under them. A list of terms and their descriptions (`dl`) for a screen reader; every
 * word a text node.
 */

/** Below this, a picture is a portrait or a square (a suitcase, a book's cover): on the phone it goes beside the name. */
const TALL = 1.2

/** Each picture's shape, by its id, once it has loaded: a ficha drawn again has its print's shape from the start. */
const shapes = new Map<string, number>()

export function Facts({ chart }: { chart: FactsChart }) {
  const f = fichaOf(chart)
  const [open, setOpen] = useState(false)
  // A print has its photo's own shape (within what reads well beside the words): a suitcase is not cut to a landscape.
  const [ratio, setRatio] = useState(() => (f.image ? shapes.get(f.image) : undefined))
  // A thing on a white background (a product's photo) is printed on the print's paper, whole, by day and by night.
  const [cut, setCut] = useState(() => (f.image ? (whiteGround.get(f.image) ?? false) : false))
  const print = useRef<HTMLDivElement>(null)
  const env = usePlotEnv()
  const picture = f.image ? { id: f.image, mime: '', caption: f.title } : undefined
  const more = saysMore(f)
  if (!f.title && !f.facts.length) return null
  const shaped = (r: number) => {
    if (!f.image) return
    if (shapes.size > 200) shapes.delete(shapes.keys().next().value!)
    shapes.set(f.image, r)
    setRatio(r)
    let white = whiteGround.get(f.image)
    if (white === undefined) {
      // Its shape is known when it has loaded: the picture is there to be read.
      const img = print.current?.querySelector('img')
      white = !!img && hasWhiteGround(img)
      whiteGround.set(f.image, white)
    }
    setCut(white)
  }
  return (
    <div className="pn-wrap">
      <figure className="vis-chart pn-facts" data-pictured={picture ? '' : undefined} data-shape={picture && ratio !== undefined ? (ratio < TALL ? 'tall' : 'wide') : undefined} data-more={more ? '' : undefined} data-fresh={env.fresh ? '' : undefined}>
        <figcaption className="pn-facts-name">
          <span className="pn-facts-title">{f.title}</span>
          {f.subtitle && <span className="pn-facts-sub">{f.subtitle}</span>}
        </figcaption>
        {picture ? (
          <div ref={print} className="pn-print" data-cut={cut ? '' : undefined} style={ratio ? ({ '--pn-ratio': ratio.toFixed(3) } as CSSProperties) : undefined}>
            {/* The button says what it opens; seen large, the name goes under the picture. */}
            <Picture image={{ id: picture.id, mime: '', label: t('visual.verFoto', { name: f.title }) }} onOpen={() => setOpen(true)} onShape={shaped} />
          </div>
        ) : (
          <Sketch strokes={blotStrokes(f.title)} className="pn-blot" />
        )}
        {f.facts.length > 0 && (
          <dl className="pn-facts-list">
            {f.facts.map((x, i) => (
              <div key={i} className="pn-fact" style={{ '--i': i } as CSSProperties}>
                <dt>{x.label}</dt>
                <dd>
                  {valueParts(x.value).map((p, j) =>
                    typeof p === 'string' ? (
                      p
                    ) : (
                      <span key={j} className="pn-fig">
                        {p.figure}
                        {p.unit && <span className="pn-fig-u">{p.unit}</span>}
                      </span>
                    ),
                  )}
                  {x.detail && <small>{x.detail}</small>}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {f.note && <p className="pn-facts-note">{f.note}</p>}
        {f.caption && <p className="vis-sub pn-facts-caption">{f.caption}</p>}
        {open && picture && <PictureViewer images={[picture]} onClose={() => setOpen(false)} />}
      </figure>
    </div>
  )
}
