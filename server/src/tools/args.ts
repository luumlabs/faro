/*
 * A tool call's arguments as the model wrote them (docs/profundidad/05 · V8).
 *
 * Models slip in long JSON: a trailing comma before «}» or «]» (seen twice in a row on a 5-slide deck), or an
 * operation where a number goes («"value": 470 - 180»). A trailing comma changes nothing of what was meant, so it
 * is dropped and the call goes on. Anything else is refused with where and why, so the model fixes that spot
 * instead of guessing (and does not resend 4 000 tokens to make the same slip).
 */

/** Drops commas right before a closing bracket, outside strings. */
function dropTrailingCommas(s: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += s[i + 1] ?? ''
        i++
      } else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    if (ch === ',') {
      let j = i + 1
      while (j < s.length && /\s/.test(s[j]!)) j++
      if (s[j] === '}' || s[j] === ']') continue
    }
    out += ch
  }
  return out
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function parseToolArgs(raw: string | undefined): { args: Record<string, unknown> } | { error: string } {
  const text = raw?.trim() ?? ''
  if (!text) return { args: {} }
  let first: Error | undefined
  try {
    const v = JSON.parse(text)
    if (isObject(v)) return { args: v }
    return { error: 'Los argumentos tienen que ser un objeto JSON ({ ... }). Vuelve a intentarlo.' }
  } catch (e) {
    first = e as Error
  }
  try {
    const v = JSON.parse(dropTrailingCommas(text))
    if (isObject(v)) return { args: v }
  } catch {}
  const at = Number(/position (\d+)/.exec(first?.message ?? '')?.[1])
  if (!Number.isFinite(at)) return { error: 'Los argumentos no son un objeto JSON válido. Vuelve a intentarlo.' }
  const near = text.slice(Math.max(0, at - 30), at + 20).replace(/\s+/g, ' ')
  const arithmetic = /\d\s*[-+*/×]\s*\d/.test(text.slice(Math.max(0, at - 12), at + 12))
  const why = arithmetic ? 'hay una operación donde va un número: escribe el resultado (290, no 470 - 180)' : /Unterminated string|Bad control character/i.test(first?.message ?? '') ? 'una cadena sin cerrar o con un salto de línea dentro: escapa las comillas (\\") y los saltos (\\n)' : 'revisa comas, comillas y llaves en ese punto'
  return { error: `Los argumentos no son un JSON válido cerca del carácter ${at} («…${near}…»): ${why}. Corrige solo eso y vuelve a llamarla.` }
}
