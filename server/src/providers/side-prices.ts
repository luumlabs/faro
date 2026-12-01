/*
 * What the paid calls that do not go through a model adapter cost, in US$: images, voice, web search and embeddings
 * (services/budget.ts record). They are the providers' published prices, rounded up where a price depends on what the
 * call does not report; they count against her caps and show in «Uso», and never stop a call.
 */

/** An image. gpt-image-1 reports its tokens (text in $5/M, image in $10/M, image out $40/M); without them, the high-quality price. */
export function imageCostUsd(engine: string, width: number, height: number, usage?: { input_tokens_details?: { text_tokens?: number; image_tokens?: number }; input_tokens?: number; output_tokens?: number }): number {
  if (engine === 'local') return 0
  if (engine === 'openai') {
    const out = Number(usage?.output_tokens)
    if (Number.isFinite(out) && out > 0) {
      const text = Number(usage?.input_tokens_details?.text_tokens ?? usage?.input_tokens ?? 0)
      const image = Number(usage?.input_tokens_details?.image_tokens ?? 0)
      return (text * 5 + image * 10 + out * 40) / 1_000_000
    }
    return width * height <= 1024 * 1024 ? 0.167 : 0.25
  }
  return 0.01
}

/** A spoken text, by its characters. */
export function speechCostUsd(engine: string, model: string, chars: number): number {
  const perMillion = engine === 'groq' ? 50 : engine === 'venice' ? 3.5 : engine === 'openai' ? (/hd/i.test(model) ? 30 : 15) : 0
  return (chars * perMillion) / 1_000_000
}

/** A dictated recording. Its length is not reported: the bytes say it, at about 16 kB a second (32 kB for WAV). */
export function transcribeCostUsd(engine: string, model: string, bytes: number, wav: boolean): number {
  const perMinute = engine === 'groq' ? 0.04 / 60 : engine === 'openai' ? (/mini/i.test(model) ? 0.003 : 0.006) : engine === 'venice' ? 0.006 : 0
  return (bytes / (wav ? 32_000 : 16_000) / 60) * perMinute
}

/** Venice's fee for a web search, on top of the tokens the answer used. */
export const VENICE_SEARCH_FEE_USD = 0.01

/** Embeddings, by tokens (US$ per million); a model server on her Mac costs nothing. */
export function embeddingCostUsd(provider: string, tokens: number): number {
  return (tokens * (provider === 'venice' ? 0.15 : provider === 'local' ? 0 : 0.02)) / 1_000_000
}
