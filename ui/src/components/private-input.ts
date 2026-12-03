import { isOneTimeCodeText, isVaultSecretText } from '../../../shared/vault-chat.ts'

export type Guard = 'code' | 'secret'

/** Thirteen to nineteen digits, in groups or not, that add up as a card number does (Luhn). */
export function looksLikeCard(text: string): boolean {
  for (const m of text.matchAll(/(?<!\d[ -]?)\d(?:[ -]?\d){12,18}(?![ -]?\d)/g)) {
    const digits = m[0].replace(/\D/g, '')
    if (/^(\d)\1+$/.test(digits)) continue
    let sum = 0
    for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
      const d = digits.charCodeAt(i) - 48
      sum += double ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d
    }
    if (sum % 10 === 0) return true
  }
  return false
}

/** Sensitive input that the quick panel and dictated drafts keep out of regular conversation storage. */
export function guardOf(text: string): Guard | null {
  if (isOneTimeCodeText(text)) return 'code'
  if (isVaultSecretText(text) || looksLikeCard(text)) return 'secret'
  return null
}
