import { defineTool, obj, str, type ToolContext, type ToolResult } from './types.ts'
import { CHART_TYPE_NAMES, describeChart, issueText, readBoard, readDeck, readShowImage, type Chart, type ChoiceOption, type Deck, type ImageCheck, type Issue, type LinkCard, type Slide, type SlideLayout, type VisualPayload } from './visual-schema.ts'
import { fillMedia, type MediaReport } from './visual-media.ts'
import { linkRole, type LinkRole } from '../../../shared/articles.ts'
import { createAsk, getAsk, withdrawAsk, type Ask } from '../services/attention.ts'
import { lastPresence } from '../services/rhythm.ts'
import { normalize } from '../memory/memory.ts'
import { originOf } from './proactive.ts'
import type { Db } from '../db.ts'
import { say } from '../i18n/index.ts'

/*
 * Visuals: charts, small dashboards, tables, links as cards, galleries and slide decks shown in the chat. Nothing
 * changes: tier 0. The validated spec rides on the tool message (meta.visual) and the app draws it; the model gets
 * a short line back, or the list of what to fix. A link's page and a picture given by its address are read by the
 * Mac first, as web_fetch would; what the agent has in front of it («screen») is pictured, and a file of its own is
 * read and kept for her (tools/visual-media.ts).
 *
 * What the model reads of these tools on every turn is kept short on purpose: one sentence and the shapes. When to
 * use which, and what to do after, is said by the result of the call, at the moment it matters.
 */

const CHART_GUIDE = `Pieza: {type,title?,subtitle?,caption?,format?:number|integer|decimal|currency|percent|compact,currency?,unit?,span?:full|half}.
- bar: {"labels":["Ene","Feb"],"series":[{"name":"Ventas","values":[10,12]}],horizontal?,stacked?,highlight?,target?:{value,label},"marks"?: [{"at": etiqueta,"label": hito}]}
- line/area: como bar; curve?:smooth|straight|step; highlight? · combo: serie con kind:bar|line
- pie/donut: {slices:[{label,value}],centerLabel?} · flow (sankey): {"links":[{"from","to","value"}]}
- scatter/bubble: {series:[{name,points:[{x,y,size?,label?}]}],xLabel,yLabel}
- scatter3d/bar3d/line3d: como scatter con z,zLabel (en tabla)
- histogram: {values}|{bins:[{from,to,count}]} · heatmap: {x,y,values:[[]]} · funnel: {stages:[{label,value}]}
- waterfall: {steps:[{label,value,total?}]} · radar: {axes:[≥3],series:[{name,values}],max?}
- gauge: {value,max,min?,target?,label?,bands?:[{to,tone:good|warning|bad}]} · progress: {items:[{label,value,max}]}
- kpi: {items:[{label,value,format?,currency?,delta?,deltaFormat?:percent|value,deltaLabel?,goodWhen?:up|down,trend?:[]}]}
- table: {"columns":["Producto",{"label":"Precio","format":"currency","currency":"EUR"}],"rows":[["A",12.5]],total?}
- timeline: {events:[{date,title,detail?,done?}]} · steps: {style:numbered|checklist,items:[{title,detail?,status?:done|doing|todo|blocked}]}
- comparison: {options:[{name,subtitle?,pros,cons,highlight?}],criteria?:[{label,values}],verdict?}
- calendar: {view:agenda|month|week,events:[{date:AAAA-MM-DD,time?,end?,title,place?}]} · tree: {root:{label,subtitle?,children}}
- quadrant: {xLabel?,yLabel?,quadrants?:[tl,tr,bl,br],points:[{label,x,y,detail?,tone?,size?}]}
- diagram: {direction?:LR|TD,nodes:[{id,label,subtitle?,group?,tone?,shape?:box|pill|diamond|circle}],edges:[{from,to,label?,dashed?}]}
- facts (ficha): {title,subtitle?,image?,facts:[{label,value,detail?}],note?}
- weather: {place?,unit?:C|F,days:[{label|date,sky:sun|partly|cloud|rain|storm|snow|fog|wind,high?,low?,note?}]}
- route: {stops:[{title,time?,place?,detail?,by?:walk|car|bus|train|plane|boat|bike (a la siguiente),duration?}]}
- links (artículos que leer o productos; no un enlace suelto): {items:[{url,note?,"quote"?: frase literal de la página,highlights?:[≤4],readMinutes?,title?}]}. En productos usa la dirección de la variante: Faro lee su foto, precio, moneda y disponibilidad en la página de la tienda.
- gallery: {mode?:resource|proof|compare,images:[{image:img_…|last|screen|screen:browser|screen:mac|URL|ruta,label?,caption?,detail?}]}
- files: {items:[{path,name?}]}
Números sin unidades; percent en % (25=25%).`

