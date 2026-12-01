import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export function xdgDirectory(value: string | undefined, fallback: string): string {
  return value && isAbsolute(value) ? value : fallback
}

export function validUnixSocket(path: string, platform = process.platform): boolean {
  return isAbsolute(path) && !path.includes('\0') && Buffer.byteLength(path) <= (platform === 'darwin' ? 103 : 107)
}

/** Existing standalone installations keep their database when upgrading to XDG paths. */
export function defaultDataDir(platform = process.platform, env = process.env, home = homedir()): string {
  const legacy = join(home, 'Library', 'Application Support', 'Faro')
  if (platform !== 'linux') return legacy
  const target = join(xdgDirectory(env.XDG_DATA_HOME, join(home, '.local', 'share')), 'faro')
  if (!existsSync(join(target, 'faro.db')) && existsSync(join(legacy, 'faro.db'))) return legacy
  return target
}

// Resolve existing parents as well, since the final directory may be created on first start.
function canonicalLocation(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  return join(canonicalLocation(dirname(path)), basename(path))
}

/** A command-line Mac base owns a different identity and database from Faro.app. */
export function serverDataDir(platform = process.platform, env = process.env, home = homedir()): string {
  if (platform !== 'darwin') return resolve(env.FARO_DATA_DIR ?? defaultDataDir(platform, env, home))
  const data = resolve(env.FARO_DATA_DIR ?? join(home, 'Library', 'Application Support', 'Faro Server', 'data'))
  const desktop = defaultDataDir(platform, env, home)
  const withinDesktop = relative(canonicalLocation(desktop), canonicalLocation(data))
  if (withinDesktop !== '..' && !withinDesktop.startsWith('..' + sep) && !isAbsolute(withinDesktop)) {
    throw new Error('Use a separate FARO_DATA_DIR for Faro Server. This directory belongs to Faro.app.')
  }
  return data
}
