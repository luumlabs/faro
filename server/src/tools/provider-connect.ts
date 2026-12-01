import type { Provider } from '../providers/types.ts'
import { keyFits, keyProvider, keyProviders, offerProviderKey, openProviderKey, providerKeyRequest } from '../services/provider-key.ts'
import { siteName } from '../services/link-preview.ts'
import type { ProviderKeyProblem } from '../../../shared/provider-key.ts'
import { say } from '../i18n/index.ts'
import { rememberMasked } from './masked-secrets.ts'
import { isPersonSaid } from './provenance.ts'
import { maskSecret } from './secret-args.ts'
import { liveRequest } from './self.ts'
import { defineTool, obj, type Tool, type ToolContext, type ToolResult } from './types.ts'

/*
 * A model provider, connected by talking (`provider_connect`). Its key never crosses the chat's text:
 *
 *  - She has it: the tool opens a private form in the conversation, and her save connects (services/provider-key.ts).
 *  - Faro fetched it because she asked (it created it in the provider's console, in its browser): the agent passes it
 *    as `llave`. It is stored nowhere as it came (Tool.secretArgs, tools/secret-args.ts), leaves what the
 *    conversation kept of it (the page that showed it) and can no longer be typed there (masked-secrets.ts). It is
 *    checked with the provider and then waits, in memory, for her button: such a turn has read outside content, and a
 *    provider decides where what she says goes. The turn ends on a question the model never words, which says where
 *    Faro's browser read the key and what her yes changes; under it, a card with «Conectar» and «No». Only that button
 *    saves the key, through the form's own route and proof: no message of hers and no call of the model does.
 *
 * Only on her own message in a live chat with the main agent, only the catalog's providers that take a key, and always
 * at their own address; and a key is only offered for a provider she named herself in that conversation. Which model
 * to think with, dictation and voice are settings (faro_configure).
 */

const NOT_MAIN = 'Conectar un proveedor es cosa del agente principal de tu persona. Dile que se lo pida a él en su chat.'
const NOT_LIVE = 'Un proveedor solo se conecta cuando tu persona te lo pide en un chat contigo: no en tareas programadas, pasadas de fondo, encargos de otros agentes ni continuaciones sin un mensaje suyo detrás.'

const blocked = (content: string, next: ToolResult['next'] = 'report'): ToolResult => ({ content, outcome: 'blocked', effect: 'none', next })

const NOT_KEPT: Record<ProviderKeyProblem, (label: string) => string> = {
  rejected: (label) => `${label} rechazó esa llave: no se guardó nada. Comprueba que la copiaste entera, o crea otra.`,
  failed: (label) => `No pude comprobar la llave con ${label} ahora (no respondió como se esperaba): no se guardó nada. Prueba otra vez en un momento.`,
}

const plain = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

/** Her own words in this conversation name the provider (its id, or a word of its name): what the model says of it is not her asking. */
function namedByHer(ctx: ToolContext, p: Provider): boolean {
  const names = plain(`${p.id} ${p.label}`).match(/[\p{L}\p{N}]{3,}/gu) ?? []
  const hers = ctx.app.conversations.messages(ctx.conversationId, { includeHidden: true }).filter(isPersonSaid).map((m) => plain(m.content))
  return names.some((name) => hers.some((text) => new RegExp(`(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])`, 'u').test(text)))
}

/** The site of the page the agent's browser is on, if that page shows the key right now: asked of the browser, never read from what a page says of itself. */
async function shownOn(ctx: ToolContext, key: string): Promise<string | undefined> {
  try {
    const found = await ctx.app.bridge.call<{ url: string; total: number }>('find', { sessionKey: ctx.conversationId, text: key, noReopen: true }, { signal: ctx.signal })
    return found.total > 0 ? siteName(found.url) || undefined : undefined
  } catch {
    return undefined
  }
}

