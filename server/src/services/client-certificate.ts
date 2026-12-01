import type { App } from '../app.ts'
import type { Action } from '../gate/policy.ts'
import { say } from '../i18n/index.ts'

/** The approval a site's request for a client certificate becomes (the card says «Permitir» / «Ahora no»). */
export const CERTIFICATE_TOOL = 'browser_client_certificate'

/** How long the card waits for her; the desktop holds the site's request meanwhile and sends no certificate after it. */
export const CERTIFICATE_WAIT_MS = 120_000

/**
 * A site in an agent's browser asks for a TLS client certificate (the desktop holds the request, desktop/src/client-certificate.ts).
 * The card names the site and the certificate and goes through the same approvals as any permission, in the
 * conversation the window belongs to. True only when she allowed it; no answer, no conversation or «Ahora no» is false.
 * What she allows is remembered by the desktop for that site, not here.
 */
export async function askClientCertificate(app: App, request: { sessionKey: string; host: string; name: string }): Promise<boolean> {
  const conversation = app.db.get<{ agent_id: string }>('SELECT agent_id FROM conversations WHERE id = ?', request.sessionKey)
  if (!conversation || !request.host) return false
  const action: Action = {
    tool: CERTIFICATE_TOOL,
    category: 'credentials',
    tier: 2,
    title: request.name ? say('browserTools.certificateTitle', { name: request.name, domain: request.host }) : say('browserTools.certificateTitleUnnamed', { domain: request.host }),
    details: { Sitio: request.host, ...(request.name ? { Certificado: request.name } : {}) },
    domain: request.host,
    askAlways: true,
  }
  // A page asked for it: the card says that this conversation includes text from outside.
  const approval = await app.approvals.request({ agentId: conversation.agent_id, conversationId: request.sessionKey, action, tainted: true, timeoutMs: CERTIFICATE_WAIT_MS })
  return approval.status === 'approved'
}