/** The language of a visual's numbers and dates, in visual tools. */
const LOCALE = { type: 'string' } as const

/**
 * What the links of a call were shown as, in the words the model gets back. The app draws each link as what its page
 * is (shared/articles.ts `linkRole`): an article with its card and Faro's reader, a product with its price, and
 * anything else as one line that opens outside. Saying which is which here, at the moment it matters, is what tells
 * the model that a card is for something to read: a loose link needs no card, and no rule in the prompt.
 */
function linksWords(items: LinkCard[]): string {
  const count = (role: LinkRole) => items.filter((i) => linkRole(i) === role).length
  const stories = count('article')
  const things = count('product')
  const plain = count('link')
  const pictured = items.filter((i) => i.image).length
  const quoted = items.filter((i) => i.quote).length
  const parts = [
    ...(stories ? [stories === 1 ? 'un artículo como historia con tu nota' : `${stories} artículos como historias con tu nota`] : []),
    ...(things ? [things === 1 ? 'un producto como tarjeta' : `${things} productos como tarjetas`] : []),
    ...(plain ? [plain === 1 ? 'un enlace en una línea' : `${plain} enlaces en una lista`] : []),
  ]
  const detail = `(${pictured ? `${pictured} con foto` : 'sin foto'}${quoted ? `, ${quoted} con su cita` : ''})`
  // Nothing of it is something to read here: said plainly, so the next time a link is just named in the answer.
  const aside = !stories && !things ? '; ninguno es un artículo para leer aquí: un enlace suelto basta nombrarlo en tu respuesta' : ''
  return `${parts.join(', ')} ${detail}${aside}`
}

/** What one call showed, in the words the model gets back. */
function shownWords(charts: Chart[], title?: string): string {
  const one = (c: Chart) => {
    if (c.type === 'links') return linksWords(c.items)
    if (c.type === 'gallery') return c.images.length === 1 ? 'una imagen' : `una galería de ${c.images.length} imágenes`
    if (c.type === 'files') return c.items.length === 1 ? `${/^video\//.test(c.items[0]!.mime) ? 'el video' : /^audio\//.test(c.items[0]!.mime) ? 'el audio' : 'el archivo'} «${c.items[0]!.name}»` : `${c.items.length} archivos (${c.items.map((f) => `«${f.name}»`).join(', ')})`
    if (c.type === 'facts' || c.type === 'weather' || c.type === 'route') return `${{ facts: 'la ficha', weather: 'el tiempo', route: 'el trayecto' }[c.type]} ${describeChart(c)}`
    return `la gráfica ${describeChart(c)}`
  }
  return charts.length === 1 ? one(charts[0]!) : `un tablero${title ? ` «${title}»` : ''} con ${charts.map((c) => (c.type === 'links' || c.type === 'gallery' || c.type === 'files' ? one(c) : describeChart(c))).join(', ')}`
}

