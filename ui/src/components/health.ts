/*
 * What the Bitácora can do about a thing that does not work, decided from the part's id (server/src/services/
 * health.ts names them) and where this app runs. Pure, proved in ui/test/health.test.ts.
 *
 *  - `mac`: on the Mac, the guide that opens each permission list at its place.
 *  - `tailnet`: on the Mac, signing in to the private network.
 *  - a model provider (search by meaning paused for lack of credit included, or none of her models able to search by
 *    meaning, which the Mac's own model can do), a connection, the bank, the notices: the place in Ajustes where it is fixed.
 * On the iPhone what is done at the Mac has no button: the server's sentence says where.
 */
export type HealthAct = { kind: 'mac' } | { kind: 'tailnet' } | { kind: 'settings'; level: 'root' | 'modelo' | 'conexiones' | 'iphone' }

export function healthAct(id: string, onMac: boolean, canSignIn: boolean): HealthAct | null {
  if (id === 'mac') return onMac ? { kind: 'mac' } : null
  if (id === 'tailnet') return onMac ? (canSignIn ? { kind: 'tailnet' } : { kind: 'settings', level: 'root' }) : null
  // Search by meaning: paused for lack of credit or a refused key, or none of her models can and the Mac could
  // (server/src/providers/embed-pause.ts): where it is fixed, or turned on.
  if (id.startsWith('provider:') || id.startsWith('provider-setup:') || id === 'embeddings') return { kind: 'settings', level: 'modelo' }
  if (id.startsWith('connector:')) return { kind: 'settings', level: 'conexiones' }
  if (id === 'push') return onMac ? { kind: 'settings', level: 'root' } : null
  return null
}
