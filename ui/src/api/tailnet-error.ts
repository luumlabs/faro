import type { Key } from '../i18n/index.ts'

/** Stable sidecar refusals are translated by the app, including before the first pairing. */
const words = {
  tailnet_other_user: 'platform.tailnetOtherUser',
  tailnet_tagged: 'platform.tailnetTagged',
  tailnet_not_connected: 'platform.tailnetNotConnected',
  tailnet_this_mac: 'platform.tailnetThisMac',
  tailnet_unknown_peer: 'platform.tailnetUnknownPeer',
  tailnet_unreachable: 'platform.tailnetUnreachable',
} as const satisfies Record<string, Key>

export function tailnetErrorKey(code: unknown): Key | undefined {
  return typeof code === 'string' && Object.hasOwn(words, code) ? words[code as keyof typeof words] : undefined
}
