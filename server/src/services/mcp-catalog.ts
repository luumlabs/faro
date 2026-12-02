import { homedir } from 'node:os'
import { join } from 'node:path'
import { UserError } from '../util.ts'
import researched from './connectors.json' with { type: 'json' }
import { PROTON_CATALOG_ENTRY } from './proton-setup.ts'
import { say, type Key } from '../i18n/index.ts'
import connectorsEs from '../i18n/es/connectors.ts'

/*
 * The connector gallery. Entries come from a researched, verified list (docs/jueces/connectors.json, checked
 * against each vendor's live OAuth metadata, npm and PyPI on 2026-11-02) plus a few developer tools. How an
 * entry connects decides how it feels:
 *   - oauth-dcr: one click. Faro registers itself with the service and the person signs in in the browser.
 *   - oauth-manual: the service needs an OAuth client the person creates (Google, Slack, HubSpot…); Faro then
 *     runs the sign-in itself with that client and the scopes listed here.
 *   - api-key: a key or token the person pastes once (kept in the Keychain).
 *   - none: nothing to fill in (some open a sign-in of their own the first time).
 * Values the person gives replace {{FIELD}} placeholders in the URL, arguments, environment and headers.
 */

export interface CatalogField {
  key: string
  label: string
  secret?: boolean
  optional?: boolean
  default?: string
  helpUrl?: string
}

export type CatalogAuth = 'oauth-dcr' | 'oauth-manual' | 'api-key' | 'none'

export interface CatalogEntry {
  id: string
  name: string
  vendor: string
  category: string
  description: string
  transport: 'stdio' | 'http' | 'sse'
  auth: CatalogAuth
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  headers?: Record<string, string>
  fields: CatalogField[]
  scopes?: string[]
  official: boolean
  docs?: string
  note?: string
  /** Shown first in the gallery: everyday apps that connect in one step. */
  featured?: boolean
  /** Only under "Para desarrolladores". */
  developer?: boolean
  /** The vendor's own site, for its icon. */
  domain?: string
  /** What it does for the person, in 60 characters at most: the gallery's second line. */
  summary?: string
  /** Kept for connections already made, but not offered in the gallery. */
  hidden?: boolean
}

/** The gallery opens on these: everyday apps that connect in one step. */
// Proton first: its people asked for it by name; then everyday apps that connect in one step.
const FEATURED = ['proton', 'notion', 'todoist', 'canva', 'outlook']

/** Brand names only: the description says the rest. */
const NAMES: Record<string, string> = {
  atlassian: 'Jira',
  outlook: 'Outlook',
  exa: 'Exa',
  'google-workspace-local': 'Google Workspace',
  'microsoft-work-iq': 'Microsoft 365',
}

/** Offered elsewhere or cannot connect inside Faro's sandbox (telegram-mcp requires a prior Terminal SMS login in the host $HOME). */
const HIDDEN = new Set(['fetch', 'telegram'])

