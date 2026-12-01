/** Short, server-issued browser lease. Exact origins: no suffix/subdomain matching. */
export interface CollaborationBrowserLease { requestId: string; origin: string; expiresAt: number }
export function collaborationBrowserLease(value: unknown): CollaborationBrowserLease | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  try {
    const u = new URL(String(v.origin))
    if (typeof v.requestId !== 'string' || !/^col_[a-z0-9]+$/.test(v.requestId) || u.protocol !== 'https:' || u.origin !== v.origin || u.username || u.password || u.port || typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt)) return null
    return { requestId: v.requestId, origin: u.origin, expiresAt: v.expiresAt }
  } catch { return null }
}
export function collaborationOriginAllowed(lease: CollaborationBrowserLease, url: string, time = Date.now()): boolean {
  try { const u = new URL(url); return lease.expiresAt > time && u.origin === lease.origin && !u.username && !u.password }
  catch { return false }
}

/** Positive connection controls, checked from a fresh DOM observation, never from the model's effect label.
 * Unknown mutating controls do not inherit a sign-in grant. */
export function collaborationConnectionControl(element: { label?: unknown; tag?: unknown; role?: unknown; type?: unknown; formLogin?: unknown; submitLabel?: unknown }): boolean {
  const label = `${typeof element.label === 'string' ? element.label : ''} ${typeof element.submitLabel === 'string' ? element.submitLabel : ''}`.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  if (/\b(send|publish|post|delete|remove|purchase|buy|pay|order|transfer|unsubscribe|enviar|publicar|borrar|eliminar|comprar|pagar|pedido|transferir)\b|change password|cambiar (?:la )?contrasena|cerrar (?:la )?cuenta/u.test(label)) return false
  if (/\b(sign\s*in|log\s*in|login|iniciar sesion|inicia sesion|acceder|identificarse|entrar|continue|continuar|siguiente|next|verify|verificar|remember me|recordarme|captcha|robot|humano|human)\b/u.test(label)) return true
  if (/^(?:reject(?: all)?|rechazar(?: todas?)?|solo necesarias|only necessary)\s*$/u.test(label.trim())) return true
  const field = String(element.type ?? '').toLowerCase()
  return element.formLogin === true && ['password', 'email', 'text', 'submit'].includes(field)
}
