import { readProtonKeyAnswer, readProtonKeyRequest, type ProtonKeyProblem, type ProtonKeyRequest } from '../../../../shared/proton-key.ts'

/*
 * The private form for the password Proton Mail Bridge shows, without its screen (ui/test/proton-key.test.ts): what
 * the form may send, which request of the server's it shows, and the sentence for how a save ended.
 *
 * The password passes through here only inside `keyFields`, on its way from the form's own field to the request
 * body; nothing in this file keeps one, and no sentence is ever built from what the server or Bridge answered.
 */

/** Only these two go to the private route. */
export function keyFields(values: Record<string, string | undefined>) {
  return { email: values.email?.trim() ?? '', password: values.password?.trim() ?? '' }
}

export function keyComplete(values: Record<string, string | undefined>): boolean {
  const f = keyFields(values)
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email) && f.password.length >= 8
}

/** Still hers to fill in: this conversation's, pending on the server and not past its time on this clock. */
export function keyPending(request: ProtonKeyRequest | undefined, conversationId: string, now = Date.now()): boolean {
  return !!request && request.conversationId === conversationId && request.status === 'pending' && Date.parse(request.expiresAt) > now
}

/**
 * The request the conversation shows after an answer or an event: another conversation's is not this one's, an older
 * word about the same form never undoes a newer one, and one that closed does not open again.
 */
export function mergeKeyRequest(current: ProtonKeyRequest | undefined, incoming: unknown, conversationId: string): ProtonKeyRequest | undefined {
  const next = readProtonKeyRequest(incoming)
  if (!next || next.conversationId !== conversationId) return current
  if (current && current.id === next.id && (Date.parse(current.updatedAt) > Date.parse(next.updatedAt) || (current.status !== 'pending' && next.status === 'pending'))) return current
  return next
}

export type KeyOutcome = 'saved' | ProtonKeyProblem | 'missing' | 'gone' | 'unproven'

/** How a save ended, as one fixed word: from the answer's own vocabulary or the request's status, never from its text. */
export function keyOutcome(answer: unknown, expected: ProtonKeyRequest): KeyOutcome {
  const read = readProtonKeyAnswer(answer, expected)
  return !read ? 'failed' : read.saved ? 'saved' : read.problem
}

/** The same, for a request that failed. From the iPhone a save carries her Face ID: cancelled, nothing was sent. */
export function keyFailure(status: number | undefined, errorName?: string): KeyOutcome {
  if (errorName === 'FaceIdError') return 'unproven'
  return status === 422 || status === 400 ? 'missing' : status === 409 || status === 404 || status === 403 ? 'gone' : 'failed'
}

export const KEY_SENTENCE = {
  closed: 'chat.protonClaveCerrado',
  wrong: 'chat.protonClaveNoVale',
  certificate: 'chat.protonClaveCertificado',
  failed: 'chat.protonClaveNoPude',
  missing: 'chat.protonClaveFalta',
  gone: 'chat.protonClaveYaNo',
  unproven: 'chat.cuentaSinFaceId',
} as const satisfies Record<Exclude<KeyOutcome, 'saved'>, string>