/** id → [vendor's domain, benefit in ≤ 60 characters]. */
const SHELF: Record<string, [string, string]> = {
  gmail: ['mail.google.com', 'Gmail oficial (requiere Workspace Developer Preview)'],
  'google-calendar': ['calendar.google.com', 'Tu agenda: ver, crear y mover eventos'],
  'google-drive': ['drive.google.com', 'Encuentra y lee tus archivos de Drive'],
  'google-docs': ['docs.google.com', 'Lee y escribe tus documentos'],
  'google-sheets': ['sheets.google.com', 'Lee y actualiza tus hojas de cálculo'],
  'google-slides': ['slides.google.com', 'Lee y prepara tus presentaciones'],
  'google-chat': ['chat.google.com', 'Lee y envía mensajes en tus espacios'],
  'google-contacts': ['contacts.google.com', 'Teléfonos y correos de tus contactos'],
  'google-tasks': ['tasks.google.com', 'Tus listas de tareas de Google'],
  'google-workspace-local': ['workspace.google.com', 'Gmail, Calendar y Drive (también @gmail.com personal)'],
  'google-maps': ['maps.google.com', 'Lugares, rutas y tiempos de viaje'],
  youtube: ['youtube.com', 'Busca vídeos y lee sus transcripciones'],
  bigquery: ['cloud.google.com', 'Consulta tus datos en BigQuery'],
  outlook: ['outlook.com', 'Tu correo, agenda y contactos de Microsoft'],
  onedrive: ['onedrive.live.com', 'Encuentra y lee tus archivos de OneDrive'],
  teams: ['teams.microsoft.com', 'Lee y envía mensajes en Teams'],
  'microsoft-work-iq': ['microsoft.com', 'Tu trabajo en Microsoft 365, para empresas'],
  slack: ['slack.com', 'Lee canales y envía mensajes'],
  telegram: ['telegram.org', 'Lee y envía mensajes de Telegram'],
  notion: ['notion.so', 'Busca, lee y escribe en tus páginas'],
  obsidian: ['obsidian.md', 'Busca y escribe en tus notas'],
  todoist: ['todoist.com', 'Tus tareas: añadir, completar y ordenar'],
  trello: ['trello.com', 'Tus tableros y tarjetas'],
  asana: ['asana.com', 'Tus proyectos y tareas de Asana'],
  monday: ['monday.com', 'Tus tableros y elementos de monday.com'],
  clickup: ['clickup.com', 'Tus tareas y documentos de ClickUp'],
  linear: ['linear.app', 'Issues y proyectos de tu equipo'],
  atlassian: ['atlassian.com', 'Issues de Jira y páginas de Confluence'],
  airtable: ['airtable.com', 'Lee y actualiza tus bases'],
  zapier: ['zapier.com', 'Miles de apps a través de tus Zaps'],
  box: ['box.com', 'Encuentra y lee tus archivos de Box'],
  dropbox: ['dropbox.com', 'Encuentra y lee tus archivos de Dropbox'],
  github: ['github.com', 'Repositorios, issues y pull requests'],
  gitlab: ['gitlab.com', 'Proyectos, issues y merge requests'],
  cloudflare: ['cloudflare.com', 'Tus sitios, DNS y Workers'],
  vercel: ['vercel.com', 'Tus proyectos y despliegues'],
  netlify: ['netlify.com', 'Tus sitios y despliegues'],
  supabase: ['supabase.com', 'Tu base de datos, solo lectura'],
  sentry: ['sentry.io', 'Errores y fallos de tus apps'],
  'hugging-face': ['huggingface.co', 'Modelos, datasets y Spaces'],
  figma: ['figma.com', 'Lee tus diseños desde la app de Figma'],
  canva: ['canva.com', 'Crea y edita diseños'],
  hubspot: ['hubspot.com', 'Contactos, empresas y negocios de tu CRM'],
  salesforce: ['salesforce.com', 'Registros y oportunidades de Salesforce'],
  intercom: ['intercom.com', 'Conversaciones y clientes de Intercom'],
  zendesk: ['zendesk.com', 'Tickets y clientes de Zendesk'],
  stripe: ['stripe.com', 'Pagos, clientes y facturas'],
  paypal: ['paypal.com', 'Facturas, pedidos y pagos'],
  ynab: ['ynab.com', 'Tu presupuesto: categorías, cuentas y gastos'],
  pocketsmith: ['pocketsmith.com', 'Tus cuentas y movimientos, solo para leer'],
  square: ['squareup.com', 'Ventas, pagos y catálogo'],
  'mercado-pago': ['mercadopago.com', 'Pagos y cobros de Mercado Pago'],
  shopify: ['shopify.com', 'Tu tienda: productos y pedidos'],
  'home-assistant': ['home-assistant.io', 'Luces, clima y aparatos de tu casa'],
  spotify: ['spotify.com', 'Tu música: buscar, reproducir y listas'],
  exa: ['exa.ai', 'Búsqueda web precisa para investigar'],
  'brave-search': ['search.brave.com', 'Búsqueda web privada'],
  filesystem: ['modelcontextprotocol.io', 'Lee y ordena una carpeta que elijas'],
  context7: ['context7.com', 'Documentación al día para programar'],
  thinking: ['modelcontextprotocol.io', 'Ayuda a planear problemas difíciles'],
  proton: ['proton.me', 'Tu correo, Drive y Pass de Proton'],
}

/** The gallery's look of an entry: brand name, icon domain, short benefit, place on the shelf. */
const shelve = <T extends CatalogEntry>(e: T): T => ({
  ...e,
  name: NAMES[e.id] ?? e.name,
  domain: SHELF[e.id]?.[0],
  summary: SHELF[e.id]?.[1] ?? (e.description.length <= 60 ? e.description : undefined),
  featured: FEATURED.includes(e.id),
  hidden: HIDDEN.has(e.id) || undefined,
})

const DEVELOPER_EXTRAS: CatalogEntry[] = [
  {
    id: 'filesystem',
    name: 'Archivos de una carpeta',
    vendor: 'Model Context Protocol (referencia)',
    category: 'Desarrollo',
    description: 'Leer y organizar archivos de una carpeta que elijas.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '{{FOLDER}}'],
    fields: [{ key: 'FOLDER', label: 'Carpeta', default: '~/Documents' }],
    official: true,
  },
  {
    id: 'context7',
    name: 'Context7',
    vendor: 'Upstash',
    category: 'Desarrollo',
    description: 'Documentación actualizada de librerías y APIs para programar.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    fields: [],
    official: true,
  },
  {
    id: 'thinking',
    name: 'Pensamiento paso a paso',
    vendor: 'Model Context Protocol (referencia)',
    category: 'Desarrollo',
    description: 'Ayuda a los agentes a planear problemas difíciles.',
    transport: 'stdio',
    auth: 'none',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    fields: [],
    official: true,
  },
]