async function offer(ctx: ToolContext, p: Provider, key: string): Promise<ToolResult> {
  if (!keyFits(p.id, key)) return blocked(`Eso no tiene la forma de una llave de ${p.label}: no la probé ni la guardé. Si tu persona tiene la llave, llama sin llave y la pega ella en un formulario privado.`, 'fix_request')
  // From here it is a key: it leaves what this conversation kept, and the agent cannot type it anywhere later.
  rememberMasked(ctx.conversationId, key)
  const from = await shownOn(ctx, key)
  ctx.app.conversations.redact(ctx.conversationId, key, maskSecret(key))
  // A screenshot taken while the page showed it is not kept either (the model saw it in this turn).
  if (from) ctx.app.conversations.keepNoCaptures(ctx.conversationId, liveRequest(ctx))
  if (!namedByHer(ctx, p)) return blocked(`Tu persona no ha nombrado ${p.label} en esta conversación: no le ofrezco una llave que no pidió. No la probé ni la guardé.`)
  const outcome = await offerProviderKey(ctx.app, p, key, { conversationId: ctx.conversationId, humanMessageId: liveRequest(ctx), from })
  if (!outcome.ok) return blocked(NOT_KEPT[outcome.problem](p.label))
  return {
    content: `Probé con ${p.label} la llave que termina en …${key.slice(-4)}: vale. No está guardada, y ya no está en esta conversación. Faro ya le preguntó a tu persona, con sus propias palabras, si conecta ${p.label} con ella, y le puso un botón: el turno termina ahí, no añadas nada. Solo ese botón la guarda: ni un mensaje suyo ni otra llamada tuya.`,
    effect: 'none',
    next: 'user_action',
    endTurn: true,
    question: { kind: 'provider.key', text: outcome.question, asked: () => undefined },
  }
}

export const providerConnect = defineTool<{ proveedor: string; llave?: string }>({
  name: 'provider_connect',
  group: 'memory',
  // Short on purpose: every agent turn carries it. What to do next is in each result.
  description:
    'Conecta un proveedor de modelos si tu persona lo pide: sin llave abre en el chat un formulario privado para que la pegue; con una llave que conseguiste tú, Faro le pregunta antes de guardarla. Faro se configura con sus herramientas, nunca con su ventana ni su API.',
  parameters: obj({ proveedor: { type: 'string', enum: keyProviders().map((p) => p.id) }, llave: { type: 'string' } }, ['proveedor']),
  secretArgs: ['llave'],
  // Asking for a key, or holding one for her button, changes nothing: nothing here connects. Never the key in a title.
  describe: (a) => ({ tool: 'provider_connect', category: 'memory', tier: 0, title: say('selfTools.pedirLaLlaveDeLabel', { label: keyProvider(a.proveedor)?.label ?? String(a.proveedor ?? '').slice(0, 40) }), details: {} }),
  async run(a, ctx) {
    const p = keyProvider(a.proveedor)
    if (!p) return blocked(`Desde el chat se conectan los proveedores que usan una llave: ${keyProviders().map((x) => x.id).join(', ')}. Entrar con una cuenta (ChatGPT) o usar un modelo de su Mac se hace en Ajustes › Con qué piensa.`, 'fix_request')
    if (ctx.agent.role !== 'main') return blocked(NOT_MAIN)
    if (!liveRequest(ctx)) return blocked(NOT_LIVE)
    const key = typeof a.llave === 'string' ? a.llave.trim() : ''
    if (key) return offer(ctx, p, key)
    // A key that waits for her button is not taken by words, hers or the model's: the card is still before her.
    const waiting = providerKeyRequest(ctx.app, ctx.conversationId)
    if (waiting?.offer && waiting.provider === p.id) return { ...blocked(`La llave que conseguiste espera a que tu persona pulse «Conectar ${p.label}» (o «No») en el chat: solo ese botón la guarda, no lo que ella escriba ni esta llamada. Dile en una frase que lo pulse.`, 'user_action'), endTurn: true }
    openProviderKey(ctx.app, { conversationId: ctx.conversationId, humanMessageId: liveRequest(ctx), provider: p })
    return {
      content: `Abrí en el chat un formulario privado para la llave de ${p.label}: la pega tu persona y va directa a Faro, tú nunca la ves${p.keyUrl ? ` (se crea en ${p.keyUrl})` : ''}. Dile en una frase que la pegue ahí y termina tu turno: cuando la guarde, Faro la comprueba con ${p.label} y te avisa aquí. No le pidas que la escriba en el chat.`,
      effect: 'none',
      next: 'user_action',
      endTurn: true,
    }
  },
})

export const providerTools: Tool[] = [providerConnect]
