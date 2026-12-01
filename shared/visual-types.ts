/*
 * The names a piece of a visual may be given (show_chart's `type`, or a slide's layout that names a piece), as the
 * piece each one is. The server reads the model's pieces by them (server/src/tools/visual-schema.ts); the chat's line
 * of work says what is on its way by them, before the result tells what was drawn (ui/src/components/chat/steps.ts).
 * One list for both, so the line never names a piece the server reads as another.
 *
 * A name is folded before it is looked up: without accents, in lower case, without spaces, dashes or underscores
 * («Línea de tiempo» → «lineadetiempo»). `patch` is what the name implies («hbar» is a bar drawn across), unless the
 * piece says otherwise.
 */

export const CHART_TYPE_ALIASES = {
  bar: { type: 'bar' }, bars: { type: 'bar' }, barras: { type: 'bar' }, column: { type: 'bar' }, columns: { type: 'bar' }, columnas: { type: 'bar' },
  hbar: { type: 'bar', patch: { horizontal: true } }, horizontalbar: { type: 'bar', patch: { horizontal: true } }, barh: { type: 'bar', patch: { horizontal: true } }, barrashorizontales: { type: 'bar', patch: { horizontal: true } },
  stackedbar: { type: 'bar', patch: { stacked: true } }, stacked: { type: 'bar', patch: { stacked: true } }, groupedbar: { type: 'bar' }, apiladas: { type: 'bar', patch: { stacked: true } },
  line: { type: 'line' }, lines: { type: 'line' }, linea: { type: 'line' }, lineas: { type: 'line' }, trend: { type: 'line' }, tendencia: { type: 'line' },
  area: { type: 'area' }, areas: { type: 'area' }, stackedarea: { type: 'area', patch: { stacked: true } },
  combo: { type: 'combo' }, mixed: { type: 'combo' }, barline: { type: 'combo' }, combinado: { type: 'combo' },
  pie: { type: 'pie' }, tarta: { type: 'pie' }, pastel: { type: 'pie' }, circular: { type: 'pie' }, quesito: { type: 'pie' },
  donut: { type: 'donut' }, doughnut: { type: 'donut' }, dona: { type: 'donut' }, anillo: { type: 'donut' }, ring: { type: 'donut' },
  scatter3d: { type: 'scatter3d' }, bar3d: { type: 'bar3d' }, line3d: { type: 'line3d' },
  scatter: { type: 'scatter' }, dispersion: { type: 'scatter' }, puntos: { type: 'scatter' }, bubble: { type: 'bubble' }, burbujas: { type: 'bubble' },
  histogram: { type: 'histogram' }, histograma: { type: 'histogram' }, distribution: { type: 'histogram' }, distribucion: { type: 'histogram' },
  heatmap: { type: 'heatmap' }, mapadecalor: { type: 'heatmap' }, matrix: { type: 'heatmap' }, matriz: { type: 'heatmap' },
  funnel: { type: 'funnel' }, embudo: { type: 'funnel' },
  waterfall: { type: 'waterfall' }, cascada: { type: 'waterfall' }, bridge: { type: 'waterfall' },
  flow: { type: 'flow' }, flows: { type: 'flow' }, sankey: { type: 'flow' }, flujo: { type: 'flow' }, flujos: { type: 'flow' }, alluvial: { type: 'flow' }, aluvial: { type: 'flow' },
  radar: { type: 'radar' }, spider: { type: 'radar' }, arana: { type: 'radar' },
  gauge: { type: 'gauge' }, meter: { type: 'gauge' }, indicador: { type: 'gauge' }, velocimetro: { type: 'gauge' }, progressring: { type: 'gauge' }, ring_progress: { type: 'gauge' },
  progress: { type: 'progress' }, progreso: { type: 'progress' }, progressbars: { type: 'progress' }, barrasdeprogreso: { type: 'progress' }, goals: { type: 'progress' }, metas: { type: 'progress' },
  kpi: { type: 'kpi' }, kpis: { type: 'kpi' }, cifra: { type: 'kpi' }, cifras: { type: 'kpi' }, cards: { type: 'kpi' }, stats: { type: 'kpi' }, stat: { type: 'kpi' }, metrics: { type: 'kpi' }, metricas: { type: 'kpi' }, sparkline: { type: 'kpi' }, sparklines: { type: 'kpi' }, tarjetas: { type: 'kpi' },
  table: { type: 'table' }, tabla: { type: 'table' }, grid: { type: 'table' },
  timeline: { type: 'timeline' }, lineadetiempo: { type: 'timeline' }, cronologia: { type: 'timeline' }, roadmap: { type: 'timeline' }, hitos: { type: 'timeline' }, milestones: { type: 'timeline' },
  comparison: { type: 'comparison' }, comparacion: { type: 'comparison' }, compare: { type: 'comparison' }, versus: { type: 'comparison' }, vs: { type: 'comparison' }, proscons: { type: 'comparison' }, prosycontras: { type: 'comparison' },
  steps: { type: 'steps' }, pasos: { type: 'steps' }, plan: { type: 'steps' }, process: { type: 'steps' }, proceso: { type: 'steps' },
  checklist: { type: 'steps', patch: { style: 'checklist' } }, todo: { type: 'steps', patch: { style: 'checklist' } }, tareas: { type: 'steps', patch: { style: 'checklist' } }, lista: { type: 'steps', patch: { style: 'checklist' } },
  calendar: { type: 'calendar' }, calendario: { type: 'calendar' }, agenda: { type: 'calendar', patch: { view: 'agenda' } }, schedule: { type: 'calendar', patch: { view: 'agenda' } }, month: { type: 'calendar', patch: { view: 'month' } }, week: { type: 'calendar', patch: { view: 'week' } }, semana: { type: 'calendar', patch: { view: 'week' } },
  tree: { type: 'tree' }, arbol: { type: 'tree' }, org: { type: 'tree' }, orgchart: { type: 'tree' }, organigrama: { type: 'tree' }, hierarchy: { type: 'tree' }, jerarquia: { type: 'tree' }, mindmap: { type: 'tree' }, mapamental: { type: 'tree' },
  quadrant: { type: 'quadrant' }, quadrants: { type: 'quadrant' }, cuadrante: { type: 'quadrant' }, cuadrantes: { type: 'quadrant' }, matrix2x2: { type: 'quadrant' }, matriz2x2: { type: 'quadrant' }, '2x2': { type: 'quadrant' }, eisenhower: { type: 'quadrant' }, prioridades: { type: 'quadrant' }, bcg: { type: 'quadrant' },
  diagram: { type: 'diagram' }, diagrama: { type: 'diagram' }, flowchart: { type: 'diagram' }, flujograma: { type: 'diagram' }, architecture: { type: 'diagram' }, arquitectura: { type: 'diagram' }, workflow: { type: 'diagram' }, grafo: { type: 'diagram' }, dag: { type: 'diagram' }, esquema: { type: 'diagram' }, mermaid: { type: 'diagram' },
  facts: { type: 'facts' }, fact: { type: 'facts' }, ficha: { type: 'facts' }, factsheet: { type: 'facts' }, infobox: { type: 'facts' }, profile: { type: 'facts' }, perfil: { type: 'facts' }, keyfacts: { type: 'facts' }, datosclave: { type: 'facts' },
  weather: { type: 'weather' }, tiempo: { type: 'weather' }, clima: { type: 'weather' }, forecast: { type: 'weather' }, prevision: { type: 'weather' }, pronostico: { type: 'weather' }, meteo: { type: 'weather' },
  route: { type: 'route' }, ruta: { type: 'route' }, trayecto: { type: 'route' }, itinerary: { type: 'route' }, itinerario: { type: 'route' }, journey: { type: 'route' }, trip: { type: 'route' }, viaje: { type: 'route' },
  links: { type: 'links' }, link: { type: 'links' }, enlaces: { type: 'links' }, articles: { type: 'links' }, articulos: { type: 'links' }, linkcards: { type: 'links' }, previews: { type: 'links' },
  gallery: { type: 'gallery' }, galeria: { type: 'gallery' }, images: { type: 'gallery' }, imagenes: { type: 'gallery' }, photos: { type: 'gallery' }, fotos: { type: 'gallery' },
  files: { type: 'files' }, file: { type: 'files' }, archivos: { type: 'files' }, archivo: { type: 'files' }, documents: { type: 'files' }, documentos: { type: 'files' }, adjuntos: { type: 'files' },
} as const

export type ChartTypeAlias = (typeof CHART_TYPE_ALIASES)[keyof typeof CHART_TYPE_ALIASES]

/** A name as it is looked up: «Línea de tiempo» → «lineadetiempo». */
export const foldTypeName = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[\s_-]+/g, '')

/**
 * The piece a name stands for, or undefined. Only the list's own names: «constructor» or «toString» are no piece,
 * whatever every object inherits.
 */
export function chartTypeAlias(name: unknown): ChartTypeAlias | undefined {
  if (typeof name !== 'string') return undefined
  const k = foldTypeName(name)
  return Object.hasOwn(CHART_TYPE_ALIASES, k) ? CHART_TYPE_ALIASES[k as keyof typeof CHART_TYPE_ALIASES] : undefined
}
