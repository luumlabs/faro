import { t } from './i18n/index.ts'
import { createRequire } from 'node:module'
import { join } from 'node:path'

let cachedVariant: string | undefined

/** Optional side-by-side preview variant embedded in `package.json` (`faro.variant`, e.g. `"v2"`). Empty in production. */
export function appVariant(appPath?: string): string {
  if (cachedVariant !== undefined && !appPath) return cachedVariant
  try {
    const dir = appPath ?? join(__dirname, '..')
    const pkgPath = join(dir, 'package.json')
    const req = typeof require === 'function' ? require : createRequire(pkgPath)
    const raw = req(pkgPath)
    const v = typeof raw?.faro?.variant === 'string' ? raw.faro.variant.trim() : ''
    if (!appPath) cachedVariant = v
    return v
  } catch {
    if (!appPath) cachedVariant = ''
    return ''
  }
}

/** Set before the single-instance lock or any data lookup. Development and side-by-side variants never share the installed profile. */
export function configureAppProfile(app: { isPackaged: boolean; setName(name: string): void; getPath(name: 'appData'): string; setPath(name: 'userData', path: string): void; getAppPath?: () => string }) {
  const variant = app.isPackaged ? appVariant(app.getAppPath?.()) : ''
  const devName = t('main.nombreDesarrollo')
  const name = app.isPackaged ? (variant ? `Faro ${variant}` : 'Faro') : devName
  app.setName(name)
  if (!app.isPackaged || variant) app.setPath('userData', join(app.getPath('appData'), name))
}

export const serverPort = (packaged: boolean, devPort?: string, variant = packaged ? appVariant() : '') =>
  packaged ? (variant ? 47822 : 47820) : Number(devPort ?? 47822)

export const tailnetHostname = (variant = appVariant()) => (variant ? `faro-mac-${variant.toLowerCase().replace(/[^a-z0-9-]/g, '')}` : 'faro-mac')

/**
 * How the Mac's «24-hour time» switch asks for the hour, as a locale extension ('' when it is left to the region).
 * macOS keeps that switch apart from the region (a Mac in «en-US» may write 20:41), and neither Chromium's nor
 * Node's Intl sees it: without this, Faro wrote «8:41 p. m.» on a Mac set to 24 hours.
 */
export const hourCycleTag = (force24: unknown, force12: unknown): string => (force24 === true ? '-u-hc-h23' : force12 === true ? '-u-hc-h12' : '')
