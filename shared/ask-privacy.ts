import { replyGivesValue } from './vault-chat.ts'
import { actsOn } from './credential-words.ts'

/** Questions are decisions, never a credential intake. Shared with clients that may still hold an old card. */
export interface AskPrivacyContext {
  question?: unknown
  why?: unknown
  options?: unknown
}

const plain = (v: unknown) => typeof v === 'string' ? v.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase() : ''

export function askContextParts(input: AskPrivacyContext): string[] {
  return [plain(input.question), plain(input.why), ...(Array.isArray(input.options) ? input.options.flatMap((o) => [plain(o?.label), plain(o?.etiqueta), plain(o?.then), plain(o?.entonces)]) : [])]
}

/** Public identifiers do not become secrets just because they are called codes or keys. */
export function hasCredentialSubject(input: AskPrivacyContext): boolean {
  const text = askContextParts(input).join('\n')
    .replace(/\b(?:codigo|code|clave|key)\s+(?:postal|de producto|producto|fuente|publica|publico|primaria|for the product)\b/g, '')
    .replace(/\b(?:zip|postal|product|source|public|primary|coupon|discount|tracking)\s+(?:code|key)\b/g, '')
  return /\b(?:contrasenas?|passwords?|passphrases?|passcodes?|claves?|otp|pin|pins|pines|2fa|cvv|cvc|api[ _-]?keys?|secret keys?|recovery phrases?)\b/.test(text) ||
    (/\b(?:codigos?|codes?)\b/.test(text) && /\b(?:sms|verificacion|verification|seguridad|security|acceso|access|login|autenticacion|authentication|one[ -]time|puerta|portal|garaje|alarma|candado|door|gate|garage|alarm|lock|safe|locker|keypad)\b/.test(text))
}