const showChart = defineTool<{ title?: string; charts?: unknown[]; chart?: unknown; locale?: string }>({
  name: 'show_chart',
  group: 'visuals',
  description: 'Muestra en el chat hasta 6 piezas.\n' + CHART_GUIDE,
  parameters: obj(
    {
      title: str('Título, si hay varias'),
      charts: { type: 'array', description: 'Piezas', items: { type: 'object', additionalProperties: true } },
      locale: LOCALE,
    },
    ['charts'],
  ),
  describe: (a) => ({ tool: 'show_chart', category: 'visuals', tier: 0, title: say((a.charts?.length ?? 1) > 1 ? 'visuals.mostrarUnTablero' : 'visuals.mostrarUnaGrafica'), details: {} }),
  async run(a, ctx) {
    const r = readBoard(a, conversationImages(ctx))
    if (!r.value) return rejected('show_chart', r.issues)
    const media = await fillMedia(ctx, r.value, 'show_chart')
    if (media.empty) return nothingShown(ctx, media, `No se mostró nada.\n${media.notes.join('\n')}`)
    return shown(`Mostré a tu persona ${shownWords(r.value.charts, r.value.title)}. Ya lo ve en el chat: no repitas los datos; comenta en una o dos frases lo que importa.`, r.issues, r.value, media.notes, media.captures)
  },
})

const showTable = defineTool<{ title?: string; subtitle?: string; caption?: string; columns?: unknown[]; rows?: unknown[]; total?: boolean; currency?: string; locale?: string }>({
  name: 'show_table',
  group: 'visuals',
  description: 'Tabla ordenable y copiable. Columnas: texto o {"label","format":text|number|integer|currency|percent|date|compact,"currency"?,"decimals"?}; filas: celdas (números sin unidades, fechas AAAA-MM-DD).',
  parameters: obj(
    {
      title: { type: 'string' },
      subtitle: { type: 'string' },
      caption: { type: 'string' },
      columns: { type: 'array', items: {} },
      rows: { type: 'array', items: { type: 'array', items: {} } },
      total: { type: 'boolean' },
      currency: { type: 'string' },
      locale: LOCALE,
    },
    ['columns', 'rows'],
  ),
  describe: () => ({ tool: 'show_table', category: 'visuals', tier: 0, title: say('visuals.mostrarUnaTabla'), details: {} }),
  async run(a) {
    const { locale, ...table } = a
    const r = readBoard({ locale, charts: [{ ...table, type: 'table' }] })
    if (!r.value) return rejected('show_table', r.issues)
    return shown(`Mostré a tu persona la tabla ${describeChart(r.value.charts[0]!)}. Ya la ve (puede ordenarla): no la repitas; comenta lo importante.`, r.issues, r.value)
  },
})

const LAYOUT_NAMES: Record<SlideLayout, string> = {
  title: 'portada',
  section: 'sección',
  bullets: 'puntos',
  columns: 'dos columnas',
  image: 'imagen',
  quote: 'cita',
  metric: 'cifra',
  chart: 'gráfica',
  table: 'tabla',
  timeline: 'línea de tiempo',
  comparison: 'comparación',
  agenda: 'agenda',
  closing: 'cierre',
  choice: 'pregunta con opciones',
  split: 'panel dividido',
  cards: 'tarjetas',
  steps: 'pasos',
  versus: 'comparativa',
  callout: 'destacado',
  gallery: 'galería',
  links: 'enlaces',
}

