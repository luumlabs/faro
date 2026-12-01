import { defineTool, obj, str, bool, ToolError } from './types.ts'
import { say } from '../i18n/index.ts'

/** A plugin tool's tier: its declared risk (2 when unclear), and at least 2 when the plugin has internet. */
export function pluginTier(risk: unknown, network: boolean): 0 | 1 | 2 {
  const declared = risk === 0 || risk === 1 || risk === 2 ? risk : 2
  return network ? 2 : declared
}

/** What each tool of a plugin will do once installed, as the gate will treat it (registry.ts pluginTier). */
function toolEffect(risk: unknown, network: boolean): string {
  const tier = pluginTier(risk, network)
  if (tier === 2) return network ? 'con internet: cuenta como enviar datos fuera, te pregunta en «Pregúntame antes»' : 'efectos fuera de Faro: te pregunta en «Pregúntame antes»'
  return tier === 0 ? 'solo lee: se usa sin preguntarte' : 'cambio reversible: se usa sin preguntarte'
}

// ── Images ────────────────────────────────────────────────────────────────────────────────────────────────

const imageGenerate = defineTool<{ prompt: string; aspect?: 'square' | 'portrait' | 'landscape' }>({
  name: 'image_generate',
  group: 'images',
  description:
    'Crea una imagen y se la muestra a tu persona en el chat. Prompt en inglés, detallado (sujeto, estilo, luz, composición).',
  parameters: obj(
    { prompt: str('Descripción detallada de la imagen'), aspect: str('Formato', { enum: ['square', 'portrait', 'landscape'] }) },
    ['prompt'],
  ),
  describe: (a) => ({ tool: 'image_generate', category: 'images', tier: 1, title: say('create.crearUnaImagenDeV', { v: a.prompt.length > 80 ? `${a.prompt.slice(0, 80).replace(/\s+\S*$/, '')}…` : a.prompt }), details: a.prompt.length > 80 ? { Idea: a.prompt } : ({} as Record<string, string>) }),
  async run(a, ctx) {
    const img = await ctx.app.media.generateImage(a.prompt, a.aspect, { agentId: ctx.agent.id, alone: !!ctx.alone })
    return { content: `Imagen creada con ${img.engine} y mostrada a tu persona en el chat.`, attachments: [{ mime: img.mime, data: img.data.toString('base64') }] }
  },
})

// ── Plugins ───────────────────────────────────────────────────────────────────────────────────────────────

const pluginCreate = defineTool<{
  name: string
  description: string
  instructions?: string
  needs_internet?: boolean
  tools?: { name: string; description: string; parameters?: Record<string, unknown>; risk?: number; code: string }[]
}>({
  name: 'plugin_create',
  group: 'plugins',
  description:
    'Crea o actualiza un plugin de Faro (instrucciones y/o herramientas en JavaScript) para ti y los demás agentes. ' +
    'Cada herramienta es el cuerpo de `export default async function (args) { ... }` y devuelve texto o un objeto; puede usar fetch (si needs_internet) y guardar en ./data/, pero no leer otros archivos ni ejecutar programas. ' +
    'risk: 0 = solo lee, 1 = cambio reversible, 2 = efectos externos (pregunta antes).',
  parameters: obj(
    {
      name: str('Nombre corto, p. ej. "Tipo de cambio"'),
      description: str('Qué hace, en una frase'),
      instructions: str('Para los agentes: cuándo y cómo usarlo'),
      needs_internet: bool('true si las herramientas llaman a internet'),
      tools: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: str('snake_case'),
            description: str('Qué hace y cuándo usarla'),
            parameters: { type: 'object', description: 'JSON Schema de los argumentos' },
            risk: { type: 'integer', enum: [0, 1, 2] },
            code: str('Cuerpo de la función (JavaScript moderno, ESM)'),
          },
          required: ['name', 'description', 'code'],
        },
      },
    },
    ['name', 'description'],
  ),
  describe: (a, ctx) => {
    // The person approves exactly what will run: every instruction and every line of code, nothing cut.
    const existing = ctx.app.plugins.list().find((p) => p.slug === ctx.app.plugins.slugFor(a.name))
    return {
      tool: 'plugin_create',
      category: 'plugins',
      tier: 2,
      title: existing ? `Reemplazar el plugin «${existing.name}»` : `Instalar el plugin «${a.name}»`,
      details: {
        ...(existing ? { Atención: `Ya existe «${existing.name}» (${existing.createdBy === 'agent' ? 'creado por un agente' : 'instalado por ti'}); se reemplaza por completo y sus datos guardados se borran.` } : {}),
        Qué: a.description,
        Conexión: a.needs_internet ? 'Con internet: sus herramientas pueden enviar y recibir datos de cualquier sitio' : 'Sin internet',
        // Each tool with what it will do without asking: the risk is what the agent declared, shown as it will count.
        Herramientas: (a.tools ?? []).map((t) => `${t.name.replace(/_/g, ' ')} (${toolEffect(t.risk, !!a.needs_internet)})`).join('\n') || 'Solo instrucciones',
        ...(a.instructions?.trim() ? { Instrucciones: a.instructions.trim() } : {}),
        Código: (a.tools ?? []).map((t) => `// ${t.name}\n${t.code}`).join('\n\n') || '—',
      },
    }
  },
  async run(a, ctx) {
    const plugin = await ctx.app.plugins.write({ name: a.name, description: a.description, instructions: a.instructions, network: a.needs_internet, tools: a.tools, createdBy: 'agent' })
    ctx.app.activity.add(ctx.agent.id, 'plugin', say('create.creoElPluginName', { name: plugin.name }), { slug: plugin.slug })
    return { content: `Plugin «${plugin.name}» instalado y activo con ${plugin.tools.length} herramienta(s): ${plugin.tools.map((t) => `plugin__${plugin.slug.replace(/-/g, '_')}__${t.name}`).join(', ') || 'solo instrucciones'}. Ya puedes usarla.` }
  },
})

const pluginList = defineTool<{}>({
  name: 'plugin_list',
  group: 'plugins',
  description: 'Lista los plugins instalados, activos o no.',
  parameters: obj({}),
  describe: () => ({ tool: 'plugin_list', category: 'plugins', tier: 0, title: say('create.verPlugins'), details: {} }),
  async run(_a, ctx) {
    const list = ctx.app.plugins.list()
    if (!list.length) return { content: 'No hay plugins instalados.' }
    return { content: list.map((p) => `${p.enabled ? '●' : '○'} ${p.name} (${p.slug}) — ${p.description} — ${p.tools.map((t) => t.name).join(', ') || 'instrucciones'}`).join('\n') }
  },
})

export const createTools = [imageGenerate, pluginCreate, pluginList]

export { ToolError }
