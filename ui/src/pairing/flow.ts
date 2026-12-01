import { endpointUrl, mobileNodeName, mobileOS, FaroSecure, FaroTailscale, savePairing, storedDeviceToken, tailnetEndpoint, tokenHash, type Endpoint } from '../api/platform.ts'
import { pairingFor, pairRequest, tailnetStage, type PairingCode, type TailnetStage } from './code.ts'
import { tailnetErrorKey } from '../api/tailnet-error.ts'
import { t } from '../i18n/index.ts'

/*
 * Unir este iPhone con la Mac, paso a paso (el contrato, §11 «Phone side»):
 *   1. entrar en la red privada y esperar a que esté encendida (si hace falta, ella inicia sesión en Tailscale);
 *   2. crear la llave nueva de este iPhone, en espera: la que ya hubiera sigue valiendo hasta que la Mac acepte;
 *   3. canjear el código en la Mac (`POST /api/pair/complete`, sin Authorization);
 *   4. guardar el enlace y el token, y dar por buena la llave nueva.
 * Si algo falla a medias, la llave en espera se descarta y el enlace anterior queda como estaba.
 *
 * Aquí no hay frases: cada etapa y cada fallo salen con un nombre, y la pantalla (views/Pair.tsx) los cuenta.
 */

export type Stage = TailnetStage | 'key' | 'mac'

/**
 * Por qué no se pudo: lo dejó ella (cancelled), la red privada tardó demasiado (timeout) o no arrancó (network), el
 * código es del simulador (simulator), no se pudo crear la llave (key), no se llega a la Mac (unreachable), la Mac
 * dijo que no —con su frase— (refused), o no se pudo guardar en este iPhone (save).
 */
export type PairFailure = 'cancelled' | 'timeout' | 'network' | 'simulator' | 'key' | 'unreachable' | 'refused' | 'save'

export class PairError extends Error {
  kind: PairFailure
  /** La frase del servidor, cuando la dio. */
  said?: string
  constructor(kind: PairFailure, said?: string) {
    super(said ?? `pairing: ${kind}`)
    this.kind = kind
    this.said = said
  }
}

export interface PairHooks {
  /** El nombre de este iPhone, como lo verá en la Mac. */
  deviceName: string
  stage(stage: Stage, info?: { authURL?: string }): void
  cancelled(): boolean
  /** Un código directo nombra un servidor: ella confirma cuál antes de mandarle nada. */
  confirmDirect(host: string): Promise<boolean>
}

const LOGIN_WAIT_MS = 10 * 60_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function pairWithMac(code: PairingCode, hooks: PairHooks): Promise<void> {
  let endpoint: () => Promise<Endpoint>
  if (code.mode === 'tailscale') {
    hooks.stage('network')
    let authURL: string | undefined
    const tell = (s: { state?: string; authURL?: string }) => {
      if (s.authURL) authURL = s.authURL
      hooks.stage(tailnetStage(s.state, authURL), { authURL })
    }
    const sub = await FaroTailscale.addListener('status', tell).catch(() => undefined)
    try {
      let status: { state: string; authURL?: string }
      try {
        status = await FaroTailscale.start({ hostname: mobileNodeName() })
      } catch {
        throw new PairError('network')
      }
      const deadline = Date.now() + LOGIN_WAIT_MS
      while (status.state !== 'running') {
        if (hooks.cancelled()) throw new PairError('cancelled')
        if (Date.now() > deadline) throw new PairError('timeout')
        if (status.state === 'error') throw new PairError('network')
        tell(status)
        await sleep(1500)
        status = await FaroTailscale.status().catch(() => status)
      }
    } finally {
      void sub?.remove()
    }
    endpoint = () => tailnetEndpoint(code.host, code.port)
  } else {
    // Un código directo es el del simulador: apunta al 127.0.0.1 de la Mac, que en un iPhone de verdad es el propio
    // teléfono (cualquier app podría contestar ahí).
    const { simulator } = await FaroSecure.deviceName().catch(() => ({ simulator: false }))
    if (!simulator) throw new PairError('simulator')
    if (!(await hooks.confirmDirect(code.host))) throw new PairError('cancelled')
    endpoint = async () => ({ baseUrl: code.origin })
  }
  if (hooks.cancelled()) throw new PairError('cancelled')

  hooks.stage('key')
  // El token que este iPhone tenía (un enlace que se reemplaza): la Mac lo retira cuando el nuevo ya está en uso.
  const previous = await storedDeviceToken()
  const previousTokenHash = previous ? await tokenHash(previous) : undefined
  let key: { publicKey: string; secureEnclave: boolean }
  try {
    key = await FaroSecure.createKey({ pending: true })
  } catch {
    throw new PairError('key')
  }
  try {
    hooks.stage('mac')
    let res: Response
    try {
      res = await fetch(endpointUrl(await endpoint(), '/api/pair/complete'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pairRequest(code, { name: hooks.deviceName, platform: mobileOS(), publicKey: key.publicKey, secureEnclave: key.secureEnclave, previousTokenHash })),
      })
    } catch {
      throw new PairError('unreachable')
    }
    const body: { token?: unknown; error?: unknown; code?: unknown; calendarStoreId?: unknown } = await res.json().catch(() => ({}))
    const refusal = tailnetErrorKey(body.code)
    if (!res.ok || typeof body.token !== 'string') throw new PairError('refused', refusal ? t(refusal) : typeof body.error === 'string' ? body.error : undefined)
    try {
      await savePairing(pairingFor(code, { publicKey: key.publicKey, calendarStoreId: body.calendarStoreId }), body.token)
    } catch {
      throw new PairError('save')
    }
  } catch (e) {
    await FaroSecure.discardKey().catch(() => undefined)
    throw e
  }
  // Si esto falla, el siguiente arranque lo termina (resolveConnection: el enlace nombra su llave).
  await FaroSecure.commitKey({ publicKey: key.publicKey }).catch(() => undefined)
}
