import { readProviderKeyAnswer, readProviderKeyRequest, type ProviderKeyProblem, type ProviderKeyRequest } from '../../../../shared/provider-key.ts'

/*
 * The private form for a model provider's key, without its screen (ui/test/provider-key.test.ts): what the form may
 * send, which request of the server's it shows, and the sentence for how a save ended. And the card of a key Faro
 * fetched itself (`request.offer`): no field, only her button, which sends the request's token and nothing else.
 *
 * The key passes through here only inside `providerKeyField`, on its way from the form's own field to the request
 * body; nothing in this file keeps one, and no sentence is ever built from what the server or the provider answered.
 */

/** Only this goes to the private route. */
export function providerKeyField(values: Record<string, string | undefined>) {
  return { apiKey: values.apiKey?.trim() ?? '' }
}

/** One run of visible characters, long enough to be a key (the server asks the same before trying it). */
export function providerKeyComplete(values: Record<string, string | undefined>): boolean {
  return /^[\x21-\x7e]{20,400}$/.test(providerKeyField(values).apiKey)
}

/** Still hers to fill in: this conversation's, pending on the server and not past its time on this clock. */
export function providerKeyPending(request: ProviderKeyRequest | undefined, conversationId: string, now = Date.now()): boolean {
  return !!request && request.conversationId === conversationId && request.status === 'pending' && Date.parse(request.expiresAt) > now
}

/**
 * The request the conversation shows after an answer or an event: another conversation's is not this one's, an older
 * word about the same form never undoes a newer one, and one that closed does not open again.
 */
export function mergeProviderKeyRequest(current: ProviderKeyRequest | undefined, incoming: unknown, conversationId: string): ProviderKeyRequest | undefined {
  const next = readProviderKeyRequest(incoming)
  if (!next || next.conversationId !== conversationId) return current
  if (current && current.id === next.id && (Date.parse(current.updatedAt) > Date.parse(next.updatedAt) || (current.status !== 'pending' && next.status === 'pending'))) return current
  return next
}

export type ProviderKeyOutcome = 'saved' | ProviderKeyProblem | 'missing' | 'gone' | 'unproven'

/** How a save ended, as one fixed word: from the answer's own vocabulary, never from its text. */
export function providerKeyOutcome(answer: unknown, expected: ProviderKeyRequest): ProviderKeyOutcome {
  const read = readProviderKeyAnswer(answer, expected)
  return !read ? 'failed' : read.saved ? 'saved' : read.problem
}

/** The same, for a request that failed. From the iPhone or the iPad a save carries her Face ID: cancelled, nothing was sent. */
export function providerKeyFailure(status: number | undefined, errorName?: string): ProviderKeyOutcome {
  if (errorName === 'FaceIdError') return 'unproven'
  return status === 422 || status === 400 ? 'missing' : status === 409 || status === 404 || status === 403 ? 'gone' : 'failed'
}

export const PROVIDER_KEY_SENTENCE = {
  rejected: 'chat.llaveNoVale',
  failed: 'chat.llaveNoPude',
  missing: 'chat.llaveFalta',
  gone: 'chat.protonClaveYaNo',
  unproven: 'chat.llaveSinFaceId',
} as const satisfies Record<Exclude<ProviderKeyOutcome, 'saved'>, string>

/** The same for her button on a key Faro fetched: there is nothing for her to paste again. */
export const PROVIDER_OFFER_SENTENCE = {
  ...PROVIDER_KEY_SENTENCE,
  rejected: 'chat.llaveOfertaNoVale',
  missing: 'chat.protonClaveYaNo',
  unproven: 'chat.llaveOfertaSinFaceId',
} as const satisfies Record<Exclude<ProviderKeyOutcome, 'saved'>, string>

/**
 * What the card of a key Faro fetched says under its question, as sentences of fixed words: where Faro's browser read
 * it (the server's word for the site, or that it could not tell), and what her yes changes.
 */
export function providerOfferLines(offer: NonNullable<ProviderKeyRequest['offer']>): { key: 'chat.llaveOfertaDe' | 'chat.llaveOfertaSinOrigen' | 'chat.llaveOfertaSustituye' | 'chat.llaveOfertaNueva'; site?: string }[] {
  return [offer.from ? { key: 'chat.llaveOfertaDe', site: offer.from } : { key: 'chat.llaveOfertaSinOrigen' }, { key: offer.replaces ? 'chat.llaveOfertaSustituye' : 'chat.llaveOfertaNueva' }]
}
