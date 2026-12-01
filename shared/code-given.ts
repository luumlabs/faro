/*
 * A verification code she gives Faro herself, and her words letting Faro use the ones that reach her. Shared by the
 * apps (the box under «Te toca», the chat while a page or an app waits for a code) and the server, which checks again
 * what the apps send. Nothing here keeps a code: these only read a text she is about to send.
 */

/** Plain lower case without accents, for matching her words. */
const plain = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

/** A short label before the code, in either language: «código: 482913», «el código es 482913», «code 482913». */
const LABEL = /^(?:(?:mi|el|tu|my|the|your)\s+)?(?:codigo|code|otp|pin|clave)(?:\s+(?:de\s+)?(?:verificacion|acceso|seguridad|verification|security|access|login|sms))?\s*(?:es\b|is\b|:|=|-)?\s*/
/** The code itself: letters and digits, in one run or in two groups a space or a hyphen apart. */
const CODE = /^([a-z0-9]{2,8})(?:[ -]([a-z0-9]{2,8}))?[.!]?$/i

/**
 * The code a message of hers is, when it is nothing but one (with at most a short label before it): four to ten
 * letters and digits, at least one a digit, in one run or in two groups («482913», «482 913», «X7K9-Q2»). As she wrote
 * it, without what parts its groups. Anything longer or with other words is not a code given, it is a message.
 */
export function codeGiven(text: unknown): string | undefined {
  const raw = String(text ?? '').trim()
  if (!raw || raw.length > 48 || /[\r\n]/.test(raw)) return undefined
  const label = LABEL.exec(plain(raw))?.[0] ?? ''
  // The label is measured on the plain text, which has the same length as hers where it matters (letters, digits).
  const rest = raw.slice(label.length).trim()
  const m = CODE.exec(rest)
  if (!m) return undefined
  const code = `${m[1]}${m[2] ?? ''}`
  if (code.length < 4 || code.length > 10 || !/\d/.test(code)) return undefined
  return code
}

/**
 * A code she writes in the chat while a page or an app waits for one (not in the box under its card, which takes any
 * code): codeGiven, but only what cannot be an ordinary reply. With a label («código: x7k9q2») it is one; without, only
 * digits, or capitals and digits with a digit in each group («X7K9Q2», «AB12-CD34»). «ok 15», «room 101», «tengo 2fa»
 * or a short password are her words, and go on as such.
 */
export function codeInChat(text: unknown): string | undefined {
  const code = codeGiven(text)
  if (!code) return undefined
  const raw = String(text ?? '').trim()
  if (LABEL.exec(plain(raw))) return code
  const groups = raw.replace(/[.!]$/, '').split(/[ -]/)
  if (groups.every((g) => /^\d+$/.test(g))) return code
  return !/[a-z]/.test(raw) && groups.every((g) => /\d/.test(g)) ? code : undefined
}

/*
 * Her words letting Faro use the codes that reach her, or taking it back. Read clause by clause of what she wrote
 * herself, never of what she quotes («…», "…", or what follows «dice:» / «says:»), never of a question:
 *  - she lets it: a verb said to Faro (an imperative, or after «puedes», «te dejo», «you can», «feel free to»…) about
 *    her codes («mis códigos», «el código que me llegue», «my codes», «the codes I get»), with no negation;
 *  - she takes it back: a negation right before that verb, with nothing between them but words of permission or
 *    wanting («no puedes usar mis códigos», «I never want you to read my codes», «don't let Faro use my codes»).
 * Anything else, a description of a page that asks for a code too, says nothing either way.
 */

