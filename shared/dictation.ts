/** Some transcribers punctuate a breath or silence. Only words or numbers belong in a dictated draft. */
export function spoken(text: string): string {
  const said = text.trim()
  return /[\p{L}\p{N}]/u.test(said) ? said : ''
}
