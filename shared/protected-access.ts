/** Values minted by macctl and Faro's runtime. Never take these from tool arguments. */
export interface ProtectedEndpoint { path: string; challenge: string; pid: number }
export interface ProtectedScope { endpoint: ProtectedEndpoint; runId: string; conversationId: string }
export type ProtectedSetupAction = 'status' | 'install' | 'permissions' | 'test' | 'finish' | 'cancel' | 'remove'
export interface ProtectedSetupState {
  supported: boolean
  installed: boolean
  test: 'idle' | 'awaitingUnlock' | 'verified'
}
export function protectedId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)
}
export function protectedEndpoint(value: unknown, uid: number): value is ProtectedEndpoint {
  if (!value || typeof value !== 'object') return false
  const e = value as Partial<ProtectedEndpoint>
  return typeof e.path === 'string' && new RegExp(`^/tmp/faro-pa-${uid}-[A-Za-z0-9]{6}/socket$`).test(e.path)
    && typeof e.challenge === 'string' && /^[0-9A-Fa-f-]{36}$/.test(e.challenge)
    && Number.isSafeInteger(e.pid) && e.pid! > 1
}
