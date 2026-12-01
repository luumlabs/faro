import { useCallback, useEffect, useRef, useState } from 'react'
import { autonomySigningMessage, biometricError, FaroSecure, openExternal, platform, ruleDeleteSigningMessage } from '../api/platform.ts'
import { clearAllDrafts } from '../api/drafts.ts'
import { api, getState, setState, useStore, type Agent, type Provider } from '../api/store.ts'
import { lang, t } from '../i18n/index.ts'
import { eraseSigningMessage, firstModel, isOn, removalNeedsProof, sentence, type BrowserProfile, type ModelInfo, type Rule } from './logic.ts'

/*
 * Lo que Ajustes y la bienvenida le piden al servidor. Las tres cosas que dan más mano a Faro (el modo automático,
 * quitar un «pregúntame» o un «nunca», borrarlo todo) llevan la prueba fuerte de cada aparato: en la Mac las hace el
 * proceso principal de la app tras Touch ID (la ventana nunca tiene ese token); en el iPhone, una firma de Face ID
 * sobre un número de un solo uso. En una pestaña de desarrollo no hay ninguna de las dos: el servidor dice que no,
 * con su frase.
 */

const freshNonce = async () => String((await api().post<{ nonce: string }>('/api/rules/nonce')).nonce)

async function faceId(message: string, reason: string): Promise<string> {
  try {
    return (await FaroSecure.sign({ message, reason, lang })).signature
  } catch (e) {
    throw biometricError(e)
  }
}

/**
 * Su regla: Face ID es para el dinero y para el Cofre, no para trabajar con Faro. Lo que toca dinero o secretos (un
 * tope más alto, un banco, ver más de su dinero, una tarjeta, una contraseña, la llave de un modelo) y exportarlo
 * todo: en la Mac es una petición corriente; en el iPhone lo firma ella con Face ID. La firma ata un número de un solo uso de la Mac a esa petición exacta (su
 * ruta y su cuerpo: shared/proof.ts), así que no sirve para otra cosa ni otra vez. `reason` es la frase que enseña
 * Face ID. `widens`: si el cambio da más mano (shared/widening.ts); lo que la quita nunca pide nada. El cuerpo va
 * derecho a la petición: aquí no se guarda ni se repite.
 */
export function signed<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body: unknown, reason: string, widens = true): Promise<T> {
  return api().signed<T>(method, path, body, reason, widens)
}

/** `signed` for an answer that is a file: the bytes come back as a Blob, never parsed (api/client.ts `signedBlob`). */
export function signedBlob(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body: unknown, reason: string, widens = true): Promise<Blob> {
  return api().signedBlob(method, path, body, reason, widens)
}

/** «Hace las cosas solo» pide la prueba fuerte; volver a que pregunte, nada. La respuesta son los ajustes. */
export async function setAutonomy(mode: 'auto' | 'ask') {
  let settings: unknown
  if (mode === 'auto' && platform === 'desktop' && window.faroDesktop?.setAutonomyStrong) settings = await window.faroDesktop.setAutonomyStrong('auto')
  else if (mode === 'auto' && platform === 'mobile') {
    const nonce = await freshNonce()
    const signature = await faceId(autonomySigningMessage(nonce, mode), t('ajustes.motivoAuto'))
    settings = await api().post('/api/autonomy', { mode, nonce, signature })
  } else settings = await api().post('/api/autonomy', { mode })
  if (settings && typeof settings === 'object') setState({ settings })
}

/** Ponerlo en pausa y reanudarlo, desde cualquier parte. */
export async function setPaused(paused: boolean) {
  const r = await api().post<{ paused: boolean }>('/api/pause', { paused })
  // La pausa no llega con `settings.updated`: se anota aquí con lo que respondió el servidor.
  setState((s) => ({ settings: { ...s.settings, paused: !!r.paused } }))
}

/** Un ajuste corriente. El servidor se salta en silencio lo que no vale: lo que cuenta es lo que devuelve. */
export async function saveSetting(patch: Record<string, unknown>) {
  const settings = await api().patch<Record<string, unknown>>('/api/settings', patch)
  setState({ settings })
  return settings
}

export async function removeRule(rule: Rule) {
  if (removalNeedsProof(rule)) {
    if (platform === 'desktop' && window.faroDesktop?.deleteRulesStrong) return window.faroDesktop.deleteRulesStrong([rule.id])
    if (platform === 'mobile') {
      const nonce = await freshNonce()
      const signature = await faceId(ruleDeleteSigningMessage(nonce, [rule.id]), t('ajustes.motivoRegla'))
      return api().post('/api/rules/delete', { ids: [rule.id], nonce, signature })
    }
  }
  return api().del(`/api/rules/${rule.id}`)
}

/** Borrarlo todo: la frase escrita y la prueba fuerte. */
export async function eraseEverything(confirm: string) {
  const done = await (async () => {
    if (platform === 'desktop' && window.faroDesktop) return window.faroDesktop.decideStrong('', 'erase', { confirm })
    if (platform === 'mobile') {
      const nonce = await freshNonce()
      const signature = await faceId(eraseSigningMessage(nonce), t('ajustes.motivoBorrar'))
      return api().post('/api/erase', { confirm, nonce, signature })
    }
    return api().post('/api/erase', { confirm })
  })()
  // What she had half-written is hers on this device, and it is part of what she asked to erase.
  clearAllDrafts()
  return done
}