/** Her codes, as she calls them (es/en). A code of a program («mi código», «my code») is not one. */
const KINDS_ES = '(?: de (?:verificacion|acceso|seguridad|un solo uso|inicio de sesion|confirmacion|autenticacion)| sms| 2fa| otp)?'
const KINDS_EN = '(?:verification|sign[- ]?in|log[- ]?in|login|security|2fa|one[- ]time|otp|sms|text|access|auth|authentication)'
const CHANNEL_ES = '(?:(?:mis|los|tus|mi|el|su)\\s+)?(?:mensajes|sms|correos?|emails?|e-mails?|mails?|imessage|telefono|movil|celular)'
const CHANNEL_EN = '(?:(?:my|the)\\s+)?(?:messages|texts?|sms|emails?|e-mails?|mail|imessage|phone)'
const HERS = new RegExp(
  [
    `\\bmis codigos${KINDS_ES}(?! de )`,
    `\\b(?:el|los) codigos?${KINDS_ES} que me (?:llegue|llega|llego|lleguen|llegan|llegaron|llegara|llegaran|manden|mandan|mando|mandaron|envien|envian|envio|enviaron)\\b`,
    `\\b(?:el|los) codigos?${KINDS_ES} que (?:llegue|llega|llego|lleguen|llegan|llegaron|llegara|llegaran) a ${CHANNEL_ES}\\b`,
    `\\b(?:el|los|un) codigos?${KINDS_ES} (?:de|del|en|desde) ${CHANNEL_ES}\\b`,
    `\\bmi codigo de (?:verificacion|acceso|seguridad|un solo uso|confirmacion|autenticacion)\\b`,
    `\\bmy (?:${KINDS_EN} )?codes\\b`,
    `\\bmy ${KINDS_EN} code\\b`,
    `\\bthe (?:${KINDS_EN} )?codes? (?:(?:that )?i (?:get|receive|got|received|will get|'ll get)|(?:that )?(?:comes?|arrives?|reach(?:es)?) (?:to )?me|(?:that (?:is|are) |that's )?sent to me|(?:from|in) ${CHANNEL_EN}|(?:that )?(?:comes?|arrives?|is sent|are sent) (?:in|to) ${CHANNEL_EN})\\b`,
  ].join('|'),
  'g',
)
const words = (list: string) => new Set(list.split(' '))
/** Said to Faro as an order: the imperative (es), the bare verb (en). */
const ORDER = words('usa utiliza pon lee coge toma saca obten busca mete escribe rellena revisa mira use read enter grab get fetch pull type fill put take check')
/** After «puedes», «te dejo», «quiero que»…: the infinitive, or the subjunctive. */
const LEAVE_VERB = words('usar utilizar poner leer coger tomar sacar obtener buscar meter escribir rellenar revisar mirar uses utilices pongas leas cojas tomes saques obtengas busques metas escribas rellenes revises mires use utilice ponga lea coja tome saque obtenga busque meta escriba rellene revise mire read enter grab get fetch pull type fill put take check')
const VERB = new Set([...ORDER, ...LEAVE_VERB, ...words('using reading entering grabbing getting fetching pulling typing filling putting taking checking')])
/** Words that give leave before the verb. */
const LEAVE = words('puedes puedas pueda podes pueden podeis dejo deja dejame permiso autorizo quiero can may free ahead allow allowed let letting permission authorize want')
/** Other words that may stand before a verb said to her assistant. */
const PLAIN = words("si vale ok okay claro bueno venga porfa por favor tu te le a que para tienes doy esta bien ya ahora tambien yes yeah yep sure please just now also i you you're it's its is am are have give my to go feel fine faro")
/** What may stand between a negation and the verb it denies («no [me] [vuelvas a] usar…», «never [want you to] read…»). */
const BETWEEN = new Set([...LEAVE, ...PLAIN, ...VERB, ...words('me se vuelvas mas ocurra dejes permito permitas debes deberias vas hace falta hagas ever again more any anymore longer wish need should be or o y ni and')])
/** After these, any one word (a name: «don't let Faro use», «no quiero que Faro use»). */
const NAMES_AFTER = words('let que allow want dejes')
/** Where a clause ends: a pause, a contrast («pero», «but»). */
const PAUSE = /[,;:\n]|\b(?:pero|but|aunque|although|though)\b/
/** Where an order is joined to what came before («entra en GitHub y usa…»): what was before is another order. */
const JOIN = words('y and then luego despues entonces so')
const NEGATION = /\b(?:ya no|deja de|dejes de|para de|deje de|no|nunca|jamas|tampoco|ni|don't|dont|do not|doesn't|does not|can't|cant|cannot|can not|won't|will not|mustn't|must not|shouldn't|should not|no longer|never|not|stop|quit)\b/g
/** What she quotes or pastes: in quotes, or after what says a text says something. */
const QUOTED = [/"[^"]*(?:"|$)/g, /“[^”]*(?:”|$)/g, /«[^»]*(?:»|$)/g, /„[^“”]*(?:[“”]|$)/g, /‘[^’]*(?:’|$)/g]
const REPORTED = /\b(?:dice|decia|pone|ponia|escribe|escribio|escribieron|esto|this|says|said|reads|writes|wrote|texto|text|mensaje|message|correo|email|e-mail|mail|sms)\s*:[\s\S]*$/

/** One clause of hers: what it says of her codes. */
function clauseConsent(clause: string): 'allow' | 'deny' | undefined {
  let said: 'allow' | 'deny' | undefined
  for (const m of clause.matchAll(HERS)) {
    const before = clause.slice(0, m.index)
    const tokens = [...before.matchAll(/[\p{L}\p{N}']+|¬/gu)].map((t) => t[0])
    // The verb nearest before her codes, a few words away at most.
    let v = tokens.length - 1
    while (v >= 0 && !VERB.has(tokens[v]!)) v--
    if (v < 0 || tokens.length - 1 - v > 4 || tokens.slice(v + 1).includes('¬')) continue
    const pre = tokens.slice(0, v)
    const no = pre.lastIndexOf('¬')
    if (no >= 0) {
      const gap = pre.slice(no + 1)
      if (gap.every((w, i) => BETWEEN.has(w) || (i > 0 && NAMES_AFTER.has(gap[i - 1]!)))) return 'deny'
      continue
    }
    if (clause.includes('¬')) continue
    const join = Math.max(-1, ...pre.map((w, i) => (JOIN.has(w) ? i : -1)))
    const lead = pre.slice(join + 1)
    if (!lead.every((w) => LEAVE.has(w) || PLAIN.has(w))) continue
    const verb = tokens[v]!
    if (lead.some((w) => LEAVE.has(w)) ? LEAVE_VERB.has(verb) : ORDER.has(verb)) said = 'allow'
  }
  return said
}

/**
 * Whether a message of hers lets Faro use the verification codes that reach her, or takes it back. Read only on her
 * own messages in her chat (the server says which those are), never on anything Faro read.
 */
export function codeConsent(text: unknown): 'allow' | 'deny' | undefined {
  let s = plain(String(text ?? '')).slice(0, 2000).replace(/[’`´]/g, "'")
  for (const q of QUOTED) s = s.replace(q, ' ')
  // Plain single quotes open only after a space (never the one of «don't»).
  s = s.replace(/(?<=^|\s)'[^'\n]*\s[^'\n]*'(?=\s|[.,;:!?]|$)/g, ' ').replace(REPORTED, ' ')
  let said: 'allow' | 'deny' | undefined
  // Sentence by sentence: a question gives and takes nothing («¿puedes usar mis códigos?»).
  for (const sentence of s.split(/(?<=[.!?\n])/)) {
    if (/[?¿]/.test(sentence)) continue
    for (const clause of sentence.replace(NEGATION, ' ¬ ').split(PAUSE)) {
      const c = clauseConsent(clause.replace(/[.!]/g, ' '))
      if (c === 'deny') return 'deny'
      said = c ?? said
    }
  }
  return said
}

/** Whether what a handoff asks of her is a code (its motive, or its own sentence): the card then has a box for it. */
export function asksForCode(motivo: unknown, reason: unknown): boolean {
  return motivo === 'codigo' || /\b(?:codigos?|codes?|2fa|otp|sms)\b/.test(plain(String(reason ?? '')))
}