const showSlides = defineTool<{ title?: string; subtitle?: string; slides?: unknown[]; locale?: string }>({
  name: 'show_slides',
  group: 'visuals',
  description:
    'Presentación: una idea por lámina. {"layout","title"?,"subtitle"?,"notes"?: del orador}:\n' +
    '- title:(kicker?,byline?,image?) · section:(number?) · agenda:{items,current?} · closing:{bullets?,contact?}\n' +
    '- bullets:{bullets,image?} · columns:{left:{heading,bullets|text},right:{...}} · split:{chart|image,side?:left|right,text?,bullets?,metrics?}\n' +
    '- cards:2–6 {items:[{title,subtitle?,value?,badge?,detail?,tone?,bullets?}]} · steps:{style?:numbered|checklist|track,items:[{title,detail?,status?,date?}]}\n' +
    '- versus:{left:{heading,badge?,metric?,text?,bullets?,highlight?},right:{...},verdict?} · callout:{kicker?,title,body?,tone?,metrics?,bullets?,source?}\n' +
    '- quote:{quote,author?,role?} · metric:{metrics:[{value,label,format?,currency?,delta?,deltaFormat?,"trend"?: [números]}]}\n' +
    '- chart:{chart,takeaway?} · image:{image,caption?,bullets?} · gallery:{mode?,images} · links:{items}\n' +
    '- choice: una decisión suya, para tocar ahí mismo ({"title","subtitle"?,"options":2–4 {"label","detail"?,"recommended"?,"entonces"},"asunto"?}). Con entonces, Faro crea la pregunta (no llames también a ask_person). Sin entonces, las opciones solo se muestran. "ask": abierta.\n' +
    '"image": img_…, "last", "screen"|"screen:browser"|"screen:mac", URL o ruta local.',
  parameters: obj(
    {
      title: str('Título'),
      subtitle: str('Subtítulo'),
      slides: { type: 'array', description: 'Diapositivas', items: { type: 'object', additionalProperties: true } },
      locale: LOCALE,
    },
    ['title', 'slides'],
  ),
  describe: (a) => ({ tool: 'show_slides', category: 'visuals', tier: 0, title: say('visuals.mostrarLaPresentacionV', { v: a.title ? ` «${String(a.title).slice(0, 80)}»` : '' }), details: {} }),
  async run(a, ctx) {
    const r = readDeck(a, conversationImages(ctx))
    if (!r.value) return rejected('show_slides', r.issues)
    const deck = r.value.deck
    // Where each slide shown was in what the model wrote: the numbers it is told are its own, whatever was left out.
    const written = new Map(deck.slides.map((s, j) => [s, writtenAt(j, r.leftOut)]))
    const media = await fillMedia(ctx, r.value, 'show_slides')
    if (media.empty) return nothingShown(ctx, media, `No se mostró nada.\n${media.notes.join('\n')}`)
    // Choice slides: each tied to its question (an existing one, or made now from the options' «entonces»).
    const linked = linkChoices(ctx, deck, (s, j) => written.get(s) ?? j)
    if ('error' in linked) return nothingShown(ctx, media, `No se mostró nada: corrige esto y vuelve a llamar a show_slides con todo el contenido.\n${linked.error}`)
    const layouts = [...new Set(deck.slides.map((s) => LAYOUT_NAMES[s.layout]))].join(', ')
    const charts = deck.slides.flatMap((s) => ('chart' in s && s.chart ? [CHART_TYPE_NAMES[s.chart.type]] : []))
    const left = r.leftOut?.map((i) => i + 1) ?? []
    const leftWords = left.length ? ` No se ${left.length === 1 ? 'mostró la diapositiva' : 'mostraron las diapositivas'} ${andList(left)} (abajo, por qué).` : ''
    return shown(
      `Mostré a tu persona la presentación «${deck.title}» (${deck.slides.length} diapositivas: ${layouts}${charts.length ? `; gráficas: ${[...new Set(charts)].join(', ')}` : ''}). La tiene en el chat y la pasa deslizando. No repitas su contenido; dile en una frase qué contiene.${leftWords}${linked.lines.length ? `\n${linked.lines.join('\n')}` : ''}`,
      r.issues,
      r.value,
      media.notes,
      media.captures,
    )
  },
})

// ── Choice slides and their questions (docs/profundidad/05 · V1, V5) ─────────────────────────────────────────
//
// A tap on a choice slide answers an `ask_person` question by the question's option id. The slide's options are
// therefore never the model's own copy: they are rewritten from the question (ids, labels, which is recommended),
// keeping only the slide's one-line details. A slide whose options carry «entonces» makes its question here, in
// the same call (nothing to copy, nothing to get out of step). A slide without either only shows its options.

const sameLabel = (a: string, b: string) => normalize(a) === normalize(b)

