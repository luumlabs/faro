import { execFileSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, resolve } from 'node:path'
import { serverDataDir } from '../host-paths.ts'

/** The same command runs in a login session or under a dedicated account at boot. */
export function launchdPlist(system: boolean): string {
  if (process.platform !== 'darwin' || process.getuid?.() === 0) {
    throw new Error('Generate this plist on macOS as the non-root account that will own the base.')
  }
  const cli = resolve(dirname(process.argv[1]!), '../../bin/faro-server')
  accessSync(cli, constants.X_OK)
  const environment: Record<string, string> = { HOME: homedir(), FARO_DATA_DIR: serverDataDir() }
  for (const key of ['FARO_WORK_DIR', 'FARO_SERVER_SOCKET', 'FARO_SERVER_KEY_FILE', 'FARO_DESKTOP_SOCKET', 'FARO_TAILNET_HOSTNAME', 'FARO_PORT', 'XDG_CONFIG_HOME']) {
    const value = process.env[key]
    if (value) environment[key] = value
  }
  const job = {
    Label: 'com.luumlabs.faro.server', ProgramArguments: [cli, 'serve'], EnvironmentVariables: environment,
    RunAtLoad: true, KeepAlive: { SuccessfulExit: false }, ThrottleInterval: 5, ExitTimeOut: 30, Umask: 0o077,
    ...(system ? { UserName: userInfo().username } : {}),
  }
  return execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], { input: JSON.stringify(job), encoding: 'utf8' })
}