/** Look across question, explanation and every option (including its hidden continuation). */
export function credentialSolicitation(input: AskPrivacyContext): 'manual_unlock' | 'private_entry' | null {
  if (!hasCredentialSubject(input)) return null
  const parts = askContextParts(input)
  const asksForValue = parts.some((part) => part
    // Typing an observed address is navigation, not typing the password mentioned elsewhere in an alert.
    .replace(/\b(?:escrib\w*|type|enter|write)\s+(?:la direccion(?: oficial(?: del servicio)?)?|(?:the )?(?:official )?(?:url|address)|(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,63})\b/g, '')
    .split(/[.;!?\n]+|\b(?:pero|but|however|sin embargo)\b/).some((raw) => {
    // A prohibition is not a request. Keep each clause separate so a safe clause cannot exempt another option.
    const s = raw.replace(/\b(?:no|nunca|jamas|never|do not|don't)\s+(?:me\s+|la\s+|lo\s+|te\s+)?(?:escrib\w*|pid\w*|compart\w*|env\w*|mand\w*|peg\w*|pas\w*|introdu\w*|send|share|type|write|ask|provide)\b[^,]*/g, '')
      .replace(/\b(?:no|nunca|never|not)\s+(?:aqui|here|en (?:este|el) chat|in (?:this|the) chat)\b/g, '')
      .replace(/\b(?:pasa\w*|paso|share|send)\s+(?:(?:el|tu|the)\s+)?control\b/g, '')
      .replace(/\b(?:dime|avisame|responde)\s+cuando\s+(?:este|estes|la tengas|lo tengas)\s+(?:lista|listo|desbloquead[oa])\b/g, '')
      .replace(/\b(?:tell me|let me know|reply)\s+when\s+(?:(?:it|the mac|you)\s+(?:is|are)\s+)?(?:ready|unlocked|done)\b/g, '')
    if (!s.trim()) return false
    if (/\b(?:pasame|pasarmela|darme|facilitarme|me (?:pasas|das|envias|mandas|facilitas)|te (?:paso|doy|envio|mando)|envia\w*|mandame|dime|dictame|compart\w*|pegamela|pegalo|responde|contesta|reply|respond|paste|send|share|provide|give me|tell me)\b/.test(s)) return true
    if (/\b(?:pide|pidele|solicita|solicitar|ask (?:the user|your person|them|her|him) for)\b/.test(s) && hasCredentialSubject({ question: s })) return true
    if (/\b(?:cual (?:es|era|fue|sera|seria)|what(?:'s| is| was| would be| will be))\b/.test(s) && hasCredentialSubject({ question: s })) return true
    if (/\b(?:escrib\w*|introdu\w*|ingres\w*|pega\w*|type|enter|write|input)\b/.test(s)) {
      const privatePlace = /\b(?:cofre|vault|formulario privado|private form|campo privado|private field|pantalla de (?:tu|la) mac|en (?:tu|la) mac|mac screen|directamente en (?:la|el) (?:pagina|sitio|pantalla)|directly (?:on|in) (?:the )?(?:page|site|screen))\b/.test(s)
      return !privatePlace || /\b(?:en este chat|en el chat|in (?:this|the) chat|aqui|here)\b/.test(s)
    }
    return /\b(?:necesito|me falta|i need|is required)\b/.test(s) && hasCredentialSubject({ question: s }) && !/\b(?:cofre|vault|formulario privado|private form)\b/.test(s)
  })) || asksWhichValue(input)
  if (!asksForValue) return null
  const all = parts.join('\n')
  return /\b(?:desbloque\w*|unlock\w*|loginwindow|mac login|inicio de sesion de (?:tu|la) mac)\b/.test(all) ? 'manual_unlock' : 'private_entry'
}

/*
 * The value itself asked for in words the clauses above do not take (D7: «which or what password, PIN or code to use or
 * she uses, in any wording»), read with its accents: «qué» asks, «que» only links («avisa de que la contraseña…»). A
 * clause that names a credential asks for its value when:
 * - «which» or «what», with up to five words before the credential, has a verb of hers that uses, sets, wants, has,
 *   gets or sees it in its clause, or only asks what it is («¿Qué contraseña le pusiste a Netflix?», «Which of your
 *   passwords do you use for the bank?», «What do I type in the password field?», «¿Qué contraseña es?»);
 * - it asks her to tell, give, confirm, remind or lend it, or whether she knows or remembers it («¿Me recuerdas la
 *   contraseña del wifi?», «Do you know the wifi password?», «¿Te acuerdas de la contraseña del portal?», «Could I have
 *   your Netflix password?»), or what it is, was or should be («¿Cuál era…?», «What should the new password be?»,
 *   «¿Cómo era la contraseña?», «How does the wifi password go?»);
 * - it has it at hand («¿Tienes a mano la contraseña?», «Do you have the wifi password?»), unless it asks where it is
 *   kept («¿Tienes la contraseña guardada en el Cofre?»);
 * - it is the label alone, with what says which one («¿Y la contraseña?», «¿La contraseña del wifi?», «Password?»).
 * It is a choice, and an ordinary card, when the clause names the options it offers («…, la de Netflix o la del banco?»),
 * or its verb acts on one she has instead of using it («¿Qué contraseña tienes que cambiar?», «Which password should I
 * reset?»); and a password manager is another thing.
 */
const ACCENTED_CLAUSES = /(?<=[.;!?\n])|[¿¡]/
const NOT_WORD = '(?![\\p{L}\\p{N}])'
const CREDENTIAL_WORD = '(?:contraseñas?|claves?|pin|pines|códigos?|passwords?|passcodes?|passphrases?|codes?|otp|cvv|cvc)'
const CREDENTIAL_NEAR = `\\s+(?:(?:es|son|era|is|was|are)\\s+)?(?:(?:el|la|los|las|tu|tus|su|sus|the|your|un|una|a)\\s+)?(?:[\\p{L}\\d-]+\\s+){0,2}${CREDENTIAL_WORD}${NOT_WORD}`
const TELL_IT = new RegExp(`(?<![\\p{L}])(?:me (?:dices|dirías|darías|pasarías|mandarías|enviarías|escribes|escribirías|recuerdas|recordarías|confirmas|confirmarías|dejas|prestas|dictas|(?:puedes|podrías) (?:decir|dar|pasar|mandar|enviar|escribir|recordar|confirmar|dejar|prestar))|(?:decirme|darme|pasarme|mandarme|enviarme|escribirme|recordarme|confirmarme|dejarme)|(?:can|could|would) you (?:tell|give|send|share|type|write|remind|confirm|lend)(?: me)?(?: of)?|(?:can|could|may) i (?:have|get|borrow))${CREDENTIAL_NEAR}`, 'u')
/** Whether she knows or remembers it, or has it at hand: «¿Sabes la contraseña…?», «Do you remember the PIN?», «¿Tienes a mano la clave?». */
const KNOWS_IT = new RegExp(`(?<![\\p{L}])(?:sabes|sabías|conoces|recuerdas|te acuerdas de|tienes(?: a mano)?|tenías|(?:do|did) you (?:know|remember|recall|have)|have you got)${CREDENTIAL_NEAR}`, 'u')
/** Where it is kept: then «tienes» asks whether it is kept, not what it is. */
const KEPT = /(?<![\p{L}])(?:guardad[ao]s?|apuntad[ao]s?|anotad[ao]s?|saved|stored|written down|cofre|vault|gestor|manager)(?![\p{L}])/u
/** What it is like or how it goes: «¿Cómo era la contraseña del wifi?», «How does the wifi password go?». */
const HOW_IT_GOES = new RegExp(`(?<![\\p{L}])(?:cómo (?:es|era|sería)${CREDENTIAL_NEAR}|how (?:does|did|do)${CREDENTIAL_NEAR}.*\\bgo)`, 'u')
/** «Qué contraseña…», «which of your passwords…», «what do I type in the password…»: what stands between and after. */
const WHICH = new RegExp(`(?<![\\p{L}])(?:(?:pregúntale|pregúntales|pregunta a (?:tu persona|ella)|ask (?:her|them|the user|your person))\\s+)?(?:qué|cuál|cuáles|which|what)((?:\\s+[\\p{L}\\d'-]+){0,5}?)\\s+${CREDENTIAL_WORD}${NOT_WORD}(.*)$`, 'u')
/** «What should the new password be?», «¿Cuál quieres que sea la contraseña nueva?»: what it is to be. */
const TO_BE = new RegExp(`(?<![\\p{L}])(?:(?:what|which)\\s+(?:should|would|will|do you want|must)\\s+(?:(?:the|your|my)\\s+)?(?:new\\s+)?${CREDENTIAL_WORD}(?:\\s+[\\p{L}\\d-]+){0,2}\\s+(?:to\\s+)?be|(?:cuál|qué)\\s+(?:quieres|prefieres|debería|deberia|tiene)\\s+que\\s+(?:sea|ser)\\s+(?:(?:el|la|tu)\\s+)?${CREDENTIAL_WORD})${NOT_WORD}`, 'u')
/** A verb of hers that uses, sets, wants, has, gets or sees it, in the forms a question puts to her or about her, and the ones it puts to itself («¿qué contraseña le pongo?», «what password should I use?»). */
const HER_USE = new RegExp(`(?<![\\p{L}])(?:${[
  'usas', 'usaste', 'usabas', 'usarás', 'usa', 'usan', 'usado', 'uso', 'usar', 'utilizas', 'utilizaste', 'utiliza', 'utilizo', 'utilizar', 'pones', 'pusiste',
  'pondrás', 'pone', 'ponen', 'puso', 'pongo', 'ponga', 'pongas', 'pondré', 'pondría', 'poner', 'eliges', 'elegiste', 'elige', 'eligió', 'elijo', 'elegir',
  'quieres', 'quiere', 'quieras', 'querrías', 'prefieres', 'prefiera', 'tienes', 'tenías', 'tiene', 'tenía', 'tienen', 'recibes', 'recibiste', 'recibió',
  'llega', 'llegan', 'llegó', 'llegaron', 'aparece', 'aparecen', 'apareció', 'sale', 'salen', 'salió', 'ves', 'viste', 've', 'ven', 'muestra', 'muestran',
  'dice', 'dicen', 'enviaron', 'mandaron', 'entro', 'entras', 'entra', 'entrar', 'accedo', 'accedes', 'acceder', 'pruebo', 'pruebas', 'probar', 'meto',
  'meter', 'escribo', 'escribir', 'tecleo', 'teclear', 'use', 'uses', 'used', 'set', 'sets', 'have', 'has', 'had', 'get', 'gets', 'got', 'receive',
  'receives', 'received', 'see', 'sees', 'saw', 'choose', 'chose', 'pick', 'picked', 'show', 'shows', 'say', 'says', 'appear', 'appears', 'came',
  'arrived', 'want', 'wants', 'prefer', 'try', 'enter', 'type', 'put',
].join('|')})${NOT_WORD}`, 'u')
/** The options a question names: «la de Netflix o la del banco», «the old one or the new one», «ahora o mañana». */
const OPTIONS = /(?<![\p{L}])(?:o|u|or)(?![\p{L}])/u
/** A verb that acts on one she has: which one to act on is a choice, not its value. */
const ACTS_ON = /(?<![\p{L}])(?:cambi|chang|reset|restablec|actualiz|actualic|updat|renuev|renov|borr|elimin|delet|remov|guard|stor|sav|revis|check|rot|revoc|revok|arregl|fix|gener|cre[aeé]|olvid|forg)\p{L}*/u
/** Nouns right after the credential that make it another thing: «password manager», «gestor». */
const OTHER_THING = /^\s*(?:managers?|policy|policies|generator|requirements?|rules?|strength|length|reset|recovery|settings?)(?![\p{L}])/u
/** What may stand between «which» or «what» and the credential when they ask about it, not about another noun («qué cuentas tienen la contraseña…» asks about the accounts): a word of a sentence or a verb. */
const LEADS = /^(?:de|del|of|le|les|me|te|se|nos|lo|la|los|las|el|the|a|an|un|una|do|does|did|should|would|will|can|could|must|might|may|i|you|we|they|he|she|it|tu|tus|your|su|sus|mi|mis|my|en|in|on|into|con|with|para|for|one|ones|es|is|era|was)$/u
/** The label alone with what says which one, as a question: «¿Y la contraseña?», «¿La contraseña del wifi?», «Password?», «And the alarm PIN?». */
const LABEL_ONLY = new RegExp(`^\\s*(?:(?:y|and)\\s+)?(?:(?:el|la|los|las|tu|tus|su|sus|the|your|my|mi)\\s+(?:[\\p{L}\\d-]+\\s+){0,2}?)?${CREDENTIAL_WORD}(?:\\s+(?:del?|para|of|for)(?:\\s+(?:el|la|los|las|tu|tus|su|sus|the|your|my|mi))?\\s+[\\p{L}\\d-]+){0,2}\\s*\\?\\s*$`, 'u')

function asksWhichValue(input: AskPrivacyContext): boolean {
  const said = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '')
  const parts = [said(input.question), said(input.why), ...(Array.isArray(input.options) ? input.options.flatMap((o) => [said(o?.label), said(o?.etiqueta), said(o?.then), said(o?.entonces)]) : [])]
  return parts.some((part) => part.split(ACCENTED_CLAUSES).some((s) => {
    if (!hasCredentialSubject({ question: s })) return false
    if (TELL_IT.test(s) || TO_BE.test(s) || HOW_IT_GOES.test(s)) return true
    // A choice between options the question names: «¿Qué contraseña tienes en Netflix, la vieja o la nueva?».
    if (OPTIONS.test(s) && /,/u.test(s)) return false
    if (LABEL_ONLY.test(s) || (KNOWS_IT.test(s) && !KEPT.test(s) && !ACTS_ON.test(s))) return true
    const m = WHICH.exec(s)
    if (!m) return false
    const between = m[1] ?? '', rest = m[2] ?? ''
    // «what verification code»: one word between names the code; «qué cuentas tienen la contraseña» asks about the accounts.
    const lead = between.trim().split(/\s+/u)
    if (lead.length > 1 && !LEADS.test(lead[0]!) && !actsOn(lead[0]!.normalize('NFD').replace(/\p{Diacritic}/gu, ''))) return false
    if (OTHER_THING.test(rest) || OPTIONS.test(rest) || ACTS_ON.test(between + rest)) return false
    // «¿Qué contraseña es?», «Which one was the password?»: what it is.
    if (/^\s*(?:es|is|era|was)(?:\s+(?:it|esa|ese|esta|este))?\s*[?]?\s*$/u.test(rest) || /(?:^|\s)(?:es|is|era|was)(?:\s+(?:el|la|the|tu|your|mi|my))?$/u.test(between)) return true
    return HER_USE.test(between) || HER_USE.test(rest)
  }))
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const MONEY = /[$€£]\s?\d[\d.,']*|\d[\d.,']*\s?(?:[$€£]|usd|eur|euros?|d[oó]lares|pesos?)(?![\p{L}])/giu

/**
 * A reply that may be a secret, on a card about one (D7): it goes to the private field unless it is plainly value-less
 * by the same reading as the chat's final gate (vault-chat.ts replyGivesValue): every word a word of a sentence, a
 * courtesy, a time, a verb that acts on a credential, a word that describes one, what says whose or which one it is,
 * or a word the card itself shows, which she may write back. So «sí, cámbiala mañana», «la del banco», «make it longer»
 * answer the card; «girasol», «sí, la nueva es girasol», «4821», «Laura» go to the private field, where one tap sends
 * them as written. Never what the card itself shows, an amount, a time, a page or an address alone.
 */
export function secretShapedReply(text: string, card: AskPrivacyContext = {}): boolean {
  const s = String(text ?? '').trim()
  if (!s) return false
  const parts = askContextParts(card)
  const onCard = (v: string) => {
    const said = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(plain(v))}(?![\\p{L}\\p{N}])`, 'u')
    return parts.some((part) => said.test(part))
  }
  // The card's own words, each once: her reply may say them back («Netflix», «la del correo»).
  const shown = new Set(parts.flatMap((part) => part.match(/[\p{L}\p{N}]+/gu) ?? []))
  const bare = s.replace(/[.!?…]+$/u, '')
  // A short reply that is the card's own words («Sí, cámbiala»): one of its options written out.
  if (!/[\p{L}\p{N}]/u.test(bare) || (bare.length <= 200 && onCard(bare))) return false
  if (/^(?:a las |at )?\d{1,2}(?::\d{2})?\s?(?:am|pm|h)?$/i.test(bare) || new RegExp(`^(?:${MONEY.source})$`, 'iu').test(bare)) return false
  if (/^https?:\/\/\S+$/i.test(bare) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bare)) return false
  // An address of a site the card names («cuadernia.test» on a card about Cuadernia).
  if (bare.length <= 200 && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(bare) && bare.split('.').slice(0, -1).some((label) => label.length >= 3 && onCard(label))) return false
  return replyGivesValue(s, (word) => (plain(word).match(/[\p{L}\p{N}]+/gu) ?? ['\u0000']).every((w) => shown.has(w)))
}
