/** A literal is data, not a missing space that can join two fragments into a new instruction. */
const LITERAL = '\uFFFC'
const word = (s: string | undefined) => !!s && /[\p{L}\p{N}]/u.test(s)

/** Preserve quotation boundaries across lines and distinguish apostrophes in words from quoted text. */
function instructionText(content: string): string {
  let text = '', quotedBlock = false
  for (const line of content.replace(/\r\n?/gu, '\n').split('\n')) {
    if (!line.trim()) quotedBlock = false
    if (/^\s*>/.test(line)) quotedBlock = true
    // Four columns of leading indentation are Markdown code, including a tab reaching that column.
    const indentedCode = /^(?: {4}| {0,3}\t)/u.test(line)
    text += (quotedBlock || indentedCode ? LITERAL : line) + '\n'
  }
  const quotes: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’', '«': '»' }
  let plain = ''
  for (let i = 0; i < text.length;) {
    const ch = text[i]!
    if (ch === '`' || (ch === '~' && text.slice(i, i + 3) === '~~~')) {
      let end = i + 1
      while (text[end] === ch) end++
      const delimiter = text.slice(i, end), close = text.indexOf(delimiter, end)
      plain += LITERAL
      i = close < 0 ? text.length : close + delimiter.length
      continue
    }
    const close = quotes[ch]
    if (close && !(ch === "'" && word(text[i - 1]) && word(text[i + 1]))) {
      let end = i + 1
      for (; end < text.length; end++) {
        if (text[end] === '\\') { end++; continue }
        if (text[end] !== close) continue
        if ((close === "'" || close === '’') && word(text[end - 1]) && word(text[end + 1])) continue
        break
      }
      plain += LITERAL
      i = Math.min(text.length, end + 1)
      continue
    }
    plain += ch
    i++
  }
  return plain.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’ʼ]/gu, "'").toLowerCase().trim()
}

// This is deliberately a closed grammar for a current takeover request, not a substring detector or an NLU
// authorization model. Every clause must be understood. Unknown context, conditions and later corrections
// do not authorize a handoff; the model's motivo/reason cannot turn an ambiguous message into permission.
const POLITE = /^(?:(?:por favor|porfa|oye|please)[,\s]+)+/u
const END = '(?:\\s+(?:ahora|now))?(?:,?\\s+(?:por favor|please|gracias|thanks))?'
const SCOPE = '(?:\\s+(?:del navegador|de la (?:mac|app|ventana)|de esta (?:pagina|app)|of the (?:browser|mac|app|window)))?'
const DIRECT = new RegExp('^(?:(?:yo\\s+)?(?:pasame|dame|quiero\\s+(?:tomar|tener)|tomo|dejame(?:\\s+tomar)?)\\s+(?:el\\s+)?(?:control|hacerlo|entrar)|lo\\s+hago\\s+yo|(?:let me(?: take)?|give me|i want to take|i\\x27ll take|i will take)\\s+(?:the\\s+)?(?:control|do it|sign in))' + SCOPE + END + '$', 'u')
const NAVIGATION = new RegExp('^(?:abre|muestra|inicia|open|show|launch)\\s+(.{1,240}?)\\s+(?:para\\s+que\\s+(?:yo\\s+)?(?:tome|pueda\\s+tomar)\\s+(?:el\\s+)?control|y\\s+(?:pasame|dame)\\s+(?:el\\s+)?control|so\\s+(?:that\\s+)?i\\s+can\\s+take\\s+(?:the\\s+)?control|and\\s+(?:let\\s+me\\s+take|give\\s+me)\\s+(?:the\\s+)?control)' + END + '$', 'u')
const STOP_AGENT = /^(?:no (?:sigas|continues)|detente|para|stop(?: working)?|(?:don't|do not) continue)$/u
const COURTESY = /^(?:por favor|porfa|please|gracias|thanks|thank you)$/u
const RESTRICTION = /^(?:no (?:abras|visites|uses|toques)|(?:do not|don't) (?:open|visit|use|touch))\s+(.+)$/u
const OBJECT_WORDS = new Set('otras otros otra otro ninguna ninguno ningunas ningunos mas las los mis paginas sitios webs cuentas apps ventanas pestanas personales privadas bancarias ajenas other any my more the personal private bank pages sites websites accounts windows tabs'.split(' '))
const OBJECT_NOUNS = new Set('paginas sitios webs cuentas apps ventanas pestanas pages sites websites accounts windows tabs'.split(' '))

function unrelatedRestriction(clause: string): boolean {
  const match = RESTRICTION.exec(clause)
  if (!match) return false
  const tokens = match[1]!.split(/\s+/u)
  return tokens.every(token => OBJECT_WORDS.has(token)) && tokens.some(token => OBJECT_NOUNS.has(token))
}

/** A target is a URI/name or a quoted literal, with an optional browser selector; not arbitrary prose. */
function navigationTarget(target: string): boolean {
  const object = target.replace(/\s+(?:en (?:tu|el|mi) navegador(?: interno| de faro)?|in (?:your|the|my) (?:internal )?browser)$/u, '')
  if (object === LITERAL || /^[\p{L}\p{N}_.-]+$/u.test(object)) return true
  if (/^(?:esta|esa|la|mi|tu) (?:pagina|web|app|ventana|pestana)$|^(?:this|that|the|my|your) (?:page|site|app|window|tab)$/u.test(object)) return true
  if (!/^https?:\/\/\S+$/u.test(object)) return false
  try { return !!new URL(object).hostname } catch { return false }
}

/** Only current, unquoted, unconditional instructions. Authentication and conversation freshness are separate. */
export function humanRequestsControl(content: string): boolean {
  if (content.length > 8000) return false
  const text = instructionText(content).replace(/^(?:faro[:,]|(?:auditoria|prueba|test):)\s*/u, '')
  // URL dots stay inside a clause; a semicolon separates instructions even without a following space.
  const clauses = text.split(/;\s*|(?<=[.!?])\s+|\n+/u).map(part => part.trim().replace(/^[¿¡]|[.!?]+$/gu, '').replace(POLITE, '').trim()).filter(Boolean)
  let requested = false
  for (const clause of clauses) {
    if (DIRECT.test(clause)) { requested = true; continue }
    const navigation = NAVIGATION.exec(clause)
    if (navigation) {
      // A navigation target is an object, never a hidden conditional or another instruction. URLs and
      // quoted app/site names may be objects; quoted control requests never become directive tokens.
      if (!navigationTarget(navigation[1]!)) return false
      requested = true
      continue
    }
    if (STOP_AGENT.test(clause) || COURTESY.test(clause) || unrelatedRestriction(clause)) continue
    return false
  }
  return requested
}