/** Una copia lista para salir: en el iPhone espera a un segundo toque, que es el que abre la hoja de compartir. */
export interface ExportFile {
  file: File
}

/**
 * Lo que Faro guarda de ella, a un archivo: en la Mac como descarga. En el iPhone, la hoja de compartir solo se abre
 * dentro de los ~5 s siguientes a un toque, y entre Face ID y la descarga pasa más: aquí se prepara el archivo y se
 * devuelve; `shareExport`, en un toque suyo, lo comparte.
 */
export async function exportEverything(): Promise<ExportFile | undefined> {
  // The bytes the server streamed go to the file as they are: her history may be hundreds of MB, and a parse followed
  // by a re-stringify would hold it several times over (and stop at the longest string the web view can build).
  const bytes = await signedBlob('GET', '/api/export', undefined, t('ajustes.motivoExportar'))
  const name = `faro-${new Date().toISOString().slice(0, 10)}.json`
  // Only the label changes (the server adds a charset): a slice of a Blob shares its bytes, it does not copy them.
  const blob = bytes.slice(0, bytes.size, 'application/json')
  if (platform === 'mobile' && typeof File !== 'undefined' && navigator.canShare) {
    const file = new File([blob], name, { type: 'application/json' })
    if (navigator.canShare({ files: [file] })) return { file }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
  return undefined
}

/** Abre la hoja de compartir con la copia: se llama de inmediato en el toque (sin esperar nada antes). */
export function shareExport(copy: ExportFile): Promise<void> {
  // Cerrar la hoja sin elegir nada no es un fallo.
  return navigator.share({ files: [copy.file] }).catch((e: unknown) => {
    const name = (e as { name?: string })?.name
    if (name === 'AbortError') return
    throw name === 'NotAllowedError' ? new Error(t('ajustes.compartirNoSalio')) : e
  })
}

// ── Con qué piensa ──

const putProvider = (status: Provider) => setState((s) => ({ providers: s.providers.map((p) => (p.id === status.id ? status : p)) }))

/**
 * Prueba la llave y, si sirve, la guarda. No cambia con qué piensa nadie: eso es `thinkWith`. Desde el iPhone lo
 * firma ella: con otra llave, lo que Faro piense iría a la cuenta de quien la puso.
 */
export async function connectKey(id: string, apiKey: string) {
  putProvider(await signed<Provider>('POST', `/api/providers/${id}/connect`, { apiKey }, t('ajustes.motivoLlave')))
}

export interface LocalServer {
  label: string
  baseUrl: string
  models: string[]
}

export async function connectLocal(server: LocalServer) {
  putProvider(await api().put<Provider>('/api/providers/local', { baseUrl: server.baseUrl, enabled: true }))
}

/** El agente principal pasa a pensar con ese modelo, y el equipo con él (el servidor se lo lleva a los demás y avisa: agents.ts teamFollowsMain). */
export async function thinkWith(provider: string, model: string) {
  const main = getState().agents.find((a) => a.role === 'main') ?? (await api().get<Agent[]>('/api/agents')).find((a) => a.role === 'main')
  if (!main) throw new Error(t('ajustes.sinAgente'))
  const agent = await api().patch<Agent>(`/api/agents/${main.id}`, { provider, model })
  setState((s) => ({ agents: s.agents.map((a) => (a.id === agent.id ? agent : a)) }))
}

/** Cuánto piensa Faro antes de contestar: «auto» o uno de los niveles de su modelo. */
export async function setEffort(level: string) {
  const main = getState().agents.find((a) => a.role === 'main')
  if (!main) throw new Error(t('ajustes.sinAgente'))
  const agent = await api().patch<Agent>(`/api/agents/${main.id}`, { reasoning: level })
  setState((s) => ({ agents: s.agents.map((a) => (a.id === agent.id ? agent : a)) }))
}

/** Estrenar un proveedor recién conectado con su modelo de siempre (o el primero que sirva de su lista). */
export async function thinkWithFirst(provider: string) {
  const models = await api()
    .get<ModelInfo[]>(`/api/providers/${provider}/models`)
    .catch(() => [] as ModelInfo[])
  const model = firstModel(provider, models)
  if (!model) throw new Error(t('ajustes.sinModelos'))
  await thinkWith(provider, model)
}

/** Se borra su llave (o se cierra su sesión). No cambia con qué piensa nadie: si era el del agente principal, se queda sin modelo hasta que ella elija otro. */
export async function disconnectProvider(id: string) {
  putProvider(await api().put<Provider>(`/api/providers/${id}`, { apiKey: null }))
}

/**
 * Entrar con una cuenta en vez de pegar una llave: el servidor da la dirección (solo a la app de la Mac) y se abre
 * fuera, en el navegador. Lo que vuelve de allí lo recibe el servidor, nunca esta página.
 */
export async function startSignIn(kind: 'chatgpt' | 'openrouter', fresh = false): Promise<string> {
  const r = kind === 'chatgpt' ? await api().post<{ url?: string }>('/api/providers/chatgpt/connect', { fresh }) : await api().post<{ url?: string }>('/api/providers/openrouter/connect')
  const url = String(r?.url ?? '')
  if (!/^https:\/\//.test(url)) throw new Error(t('ajustes.noSePudo'))
  openExternal(url)
  return url
}

/**
 * Espera a que el servidor diga que ese proveedor ya está conectado: lo avisa con `providers.updated` y, por si el
 * aviso se pierde, se le pregunta cada pocos segundos. `false` si se deja de esperar antes (ella canceló o cerró).
 */
export function untilConnected(id: string, signal: AbortSignal): Promise<boolean> {
  const connected = () => getState().providers.some((p) => p.id === id && isOn(p))
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearInterval(timer)
      off()
      signal.removeEventListener('abort', stop)
      resolve(ok)
    }
    // Si se deja de esperar justo cuando acaba de conectarse (la pantalla cambia en ese instante), cuenta como conectado.
    const stop = () => finish(connected())
    const look = () =>
      void api()
        .get<Provider[]>('/api/providers')
        .then((providers) => {
          if (done) return
          setState({ providers })
          if (connected()) finish(true)
        })
        .catch(() => undefined)
    const off = api().on((e: { type?: string }) => e?.type === 'providers.updated' && look())
    const timer = setInterval(look, 3000)
    signal.addEventListener('abort', stop)
    if (signal.aborted) stop()
  })
}

