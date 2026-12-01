import { isUpdateError, type UpdateErrorCode } from './update-core.ts'
import { t, type Key } from './i18n/index.ts'

// Update-core diagnostics stay in the local log. Every public error code has words in both app languages.
const words = {
  private: 'updater.errorPrivate', offline: 'updater.errorOffline', rateLimited: 'updater.errorRateLimited',
  http: 'updater.errorHttp', noKey: 'updater.errorNoKey', signature: 'updater.errorSignature',
  manifest: 'updater.errorManifest', downgrade: 'updater.errorDowngrade', system: 'updater.errorSystem',
  corrupt: 'updater.errorCorrupt', verify: 'updater.errorVerify', signer: 'updater.errorSigner',
  unsigned: 'updater.errorUnsigned', disk: 'updater.errorDisk', readOnly: 'updater.errorReadOnly',
  translocated: 'updater.errorTranslocated', install: 'updater.errorInstall', start: 'updater.errorStart',
  dev: 'updater.errorDev', unknown: 'updater.errorUnknown',
} satisfies Record<UpdateErrorCode, Key>

export function updateFailure(error: unknown, version?: string): { code: UpdateErrorCode; message: string; version?: string } {
  const code = isUpdateError(error) && Object.hasOwn(words, error.code) ? error.code : 'unknown'
  return { code, message: t(words[code]), ...(version ? { version } : {}) }
}