function fromResearch(x: any): CatalogEntry {
  return {
    id: x.id,
    name: x.name,
    vendor: x.vendor ?? '',
    category: x.category ?? 'Productividad',
    description: x.description_es ?? '',
    transport: x.transport,
    auth: x.auth,
    url: x.url,
    command: x.command,
    args: x.args,
    env: x.env,
    headers: x.headers,
    fields: (x.fields ?? []).map((f: any) => ({ key: f.key, label: f.label_es ?? f.key, secret: !!f.secret, optional: !!f.optional, default: f.default, helpUrl: f.help_url })),
    scopes: x.oauth_meta?.scopes,
    official: !!x.official,
    docs: x.docs,
    note: x.notes,
    featured: FEATURED.includes(x.id),
    developer: x.category === 'Desarrollo' || x.category === 'Datos',
  }
}

/**
 * An entry as she reads it now (Ajustes › Conexiones): its benefit, description and, for the two of ours
 * without a brand, its name in her language. The catalog itself stays in Spanish (ids, categories, setup).
 */
export function localizedEntry<T extends CatalogEntry>(e: T): T {
  const id = e.id.replace(/[^A-Za-z0-9_]/g, '_')
  const has = (k: string) => Object.hasOwn(connectorsEs, k)
  return {
    ...e,
    ...(has(`name_${id}`) ? { name: say(`connectors.name_${id}` as Key) } : {}),
    ...(has(`sum_${id}`) && e.summary !== undefined ? { summary: say(`connectors.sum_${id}` as Key) } : {}),
    ...(has(`desc_${id}`) ? { description: say(`connectors.desc_${id}` as Key) } : {}),
  }
}

export const MCP_CATALOG: CatalogEntry[] = [...(researched as any[]).map(fromResearch), ...DEVELOPER_EXTRAS.map((e) => ({ ...e, developer: true }))].map(shelve)
MCP_CATALOG.push(shelve(PROTON_CATALOG_ENTRY)) // Proton has its own setup (services/proton-setup.ts)

export interface ServerDraft {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  /** A pre-registered OAuth client (services without dynamic registration) and the scopes to ask for. */
  oauthClient?: { client_id: string; client_secret?: string }
  scope?: string
}

const expandHome = (p: string) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p)

/** Turns a catalog entry plus the person's answers into a server definition. */
export function fromCatalog(id: string, values: Record<string, string>): ServerDraft {
  const e = MCP_CATALOG.find((x) => x.id === id)
  if (!e) throw new UserError(say('mcpCatalog.esaConexionNoEstaEnEl'), 404)
  const v: Record<string, string> = {}
  for (const f of e.fields) {
    const value = (values[f.key] ?? f.default ?? '').trim()
    if (!value && !f.optional) throw new UserError(say('mcpCatalog.faltaLabel', { label: f.label }))
    v[f.key] = value
  }
  const fill = (t: string) => t.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_m, k: string) => v[k] ?? '')
  const fillMap = (m?: Record<string, string>) => {
    const out: Record<string, string> = {}
    for (const [k, val] of Object.entries(m ?? {})) {
      const filled = fill(val)
      // Optional values left empty are simply not passed.
      if (filled.trim() && !/^Bearer\s*$/.test(filled)) out[k] = filled
    }
    return out
  }
  const draft: ServerDraft = {
    name: e.name,
    transport: e.transport,
    command: e.command,
    args: (e.args ?? []).map((a) => expandHome(fill(a))).filter((a) => a !== ''),
    url: e.url ? fill(e.url) : undefined,
    env: fillMap(e.env),
    headers: fillMap(e.headers),
  }
  if (e.auth === 'oauth-manual' && e.transport !== 'stdio') {
    const idKey = e.fields.find((f) => /CLIENT_ID$/.test(f.key))?.key
    const secretKey = e.fields.find((f) => /(CLIENT_SECRET|_SECRET)$/.test(f.key))?.key
    if (idKey && v[idKey]) draft.oauthClient = { client_id: v[idKey]!, client_secret: secretKey ? v[secretKey] || undefined : undefined }
    if (e.scopes?.length) draft.scope = e.scopes.join(' ')
  }
  if (draft.url && !/^https?:\/\//.test(draft.url)) throw new UserError(say('mcpCatalog.laDireccionNoEsValida'))
  return draft
}
