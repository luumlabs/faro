import { num } from '../fmt.ts'
import { t } from '../i18n/index.ts'
import { dictationProgress } from './dictado.ts'

/*
 * «Buscar por significado en esta Mac» in Ajustes › Modelo de IA, before it is drawn: a free model she turns on so that
 * her memory is searched by what it means when none of her models can, with nothing leaving her Mac. Its switch is the
 * setting `localEmbeddings` (the agent changes the same one when she asks); turned on, the server downloads the model.
 * What there is to do at each moment (turn it on, watch it come down, try again, turn it off, remove it) and what it
 * says. No React and no DOM (ui/test/significado-local.test.ts).
 */

/** What the server says (GET /api/embeddings/local, and every `embeddings.local` event): services/local-embeddings.ts. */
export interface LocalMeaning {
  supported: boolean
  on: boolean
  installed: boolean
  state: 'unsupported' | 'off' | 'downloading' | 'checking' | 'ready' | 'failed'
  installing?: { received: number; total: number }
  error?: string
  bytes: number
  inUse: boolean
}

export type MeaningLine =
  /** Not known yet: the line keeps its place, with nothing to press. */
  | { state: 'reading' }
  /** This Mac cannot run it: said, with nothing to press. */
  | { state: 'unsupported' }
  /** Off: the switch; «Quitar» when the model is still on the Mac. */
  | { state: 'off'; installed: boolean }
  | { state: 'downloading'; progress: string }
  | { state: 'checking' }
  /** On and ready: the switch, and whether her search goes through it now. */
  | { state: 'ready'; inUse: boolean }
  /** On, and it could not be made ready: «Reintentar», the switch, and why (under the line). */
  | { state: 'failed' }

/** The line as it stands. `status`: undefined while it is being read, null when it could not be (an older server: nothing to show). */
export function meaningLine(status: LocalMeaning | null | undefined): MeaningLine | null {
  if (status === undefined) return { state: 'reading' }
  if (!status) return null
  switch (status.state) {
    case 'unsupported':
      return { state: 'unsupported' }
    case 'downloading':
      return { state: 'downloading', progress: dictationProgress(status.installing ?? { received: 0, total: status.bytes }) }
    case 'checking':
      return { state: 'checking' }
    case 'ready':
      return { state: 'ready', inUse: status.inUse }
    case 'failed':
      return { state: 'failed' }
    default:
      return { state: 'off', installed: status.installed }
  }
}

/** On the Mac it is «esta Mac»; on the iPhone or iPad, «tu Mac»: her memory is searched there either way. */
export const meaningLabel = (onMac: boolean) => t(onMac ? 'ajustes.significadoEnEstaMac' : 'ajustes.significadoEnTuMac')

/** What it is, what it takes and when it is used, under its line: the size is said before she turns it on. */
export const meaningAbout = (bytes: number) => t('ajustes.significadoQue', { size: `${num(Math.round(bytes / 1_000_000), 0)} MB` })

/** The switch, «Cancelar» and «Reintentar» save the setting: on (again) downloads, off stops a download. */
export const meaningPatch = (on: boolean) => ({ localEmbeddings: on })
