import { t } from './i18n/index.ts'
/*
 * «Dar acceso a tu Mac», the parts without Electron (tested in test/mac-access.test.ts).
 *
 * Whose permission it is. macOS does not grant Accessibility or Screen Recording to the process that asks but to its
 * "responsible" process: the app the person opened, which every program it starts inherits. Faro.app starts the
 * server (Node), which starts macctl: all three are Faro for macOS, so the row that decides is Faro's
 * (com.faro.desktop), checked against Faro's code requirement. macctl reports that app (`macctl permissions` →
 * `responsible`); started from this process, it must be this very process.
 *
 * On but stale. The row remembers the code requirement of the build it was added for. A build signed ad hoc is
 * remembered by its hash, so after a rebuild the switch still looks on while macOS no longer matches it to Faro:
 * every check says no. Nothing outside System Settings can read that row (the privacy database needs Full Disk
 * Access), so the sign is indirect: the person already opened the pane, and the answer is still no. The cure is
 * the same either way: take the old row out (−) and let Faro add itself again, which «Reparar» does for her.
 */

export type Pane = 'accessibility' | 'screen'

export interface MacApp {
  name: string
  bundleId: string | null
  path: string
  /** Signed ad hoc: macOS forgets its permissions at every rebuild. */
  adhoc: boolean
}

export interface MacAccess {
  accessibility: boolean
  screenRecording: boolean
  /** The app whose row in System Settings decides (Faro; Electron in development). */
  app?: MacApp
  /** The helper answers for an app that is not this one: that is the row to switch on. */
  mismatch?: boolean
  /** «Reparar» can take the old row out and add Faro again (the packaged app, with a bundle id). */
  canRepair?: boolean
}

/** `macctl permissions` as printed, checked against the process that started it. */
export function parsePermissions(stdout: string, selfPid: number): MacAccess | undefined {
  let j: any
  try {
    j = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!j || typeof j !== 'object') return undefined
  const out: MacAccess = { accessibility: j.accessibility === true, screenRecording: j.screenRecording === true }
  const r = j.responsible
  if (r && typeof r === 'object' && typeof r.path === 'string') {
    out.app = { name: String(r.name || 'Faro'), bundleId: typeof r.bundleId === 'string' ? r.bundleId : null, path: r.path, adhoc: r.adhoc === true }
    if (Number.isInteger(r.pid)) out.mismatch = r.pid !== selfPid
  }
  return out
}

/** The privacy service names `tccutil` takes. */
export const TCC_SERVICE: Record<Pane, string> = { accessibility: 'Accessibility', screen: 'ScreenCapture' }

/**
 * Arguments to take only this app's row out of one list (`tccutil reset <service> <bundle id>`): never another
 * app's, never every app's (no bundle id means no reset at all).
 */
export function resetArgs(pane: unknown, bundleId: unknown): string[] | undefined {
  if (pane !== 'accessibility' && pane !== 'screen') return undefined
  if (typeof bundleId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.-]{2,200}$/.test(bundleId) || !bundleId.includes('.')) return undefined
  return ['reset', TCC_SERVICE[pane], bundleId]
}

/** What to do by hand when «Reparar» cannot (development, or tccutil refused), in the person's words. */
export function manualFix(pane: Pane, name = 'Faro'): string {
  const list = pane === 'accessibility' ? t('macAccessCore.accesibilidad') : t('macAccessCore.grabacionDePantallaYAudioDel')
  return t('macAccessCore.enAjustesDelSistema', { list, name, name2: name })
}
