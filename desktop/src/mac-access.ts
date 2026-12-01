import { app, desktopCapturer, shell, systemPreferences } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { paths } from './paths'
import { manualFix, parsePermissions, resetArgs, type MacAccess, type Pane } from './mac-access-core'
import { t } from './i18n/index.ts'
import { placeIntact } from './place-guard'

/*
 * «Dar acceso a tu Mac» (docs/jueces/17 §4): the one-time step that lets agents use the person's apps.
 *
 * macOS keeps both permissions per app, and for macctl that app is Faro: macctl runs under the server, which runs
 * under Faro, and macOS checks the app the person opened, which every program it starts inherits (the "responsible"
 * process; mac-access-core.ts). So they are asked for and granted to Faro's own row in System Settings. The status
 * is read with a fresh `macctl permissions` started from here (a new process gets macOS's current answer; a
 * long-lived one may keep a stale one), which also says whose row it is; it falls back to Electron's own reading.
 * Nothing here prompts, except `openPane` and `repairPane`, which run only when the person presses «Dar acceso»
 * or «Reparar» in Faro.
 */

export type { MacAccess } from './mac-access-core'

const PANES = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
} as const

function fromElectron(): MacAccess {
  return { accessibility: systemPreferences.isTrustedAccessibilityClient(false), screenRecording: systemPreferences.getMediaAccessStatus('screen') === 'granted' }
}

/** Live status of Accessibility and Screen Recording for Faro, and whose row decides. Never shows a system prompt. */
export function macAccess(): Promise<MacAccess> {
  if (process.platform !== 'darwin') return Promise.resolve({ accessibility: false, screenRecording: false })
  const bin = paths.macctl()
  // A bundle swapped under Faro launches nothing: Electron's own reading answers (place-guard.ts).
  if (!existsSync(bin) || !placeIntact()) return Promise.resolve(fromElectron())
  return new Promise((resolve) => {
    execFile(bin, ['permissions'], { timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
      const parsed = err ? undefined : parsePermissions(stdout, process.pid)
      if (!parsed) return resolve(fromElectron())
      parsed.canRepair = app.isPackaged && !parsed.mismatch && !!resetArgs('accessibility', parsed.app?.bundleId)
      resolve(parsed)
    })
  })
}

/** Has macOS list Faro under Screen Recording (switched off, for her to switch on). Never throws. */
function askForScreen(): Promise<void> {
  const bin = paths.macctl()
  if (!existsSync(bin) || !placeIntact()) return Promise.resolve()
  return new Promise((done) => execFile(bin, ['permissions', '--prompt', '--screen'], { timeout: 5000 }, () => done()))
}

function check(which: unknown): asserts which is Pane {
  if (which !== 'accessibility' && which !== 'screen') throw new Error(t('macAccess.panelDesconocido'))
}

/**
 * Opens the System Settings pane for one permission. Only at this moment, with the person in front, macOS is
 * asked to put Faro on that list (so she only has to switch it on); once granted it is never asked again.
 */
export async function openPane(which: unknown): Promise<void> {
  if (process.platform !== 'darwin') return
  check(which)
  const now = await macAccess()
  try {
    if (which === 'accessibility' && !now.accessibility) systemPreferences.isTrustedAccessibilityClient(true)
    // What puts Faro on the Screen Recording list is the request itself. Electron has no CGRequestScreenCaptureAccess,
    // so macctl makes it (it runs under Faro, and macOS counts it as Faro); asking for the screens' list as well covers
    // a macctl that is missing. Without the request the list opens and Faro is simply not on it.
    if (which === 'screen' && !now.screenRecording) {
      await askForScreen()
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => undefined)
    }
  } catch {
    // The pane opens anyway; Faro can also be added there with «+».
  }
  await shell.openExternal(PANES[which])
}

/**
 * «Reparar»: the switch is on in System Settings but macOS still says no, because that row belongs to an older
 * build of Faro. Takes only Faro's own row out of that one list (`tccutil reset <list> com.faro.desktop`, the «−»
 * she would press), then asks macOS to add Faro again and opens the list: she switches it on, once. Only the packaged
 * app, only its own bundle id; otherwise, or if macOS refuses, she gets the steps to do by hand.
 */
export async function repairPane(which: unknown): Promise<{ reset: boolean; fix?: string }> {
  if (process.platform !== 'darwin') return { reset: false }
  check(which)
  const now = await macAccess()
  const args = now.canRepair ? resetArgs(which, now.app?.bundleId) : undefined
  const reset = args ? await new Promise<boolean>((done) => execFile('/usr/bin/tccutil', args, { timeout: 5000 }, (err) => done(!err))) : false
  await openPane(which)
  return reset ? { reset } : { reset, fix: manualFix(which, now.app?.name) }
}