/** Estrenar un proveedor al que se acaba de entrar: OpenRouter con el modelo que el servidor eligió para esa cuenta (uno gratis si no tiene saldo). */
export async function thinkWithSignedIn(provider: string) {
  const pick = provider === 'openrouter' ? await api().get<{ model?: string }>('/api/providers/openrouter/model').catch(() => undefined) : undefined
  if (pick?.model) await thinkWith(provider, pick.model)
  else await thinkWithFirst(provider)
}

/** Lo que guarda el navegador de cada agente (el de Faro y, si los hay, los de los demás): dónde tiene sesión iniciada. */
export async function readSessions(agentIds: string[]): Promise<{ agentId: string; profile: BrowserProfile }[]> {
  return Promise.all(agentIds.map(async (agentId) => ({ agentId, profile: await api().get<BrowserProfile>(`/api/agents/${agentId}/browser`) })))
}

// ── Leer y hacer, para las pantallas ──

/**
 * Una lista del servidor que se mantiene al día: se lee al abrir, al volver la conexión y cuando llega uno de los
 * avisos que la cambian (la mayoría no trae datos: significa «vuelve a leer»).
 */
export function useLoad<T>(path: string | null, events: string[] = []): { data: T | undefined; failed: string; reload: () => void } {
  const epoch = useStore((s) => s.connectionEpoch)
  const [data, setData] = useState<T>()
  const [failed, setFailed] = useState('')
  const [turn, setTurn] = useState(0)
  const key = events.join(' ')
  useEffect(() => {
    if (!path) return
    let alive = true
    let generation = 0
    const load = () => {
      const request = ++generation
      return api()
        .get<T>(path)
        .then((d) => alive && request === generation && (setData(d), setFailed('')))
        .catch((e) => alive && request === generation && setFailed(sentence(e)))
    }
    void load()
    const off = key ? api().on((e: { type?: string }) => e?.type && key.split(' ').includes(e.type) && void load()) : undefined
    return () => {
      alive = false
      off?.()
    }
  }, [path, key, epoch, turn])
  return { data, failed, reload: useCallback(() => setTurn((n) => n + 1), []) }
}

/** Hacer una cosa cada vez: mientras tanto `busy`; si falla, su frase en `failed` (se borra al volver a intentar). */
export function useAct() {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  const running = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const run = useCallback(async (fn: () => Promise<unknown>): Promise<boolean> => {
    if (running.current) return false
    running.current = true
    setBusy(true)
    setFailed('')
    try {
      await fn()
      return true
    } catch (e) {
      if (alive.current) setFailed(sentence(e))
      return false
    } finally {
      running.current = false
      if (alive.current) setBusy(false)
    }
  }, [])
  return { busy, failed, run, clear: useCallback(() => setFailed(''), []) }
}

/**
 * «Entrar con Google» para Gemini: el ID y el secreto del cliente que ella creó en su proyecto de Google Cloud van
 * derechos al servidor (solo desde la app de la Mac) y este devuelve la dirección de Google, que se abre fuera. El
 * secreto no se guarda en la página ni se repite; lo que vuelve de Google lo recibe el servidor.
 */
export async function startGoogleSignIn(clientId: string, clientSecret: string): Promise<void> {
  const r = await api().post<{ url?: string }>('/api/providers/google/signin', { clientId, clientSecret })
  const url = String(r?.url ?? '')
  if (!url.startsWith('https://accounts.google.com/')) throw new Error(t('ajustes.noSePudo'))
  openExternal(url)
}
