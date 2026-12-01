import { accessKeyShapeIn, accessTokenIn, providerKeyIn } from './provider-key.ts'
import { isOneTimeCodeText } from './vault-chat.ts'

/*
 * «Enviar tal cual»: her words read as a password, so they went to a private form in the thread instead of the
 * conversation, and she chose to send them as she wrote them. Her choice lifts the reading of her words, and only that.
 * What is private by its shape alone stays out of the conversation whatever her words around it say: the access key's
 * tokens the chat always holds, an access key of an exact shape, a model provider's key (which has its own form), and a
 * one-time code (which has its own way, to the page that asked for it).
 *
 * Shared by the server (her message's route and her answer to a question) and the apps, which offer the choice only
 * where it can be taken, so the two cannot drift. Each check is linear in the text.
 */

/**
 * What keeps her message private even sent as she wrote it: a one-time code, a provider's key, an access key's token
 * standing as a word of its own («ghp_…», «sk-…», never the «sk-» of «risk-assessment»), or an access key whose shape is
 * exact («glpat-…», «sk_live_…», «github_pat_…», «hf_…», a JWT, a PEM key). Such a key pasted alone still reaches the
 * conversation (vault-chat.ts); once her words held it as a value, sending them as written would only put it there.
 */
export function privateAsWritten(text: string): boolean {
  const s = String(text ?? '')
  return isOneTimeCodeText(s) || accessTokenIn(s) || !!providerKeyIn(s) || accessKeyShapeIn(s)
}