/** The slide's options as the question has them: ids, labels and recommendation from the question; details kept. */
function optionsFrom(ask: Ask, mine: ChoiceOption[]): { options: ChoiceOption[]; changed: boolean } {
  let changed = mine.length !== ask.options.length
  const options = ask.options.map((o, i) => {
    const match = mine.find((m) => sameLabel(m.label, o.label))
    if (!match) changed = true
    const detail = match?.detail ?? (mine.length === ask.options.length && !mine.some((m) => ask.options.some((x) => sameLabel(x.label, m.label))) ? mine[i]?.detail : undefined)
    const out: ChoiceOption = { id: o.id, label: o.label }
    if (detail) out.detail = detail
    if (o.recommended) out.recommended = true
    return out
  })
  return { options, changed }
}

const STATUS_WORDS: Record<string, string> = { expired: 'caducó sin respuesta', withdrawn: 'se retiró' }

/** The place in what the model wrote of the `shown`-th slide shown, given the places left out (0-based). */
function writtenAt(shown: number, leftOut: number[] = []): number {
  let i = shown
  for (const gone of [...leftOut].sort((a, b) => a - b)) if (gone <= i) i++
  return i
}

/** «4», «4 y 9», «2, 4 y 9». */
const andList = (n: number[]) => (n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} y ${n.at(-1)}`)

/** `at`: where a slide was in what the model wrote, so that what it is told (slides[i], «la diapositiva n») is its own numbering. */
function linkChoices(ctx: ToolContext, deck: Deck, at: (s: Slide, shown: number) => number = (_s, shown) => shown): { lines: string[] } | { error: string } {
  const choices = deck.slides.flatMap((s, j) => (s.layout === 'choice' ? [{ s, i: at(s, j) }] : []))
  // What only the server needs (the agent's plans, the subject's key) never travels to the app.
  const strip = () => {
    for (const { s } of choices) {
      delete s.asunto
      for (const o of s.options) delete o.then
    }
  }
  if (!choices.length) return { lines: [] }
  const errors: string[] = []
  const toMake: typeof choices = []
  const lines: string[] = []
  const shownOnly: number[] = []
  let quiet = false
  try {
    quiet = !!ctx.app.conversations.get(ctx.conversationId).incognito
  } catch {}
  // First everything is checked, so that no question is made for a deck that is then refused.
  for (const { s, i } of choices) {
    const n = i + 1
    if (s.ask) {
      let ask: Ask | undefined
      try {
        ask = getAsk(ctx.app.db, s.ask)
      } catch {}
      if (!ask || ask.agentId !== ctx.agent.id) {
        errors.push(`- slides[${i}].ask: no tienes ninguna pregunta «${s.ask}». Usa el id que te dio ask_person o, mejor, quita "ask" y pon "entonces" en cada opción: Faro crea la pregunta.`)
        continue
      }
      if (ask.status !== 'open') {
        errors.push(
          ask.status === 'answered'
            ? `- slides[${i}].ask: ya te respondió «${ask.answer?.label ?? ''}» a «${ask.question}»: no la muestres como pregunta abierta; actúa según eso (o enséñala sin "ask", como resultado).`
            : `- slides[${i}].ask: la pregunta «${ask.question}» ${STATUS_WORDS[ask.status] ?? 'ya no está abierta'}; quita "ask" y pon "entonces" en cada opción si hace falta preguntar de nuevo.`,
        )
        continue
      }
      const { options, changed } = optionsFrom(ask, s.options)
      s.options = options
      if (changed) lines.push(`La diapositiva ${n} muestra las opciones de tu pregunta tal como son (${options.map((o) => `«${o.label}»`).join(', ')}), no las que escribiste en ella.`)
      lines.push(`La diapositiva ${n} responde a tu pregunta ${ask.id}: si toca una opción, te llega en un turno nuevo.`)
      continue
    }
    if (s.options.every((o) => o.then)) {
      if (quiet) {
        lines.push(`Esta conversación es de incógnito: la diapositiva ${n} solo muestra las opciones (no guardo preguntas). Pídele que te conteste en el chat.`)
        continue
      }
      const long = s.options.find((o) => o.label.length > 40)
      if (long) errors.push(`- slides[${i}].options: «${long.label.slice(0, 50)}» es largo para un botón: etiquetas de 1–4 palabras (máx. 40 caracteres); el resto va en "detail".`)
      else toMake.push({ s, i })
      continue
    }
    shownOnly.push(n)
  }
  if (errors.length) {
    strip()
    return { error: errors.join('\n') }
  }
  // Then the questions, all or none.
  const made: Ask[] = []
  try {
    const origin = originOf(ctx)
    let chat: string
    try {
      const here = ctx.app.conversations.get(ctx.conversationId)
      chat = here.kind === 'chat' ? here.id : ctx.app.conversations.current(ctx.agent.id).id
    } catch {
      chat = ctx.app.conversations.current(ctx.agent.id).id
    }
    const seen = lastPresence(ctx.app.db, new Date(Date.now() + 1), { inFaro: true })
    const foreground = origin === 'chat' && !ctx.background && !!seen && Date.now() - seen.getTime() < 10 * 60_000
    for (const { s, i } of toMake) {
      const rec = s.options.findIndex((o) => o.recommended)
      const result = createAsk(ctx.app, {
        agentId: ctx.agent.id,
        originConversationId: ctx.conversationId,
        conversationId: chat,
        question: s.title,
        why: s.subtitle,
        options: s.options.map((o) => ({ etiqueta: o.label, entonces: o.then })),
        recommended: rec >= 0 ? rec + 1 : undefined,
        asunto: s.asunto,
        tainted: ctx.tainted,
        origin,
        foreground,
      })
      made.push(result.ask)
      s.ask = result.ask.id
      s.options = optionsFrom(result.ask, s.options).options
      const where = result.delivered === 'chat' ? 'en su pantalla' : result.delivered === 'ahora' ? 'enviada ya a sus dispositivos' : `guardada para su próximo resumen${result.held ? ` (no avisé ya: ${result.held})` : ''}`
      lines.push(`La diapositiva ${i + 1} es tu pregunta ${result.ask.id} (${where}), con ${result.ask.options.map((o) => `«${o.label}»`).join(', ')} y «Más tarde». Si toca una, su respuesta te llega en un turno nuevo: termina tu turno.`)
    }
  } catch (e) {
    for (const a of made) withdrawAsk(ctx.app, a.id)
    strip()
    return { error: `- ${(e as Error).message}` }
  }
  if (shownOnly.length) lines.push(`${shownOnly.length === 1 ? `La diapositiva ${shownOnly[0]}` : `Las diapositivas ${shownOnly.join(', ')}`} solo muestra${shownOnly.length === 1 ? '' : 'n'} opciones (para mirar o votar): tocarlas no te llega. Para que elija ahí mismo, pon "entonces" en cada opción.`)
  strip()
  return { lines }
}

/**
 * Served messages: a deck's choice slides carry where their question stands (docs/profundidad/05 · V6), so a deck
 * opened again tomorrow still says what she chose, after the question left the app's live list.
 */
export function withChoiceState<T extends object>(db: Db, m: T): T {
  const v = (m as { visual?: unknown }).visual as VisualPayload | undefined
  if (!v || v.kind !== 'deck' || !v.deck.slides.some((s) => s.layout === 'choice' && s.ask)) return m
  const slides = v.deck.slides.map((s): Slide => {
    if (s.layout !== 'choice' || !s.ask) return s
    let ask: Ask | undefined
    try {
      ask = getAsk(db, s.ask)
    } catch {
      return s
    }
    return { ...s, state: { status: ask.status, later: ask.later, ...(ask.answer ? { option: ask.answer.option, label: ask.answer.label, text: ask.answer.text, at: ask.answer.at } : {}) } }
  })
  return { ...m, visual: { ...v, deck: { ...v.deck, slides } } }
}

/** Images this conversation has (generated or attached), newest last; "last" means the newest. */
function conversationImages(ctx: ToolContext): ImageCheck {
  let ids: string[] | undefined
  const all = () => (ids ??= ctx.app.conversations.messages(ctx.conversationId, { includeHidden: true }).flatMap((m) => (m.source === 'tool-image' ? [] : (m.images ?? []).map((i) => i.id))))
  return {
    resolve(ref) {
      const r = ref.trim()
      if (/^(last|latest|ultima|última|la ultima|la última)$/i.test(r)) return all().at(-1)
      return all().includes(r) ? r : undefined
    },
  }
}

/**
 * A call that shows nothing after all: what it kept in media/ for the visual (a capture of the screen, a picture from the
 * web, a file of hers) goes at once, since no message will point at it; the model hears why.
 */
function nothingShown(ctx: ToolContext, media: MediaReport, content: string): ToolResult {
  ctx.app.conversations.discardMedia(media.kept)
  return { content }
}

function rejected(tool: string, issues: Issue[]): ToolResult {
  const errors = issueText(issues, 'error')
  return { content: `No se mostró nada: corrige esto y vuelve a llamar a ${tool} con todo el contenido.\n${errors}` }
}

function shown(line: string, issues: Issue[], visual: ToolResult['visual'], notes: string[] = [], captures: string[] = []): ToolResult {
  const fixed = issueText(issues, 'fixed')
  const warnings = issueText(issues, 'warning')
  const parts = [line, ...notes]
  // What the server corrected is shown as corrected: say so if it matters, and write it right next time.
  if (fixed) parts.push(`Lo corregí al mostrarlo (ya se ve bien):\n${fixed}`)
  if (warnings) parts.push(`Avisos (se mostró igualmente; si alguno hace que se vea mal lo que importa, corrígelo y vuelve a llamarla; si no, tenlos en cuenta la próxima vez):\n${warnings}`)
  return { content: parts.join('\n'), visual, ...(captures.length ? { captures } : {}) }
}

const showImage = defineTool<{
  mode?: string
  title?: string
  subtitle?: string
  caption?: string
  image?: string
  path?: string
  label?: string
  detail?: string
  images?: unknown[]
  locale?: string
}>({
  name: 'show_image',
  group: 'visuals',
  description:
    'Muestra imagen o galería editorial. mode: resource (default), proof (pasos) o compare (2 imágenes antes/después). Fuente: img_…, last, screen|screen:browser|screen:mac, URL https://… o ruta local segura. Item: {image|path,label?,caption?,detail?}.',
  parameters: obj({
    mode: str('resource|proof|compare'),
    title: { type: 'string' },
    subtitle: { type: 'string' },
    caption: { type: 'string' },
    image: { type: 'string' },
    path: { type: 'string' },
    label: { type: 'string' },
    detail: { type: 'string' },
    images: { type: 'array', items: { type: 'object', additionalProperties: true } },
    locale: LOCALE,
  }),
  describe: (a) => ({
    tool: 'show_image',
    category: 'visuals',
    tier: 0,
    title: say((a.images?.length ?? 1) > 1 ? 'visuals.mostrarUnasImagenes' : 'visuals.mostrarUnaImagen'),
    details: {},
  }),
  async run(a, ctx) {
    const r = readShowImage(a, conversationImages(ctx))
    if (!r.value) return rejected('show_image', r.issues)
    const media = await fillMedia(ctx, r.value, 'show_image')
    if (media.empty) return nothingShown(ctx, media, `No se mostró nada.\n${media.notes.join('\n')}`)
    return shown(`Mostré a tu persona ${shownWords(r.value.charts, r.value.title)}. Ya lo ve en el chat: comenta en una o dos frases lo que importa.`, r.issues, r.value, media.notes, media.captures)
  },
})

export const visualTools = [showChart, showTable, showSlides, showImage]
