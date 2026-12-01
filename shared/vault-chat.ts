import { PASTE_SHAPE, accessKeyShapeIn, accessTokenIn, providerKeyIn } from './provider-key.ts'
import { actsOn, becomes, changesIt, describesIt, doneTo, isMonth, isTimeUnit, isTimeWord, setsIt, usesIt } from './credential-words.ts'

/** Local-only credential intake. Never use a language model to parse a secret. Shared by HTTP and the composer. */
export interface VaultChatFields { domain?: string; username?: string; password?: string; label?: string; authMethod?: 'password' | 'email_code' }

/** Local intent only: it suggests a form mode, never supplies a code or invents a password. */
function emailCodeIntent(text: string): boolean {
  const s = text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
  return /\b(?:sin (?:usar )?contrasena|no (?:usa|lleva|requiere|tiene) (?:una )?contrasena|without (?:a )?password|no password|passwordless)\b/.test(s)
    || /\b(?:entrar|entra|entro|acceso|iniciar sesion|login|sign[ -]?in|log[ -]?in)\b.{0,100}\b(?:codigo|code)\b/.test(s) && /\b(?:correo|email|e-mail)\b/.test(s)
}

/*
 * These checks run on whatever she writes or pastes (up to 100k characters), on the server's one thread and on every
 * render of the composer: each is linear in the text. Patterns that try every start position and then scan a long run
 * (an address searched in a hex dump, «^ or newline, then spaces» on many lines) took seconds; they are walked here.
 */
const SPACE = /\s/u

/** Some run of the text, between spaces and ;,: , reads as an e-mail address (user@example.org). */
function hasAddress(s: string): boolean {
  if (!s.includes('@')) return false
  for (const token of s.split(/[\s;,:]+/u)) {
    const parts = token.split('@')
    for (let i = 0; i + 1 < parts.length; i++) {
      const host = parts[i + 1]!
      if (parts[i]!.length > 0 && host.length >= 3 && host.slice(1, -1).includes('.')) return true
    }
  }
  return false
}

/**
 * The whole of `s` is an e-mail address: no spaces, one @ with something before it, and a dot inside what follows.
 * (As /^[^\s@]+@[^\s@]+\.[^\s@]+$/, which backtracks through every dot of a long run that ends in a space or an @.)
 */
function isAddress(s: string): boolean {
  const at = s.indexOf('@')
  return at > 0 && at === s.lastIndexOf('@') && !SPACE.test(s) && s.slice(at + 2, -1).includes('.')
}

/**
 * What stands right before position `end` starts a clause: the start of the text or one of \n ; , { , then spaces,
 * then quotes or asterisks, then optionally one of `articles` and spaces. Walked back from `end`, never past the
 * spaces and quotes right before it.
 */
function clauseBefore(s: string, end: number, articles: readonly string[]): boolean {
  const separator = (j: number) => j === 0 || '\n;,{'.includes(s[j - 1]!)
  const from = (j: number) => {
    while (j > 0 && '"\'`*'.includes(s[j - 1]!)) j--
    for (;;) {
      if (separator(j)) return true
      if (j > 0 && SPACE.test(s[j - 1]!)) j--
      else return false
    }
  }
  if (from(end)) return true
  let j = end
  while (j > 0 && SPACE.test(s[j - 1]!)) j--
  if (j === end) return false
  return articles.some((a) => s.endsWith(a, j) && from(j - a.length))
}

/** An explicit one-time credential label, including a label still being typed without its digits.
 * A generic code needs an email + a separate code field; postal/source/reference code prose is not a login. */
export function isOneTimeCodeText(text: string): boolean {
  const s = text.normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase()
  const mailbox = '(?:correo(?: electronico)?|email|e mail|sms)'
  const labels = [
    '(?:otp|totp)(?: code)?',
    '(?:one time|verification|authentication|security|login|sign in|access|2fa|mfa|email|e mail|email verification|sms|text message) (?:code|passcode|pin)',
    // «email password» or «login password» is the account's own; a password sent as a code is said as one.
    '(?:one time|2fa|mfa|sms|text message) password',
    '(?:2fa|mfa)',
    'codigo (?:de |para |del )?(?:acceso|verificacion|autenticacion|seguridad|confirmacion|inicio de sesion|iniciar sesion|un solo uso|doble factor)(?: por ' + mailbox + ')?',
    'codigo (?:(?:por|de|del) |(?:enviado|recibido) (?:al|por|en) |que (?:me |te )?(?:llego|enviaron|mandaron) (?:al|por|en) )' + mailbox,
    'code (?:from|sent (?:by|to)|received (?:by|via)) (?:my |your )?(?:email|e mail|sms)',
  ].join('|')
  const named = new RegExp('\\b(?:' + labels + ')\\b["\'`*]*\\s*(?::|=|es\\b|is\\b|(?=\\d)|$)', 'u')
  const match = named.exec(s)
  if (match) {
    // A bare label at the caret blocks drafts; an ordinary sentence merely ending in "2FA" does not.
    const onlyLabel = match.index + match[0].length === s.length && !/(?:[:=]|\b(?:es|is))\s*$/u.test(match[0])
    if (!onlyLabel || clauseBefore(s, match.index, ['mi', 'el', 'my', 'the', 'tu', 'your'])) return true
  }
  if (!hasAddress(s)) return false
  // «código: 1234» or «my code is…» starting a clause, next to an address.
  for (const m of s.matchAll(/(?<![\p{L}\p{N}_])(?:codigo|code)\b["'`*]*\s*(?::|=|es\b|is\b|(?=\d)|$)/gu)) {
    if (clauseBefore(s, m.index, ['mi', 'el', 'my', 'the'])) return true
  }
  return false
}

// ── A secret's value in what she writes ──────────────────────────────────────────────────────────────

/*
 * Held is a text that carries a secret's value. A label (a password and its other names, a passphrase, a PIN and the
 * codes that work like one, an access code, «clave», an API key or a client's secret, a token; one or several, or
 * written one letter off) is read by four rules and one gate:
 *
 * 1. A key's look (letters with digits or a password's signs, an access key's shape) anywhere in a text that names a
 *    credential is its value, unless a determiner or a preposition of origin right before it makes it a thing's name
 *    («el iPhone15», «desde Windows11»).
 * 2. A frame gives the label a value, whatever it looks like: its sign or its «es» («contraseña: perro», «my password's
 *    sunshine»), a change's «a», «por», «to» or «as» («cambié la contraseña a perro»), the words after a verb that uses
 *    it or after the label as a field («entra con la contraseña perro», «usuario ana contraseña perro»), the answer to a
 *    question that is the label alone («¿La clave del wifi? membrillo»), and what stands before it («perro es mi
 *    contraseña», «Perro. Esa es la contraseña»).
 * 3. In a frame, what says something of it is hers: a pointer to another one or to something of hers («la de
 *    siempre»), a word that describes it or what was done to it («larguísima», «caducada»), what it is made of, where it
 *    is, whom or when a change was for («a la cuenta de Netflix», «a las nueve»), and after a sign her own note led by a
 *    negation, a pronoun or a verb that carries a sentence («no la sé», «está en la nevera»). An order, a run of
 *    adverbs, a clause of its own or a name in capitals is a value («call me maybe», «nunca más», «Llama Roja»).
 * 4. An order to keep something in the Cofre holds what it names when that is a value («guarda perro en el cofre»); one
 *    that names none («guárdalo en el Cofre») reaches Faro, which opens the form.
 *
 * The gate (D7) comes last and never lets go of what the rules hold. A text that names a credential is held unless,
 * in the sentence of each label that takes any value and in the sentence after it, every word is plainly no value: a
 * word of a sentence (a determiner, a pronoun, a preposition, a link, an auxiliary, a negation, a closed adverb), a
 * question word, a courtesy, Faro or her Cofre, a field of a login, what says whose or which one it is («de», «del»,
 * «para», «of», «for» and the word after it; in English up to two words between the determiner and the label), a verb
 * that acts on a credential, a time, or a word that describes a password (credential-words.ts). Any other word may be
 * its value. A false hold costs her one tap of «Enviar tal cual»; a leak puts a password in the model and the history.
 *
 * Some labels take less, and the gate does not read them. A token is a machine's string or a model's piece of text: only
 * a key's look or a number is its value, and several tokens only a key's look. «Clave» is also «the crux»: a bare «la
 * clave» («la clave es madrugar») takes only a key's look or a number; once it says whose or which one («mi clave», «la
 * clave del wifi») or a verb right before it acts on it («cambié la clave»), it takes any value. A label that names
 * another thing (a password manager, «password_min_length», a token limit, «palabra clave») takes only a key's look.
 *
 * Every class of words is closed and named by what its words are; no class guesses a word's kind from its ending, and
 * an ending counts only on a stem of its own class («larguísima» on «larga»). Each check is linear in the text.
 */

/**
 * The names of a secret's value, one or several: a password and its other names («pass», «pw», «la contra»), a
 * passphrase or a recovery phrase, a PIN and the codes that work like one (a card's CVV or security code, a SIM's PUK,
 * a secret code, the code of a door, a building, an alarm or a lock, a lock's combination), an access code, «clave», an
 * API key, a private key or a client's secret, a token. «valor» and «value» are one only beside another (takes).
 */
const LABEL_NAMES = [
  'frases? de contrase[ñn]a', 'pass ?phrases?', '(?:seed|recovery|mnemonic) phrases?', 'frases? (?:semilla|de recuperaci[oó]n)',
  'contrase[ñn]as?', 'passwords?', 'passwd', 'pwd', 'pw', 'pass', 'contra',
  'passcodes?', 'pins?', 'pines', 'pin ?codes?', 'nips?', 'n[uú]meros? (?:de )?pin', 'n[uú]meros? secretos?', 'c[oó]digos? secretos?', 'secret codes?',
  'cvv2?', 'cvc2?', 'puks?', 'c[oó]digos? de seguridad', 'security codes?',
  'c[oó]digos? de acceso', 'access codes?', 'c[oó]digos? de desbloqueo',
  'c[oó]digos? (?:de|del) (?:la |el )?(?:puerta|portal|portero|entrada|edificio|ascensor|verja|garaje|parking|alarma|caja fuerte|candado|taquilla|trastero|buz[oó]n)',
  '(?:door|gate|entry|entrance|building|intercom|elevator|lift|garage|parking|alarm|lock|lockbox|safe|locker|unlock|keypad|storage(?: unit)?) codes?',
  'codes? (?:for|of|to) (?:the |my |our )?(?:front |back |main )?(?:door|gate|entrance|building|garage|parking|alarm|lock|lockbox|safe|locker|storage unit)',
  'combinaci[oó]n(?:es)? (?:de|del) (?:la |el )?(?:caja fuerte|candado|taquilla|cerradura|maleta)', '(?:lock|safe|locker|padlock|suitcase|luggage) combinations?',
  'preguntas? de seguridad', 'respuestas? (?:de|a la pregunta de) seguridad', 'security (?:questions?|answers?)',
  'claves?', 'api[ _-]?keys?', '(?:wi-?fi|wpa2?|wep|network|router) keys?', '(?:client|app|api|webhook|consumer|shared)[ _-]?secrets?', 'secret[ _-]?keys?',
  'secret access keys?', 'private keys?', 'llaves? privadas?', 'secretos? del cliente', 'tokens?', 'valor', 'value',
]
const LABEL = new RegExp(`(?<![\\p{L}\\p{N}])(?:${LABEL_NAMES.join('|')})(?![\\p{L}\\p{N}])`, 'giu')
/** The label and nothing else («password» as a password); a token that holds one and more is code that names it («process.env.DB_PASSWORD»). */
const LABEL_ALONE = new RegExp(`^(?:${LABEL.source})$`, 'iu')
/** The names code gives a password, a key or a token («process.env.DB_PASSWORD», «bcrypt(password)»); not a word inside a password («super_secret_pass»). */
const IN_CODE = /(?<![\p{L}\p{N}])(?:contrase[ñn]as?|passwords?|passphrases?|passcodes?|pins?|claves?|api[ _-]?keys?|tokens?)(?![\p{L}\p{N}])/iu

/** What a label is called where the rules tell them apart: «clave» (also «the crux»), «token», several tokens, «valor»; any other is a secret's name. */
function labelName(raw: string): string {
  const w = plain(raw)
  if (w === 'clave' || w === 'claves') return 'clave'
  if (w === 'token' || w === 'tokens' || w === 'valor' || w === 'value') return w
  return w.replace(/[\s_-]+/gu, ' ')
}

/** One letter off «contraseña» or «password» (one left out, added, changed, or two swapped: «contaseña», «passowrd»): the label she meant. */
function misspelled(w: string): boolean {
  return ['contrasena', 'password'].some((label) => {
    if (w === label || Math.abs(w.length - label.length) > 1) return false
    let i = 0
    while (i < w.length && i < label.length && w[i] === label[i]) i++
    if (w.length === label.length) return w.slice(i + 1) === label.slice(i + 1) || (w[i] === label[i + 1] && w[i + 1] === label[i] && w.slice(i + 2) === label.slice(i + 2))
    return w.length > label.length ? w.slice(i + 1) === label.slice(i) : w.slice(i) === label.slice(i + 1)
  })
}

/**
 * The labels in a text, in order: «pass» and «contra» only where they name a password: as a field («pass» before its
 * sign wherever it stands, «Netflix pass: perro»; «contra» at the start of its line or clause, not «en contra: 3»),
 * after «la», «el», «mi», «tu», «su», «my», «your» («la pass del wifi»; not «boarding pass», «en su contra») or after
 * the wifi or the router («wifi pass»); and a label written one letter off.
 */
function labelsIn(s: string): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = []
  // Walked with the one expression, not a copy of it for each text: a table reads one for each of its cells.
  LABEL.lastIndex = 0
  for (let m: RegExpExecArray | null; (m = LABEL.exec(s)); ) {
    // The armor line of a key file (five dashes, BEGIN or END, the kind of key, five dashes): not her words (a pasted key alone reaches the conversation).
    if (s.startsWith('-----', m.index + m[0].length) && /(?:BEGIN|END)[A-Z ]*$/u.test(s.slice(Math.max(0, m.index - 24), m.index))) continue
    if (/^(?:pass|contra)$/iu.test(m[0])) {
      const end = m.index + m[0].length
      const before = s.slice(Math.max(0, m.index - 24), m.index)
      // A field: «pass» before its sign wherever it stands («pass: perro», «Netflix pass: perro»; a boarding pass's line
      // costs a tap), «contra» at the start of its line or clause («contra: perro», «user ana, contra: perro»; not «en contra: 3»).
      const wifi = /(?:^|[^\p{L}])(?:wi-?fi|router)\s+$/iu.test(before)
      const field = /^(?:\s*<\/?[a-z]+>)*\s*[:=]/iu.test(s.slice(end, end + 24)) && (/^pass$/iu.test(m[0]) || !/\p{L}[^\S\n]+$/u.test(before) || wifi)
      const own = /(?:^|[^\p{L}\p{N}])(?:la|el|mi|tu|su|my|your)\s+$/iu.test(before.slice(-8)) && !/(?:^|[^\p{L}])en\s+\S+\s+$/iu.test(before.slice(-12))
      if (!field && !own && !(wifi && /pass/iu.test(m[0]))) continue
    }
    out.push({ index: m.index, text: m[0] })
  }
  if (!/[\p{L}]{7}/u.test(s)) return out
  const typos: { index: number; text: string }[] = []
  for (const m of s.matchAll(/(?<![\p{L}\p{N}])\p{L}{7,11}(?![\p{L}\p{N}])/gu)) if (misspelled(plain(m[0]))) typos.push({ index: m.index, text: m[0] })
  return typos.length ? [...out, ...typos].sort((a, b) => a.index - b.index) : out
}
const wordSet = (list: string) => new Set(list.split(/\s+/u).filter(Boolean))

// The words of a sentence, by what they are, as plain() reads them (lower case, no accents: «qué» is «que»).

/** Definite determiners, demonstratives and quantifiers: a noun after them is that thing («la casa azul», «the quick brown fox», «todos los gatos»). */
const DEFINITE = wordSet('el la los las lo todo toda todos todas cada este esta esto estos estas ese esa eso esos esas aquel aquella aquello the this that these those all every each')
/** Determiners that name a kind of thing: «un desastre», «una mezcla de letras», «a pain to remember» say what it is like. */
const INDEFINITE = wordSet('un una unos unas a an')
/** Possessives: before a noun they point to something of hers («mi cumpleaños», «my birthday»). */
const POSSESSIVE = wordSet('mi mis tu tus su sus nuestro nuestra nuestros nuestras vuestro vuestra my your his her its our their')
/** Personal pronouns, as subjects and as the clitics before a verb («te la digo», «it is…»). */
const PRONOUN = wordSet('yo ella ello usted ustedes nosotros nosotras vosotros vosotras ellos ellas me te se nos os le les i you he she it we they him us them')
/** Prepositions. */
const PREPOSITION = wordSet('a al ante bajo con contra de del desde durante en entre hacia hasta mediante para por segun sin sobre tras of to in on at for with without from by about into onto under over through via across after before behind near inside outside around like than as until till since upon within between among per despite toward towards against beside beyond during except above below along throughout unlike')
/** What joins clauses, and the relative pronouns. */
const LINK = wordSet('y e o u ni pero sino que si porque aunque mientras cuando como donde and or nor but if because although though while when where which who whether unless')
/** Negations, and the words for none. */
const NEGATION = wordSet("no nunca jamas ningun ninguno ninguna nada nadie tampoco not never none nobody nothing neither don't doesn't didn't won't can't cannot isn't wasn't")
/** Adverbs of time, place, manner, degree and comparison («muy larga», «más débil», «too short»). */
const ADVERB = wordSet('aqui alli ahi aca alla ahora luego despues antes hoy ayer manana siempre ya aun todavia tambien solo casi muy mas menos tan tanto bastante demasiado poco mucho bien mal asi igual super hiper mega mejor peor despacio deprisa rapido pronto tarde temprano enseguida adelante quiza quizas acaso incluso apenas probablemente posiblemente seguramente supuestamente tecnicamente practicamente sinceramente claramente totalmente francamente realmente basicamente simplemente exactamente solamente unicamente literally obviously definitely certainly surely basically apparently technically honestly seriously totally clearly here there now then later today tonight tomorrow yesterday always already still just only also too very really quite rather pretty fairly somewhat way so more less enough well soon again once twice thrice better worse much overly extremely incredibly instead even ever maybe perhaps probably actually anyway anymore either ahead up down out off back away')
/** Question words. */
const QUESTION = wordSet('que cual cuales quien quienes donde cuando como cuanto cuanta cuantos cuantas what which who whom whose where when why how')
/** Verbs that carry a sentence about something: ser, estar, tener, haber, ir, poder, deber, seguir, faltar, quedar; be, have, do, can, must, seem. */
const AUXILIARY = wordSet('es son era eran fue fueron sera seria sea ser siendo esta estan estaba estuvo estar tiene tienen tengo tenia tienes tener hay ha he has han habia haber va van voy iba ir puede pueden puedo puedes podria poder debe deben debo deberia deber sigue siguen falta faltan queda quedan is are was were be been being am do does did have has had will would should can could may might must seem seems')
/** Words that point to another one or name none: «la misma», «otra», «mine», «algo», «something». */
const REFERENCE = wordSet('mismo misma mismos mismas otro otra otros otras mio mia mios mias tuyo tuya tuyos tuyas suyo suya suyos suyas same other another mine yours hers ours theirs algo alguien alguno alguna algun something anything everything everyone everybody someone anyone somebody')
/** Quantifiers: «demasiadas contraseñas», «muchas veces», «too many passwords», «both cards». */
const QUANTIFIER = wordSet('mucho mucha muchos muchas poco poca pocos pocas demasiado demasiada demasiados demasiadas tanto tanta tantos tantas bastante bastantes varios varias cualquier cualquiera ambos ambas demas many few several both some any most')
/** A word of a sentence, none of a value's: a word of any class above. */
const sentenceWord = (w: string) => DEFINITE.has(w) || INDEFINITE.has(w) || POSSESSIVE.has(w) || PRONOUN.has(w) || PREPOSITION.has(w) || LINK.has(w) || NEGATION.has(w)
  || ADVERB.has(w) || QUESTION.has(w) || AUXILIARY.has(w) || REFERENCE.has(w) || QUANTIFIER.has(w)

/**
 * What is said of a password, a key or a token, never one: a word that describes it («larga», «segura», «la misma»,
 * «pendiente», «wrong», «n/a») or what was done to it («caducada», «guardada», «expired», «locked»), in the closed classes
 * of credential-words.ts.
 */
const isState = (w: string): boolean => describesIt(w) || doneTo(w) || ORDINAL.test(w)

/** What a password is made of and how much of it: «letras y números», «a mix of letters and symbols», «8 caracteres», «tres palabras». */
const MADE_OF = wordSet(`letra letras numero numeros digito digitos cifra cifras simbolo simbolos signo signos caracter caracteres mayuscula mayusculas
  minuscula minusculas mezcla combinacion cadena palabra palabras frase frases espacio espacios minimo maximo letter letters number numbers digit digits
  symbol symbols character characters char chars uppercase lowercase capital capitals mix combination string word words phrase phrases space spaces
  minimum maximum`)
/** What joins a label and its value: «es», «is» and their tenses, and the verbs that say the same («sigue siendo», «became»). */
const COPULA = wordSet('es son era eran fue fueron sera seran seria sea siendo ser is are was were be became becomes become remains remain stays stay equals')
/** What stands between «es» and its value without being one: «es todavía perro», «is still sunshine». */
const BETWEEN = wordSet('todavia aun ya ahora siempre still now already actually also just')
/** What links another clause to a value: «perro y mi usuario ana», «hunter2 and then…». */
const COORDINATE = wordSet('y e o u pero and or but')
/** A clause of its own starts after these: «…si el modelo es GPT-4o», «…porque Leo es…». */
const SUBORDINATE = wordSet('si cuando porque aunque mientras pero if when because although while but since')
/** Fields that go with a password: after one, the label is a field too («usuario ana contraseña perro»). */
const FIELD = wordSet('usuario user username correo email mail login nombre name')
/** Which one, said right after a label written as a field: «clave wifi», «contraseña router». */
const KIND = wordSet('wifi wi-fi router modem bancaria jwt bearer oauth csrf xsrf refresh access session sesion acceso portador')
/** Nouns after a label that make it another thing: its manager, its policy, a token limit, the API key's settings. */
const COMPOUND = wordSet(`manager managers policy policies strength requirement requirements rule rules length expiry expiration generator
  protection limit limits count counts budget usage window cost costs price prices pricing rate rates bucket settings setting rotation management
  link flow request option options button storage holder reset recovery hint hints change changes update list lists vault store header file id
  ids validation reuse hash hashes salt ttl lifetime`)
/** Before «token», a language model's: «max token», «input token», «el siguiente token». */
const MODEL_TOKEN = wordSet(`max maximum maximo min minimum minimo input output entrada salida per por cada each every next siguiente first
  primer primero last ultimo special especial end fin eos bos stop pad padding unk mask cls sep`)
/** Numbers said in words, so «tres veces» or «four times» is a quantity, not a value. */
const NUMBER_WORD = wordSet('cero uno una dos tres cuatro cinco seis siete ocho nueve diez once doce cien mil zero one two three four five six seven eight nine ten eleven twelve hundred thousand')
/** Faro, her Cofre and the files she points to by name, «one» that stands for a label («the usual one»), and the pronouns of place and person a sentence leans on. */
const OURS = wordSet('faro cofre vault archivo archivos fichero ficheros file files carpeta folder documento document one ones anywhere everywhere somewhere nowhere elsewhere ti conmigo contigo consigo myself yourself itself')
/** The fields of a login beside a password («mi usuario y mi contraseña», «la cuenta del banco»). */
const LOGIN = wordSet('usuario usuaria user username correo email e-mail mail login cuenta cuentas account accounts sesion session')
/** A place in a row: «la primera vez», «a última hora», «last time». */
const ORDINAL = /^(?:(?:primer|segund|tercer|cuart|quint|ultim)(?:a|o|as|os)?|siguiente|proxim[ao]s?|first|second|third|last|next)$/u
/**
 * Verbs that put a password to use, keep it or hand it over, in their forms (credential-words.ts): the words right
 * after their label may be its value («entra con la contraseña perro», «te paso la contraseña perro», «type the password
 * sunshine»). Never a word of a sentence («entre»).
 */
const USE = { test: (w: string) => usesIt(w) && !PREPOSITION.has(w) }
/** Verbs that change it, in their forms: after them «a», «por», «to» or «as» may bring its new value («cambié la contraseña a perro», «set the password to sunshine»). */
const CHANGE = { test: (w: string) => changesIt(w) && !PREPOSITION.has(w) }
/** Verbs that type a value in: after them «in» brings it («type in hunter2»), it does not say where. */
const TYPES = /^(?:types?|typed|keys?|keyed|punch(?:es|ed)?|fill(?:s|ed)?|put)$/u
/** After a verb that changes it, what may bring its new value (changedTo). */
const CHANGE_TO = wordSet('a al por to into as')
/** Right after the verb that changes it, «como» brings the value too («quedó como perro»); elsewhere it compares («cámbiala como quieras»). */
const CHANGE_IN = wordSet('como')
/** Verbs of becoming: after them «en» brings the value («quedó en 0007», «se convierte en perro»), not a place as after «poner». */
const BECOMES = { test: becomes }
/** Verbs that give a word a password's job before «como», «as» or «de»: «usa perro como contraseña», «el wifi tiene casa1234 como contraseña». */
const assigns = (w: string) => USE.test(w) || CHANGE.test(w) || /^(?:tengo|tiene|tienes|elige|elegi|eligio|choose|chose|pick|picked)$/u.test(w)
/** Standards, encodings and model families named beside a key or a token without being one («WPA2-PSK», «base64», «GPT-4o»). */
const NAMED_THING = /^(?:WPA[23]?(?:-[A-Za-z]+)?|WEP|base(?:16|32|58|64)(?:url)?|(?:ERC|BEP|EIP|AES|SHA|RSA|UTF)-?\d+|MD5|[HRE]S\d{3}|Ed25519|OAuth\d?|JWT|[HT]OTP|(?:gpt|claude|llama|gemini|mistral|qwen|phi|deepseek|grok)-[\d.]+[\w.-]*|o\d(?:-[a-z]+)?|cl@ve)$/i
/** A number with its unit, a rate, a date, a time or a version: «128k», «4096/min», «$0.002/1k», «2026-12-31», «8:39pm», «v1.2.3». */
const MEASURE = /^(?:[$€£]?\d+(?:[.,]\d+)*(?:k|m|b|ms|s|h|min|mins|kb|mb|gb|tb|px|hz|x|%|€|\$|eur|usd|th|st|nd|rd|º)?(?:\/[$€£]?\d*(?:[.,]\d+)?[a-z]{0,8})?|v?\d+(?:\.\d+){1,3}[a-z]?|\d{1,2}[:h.]\d{2}(?::\d{2})?(?:am|pm|h|hs)?|\d{1,4}[-/.](?:\d{1,2}|[a-z]{3,10})[-/.]\d{2,4}(?:T[\d:.]+Z?)?|\d+x\d+)$/i
/** A date or a time of day («23/11/2026», «2025-03-12», «10:15»): when something happened to it. */
const WHEN = /^(?:\d{1,4}[-/.](?:\d{1,2}|[a-z]{3,10})[-/.]\d{2,4}(?:T[\d:.]+Z?)?|\d{1,2}:\d{2}(?::\d{2})?)$/iu
/** A number with its unit or per something: «128k», «120ms», «4096/min», «$50/month». */
const QUANTITY = /^[$€£]?\d+(?:[.,]\d+)*(?:(?:k|m|b|ms|s|h|min|mins|kb|mb|gb|tb|px|hz|x|%|€|\$)(?:\/\S+)?|\/[a-z]+)$/i
/** A mask in place of a value: one sign over and over («****», «••••••», «XXXXXX»). */
const MASK = /^([*•·xX#_.-])\1{2,}$/u
const QUOTES: Record<string, string> = { '"': '"', "'": "'", '«': '»', '“': '”', '‘': '’', '`': '`' }
const WORD_CHAR = /[\p{L}\p{N}]/u

/** A word as the classes read it: lower case, without accents or the punctuation around it. */
function plain(w: string): string {
  let a = 0, b = w.length
  while (a < b && !WORD_CHAR.test(w[a]!)) a++
  while (b > a && !WORD_CHAR.test(w[b - 1]!)) b--
  const s = w.slice(a, b).replace(/’/gu, "'")
  return (/[^\x00-\x7f]/.test(s) ? s.normalize('NFD').replace(/\p{Diacritic}/gu, '') : s).toLowerCase()
}

/** A token without the brackets, quotes and emphasis around it, nor the sentence's punctuation after it. */
function bare(token: string): string {
  let a = 0, b = token.length
  while (a < b && '([{¿¡"\'«“‘`*_'.includes(token[a]!)) a++
  while (b > a && '.,;:!?…)]}»”’\'"`*_'.includes(token[b - 1]!)) b--
  return token.slice(a, b)
}

/** No letter nor digit: a sign («:», «→», «👉», «**:**», «—»). */
const isSign = (t: string) => !WORD_CHAR.test(t)
/** Signs of a sentence, not of a field: «,», «;», «.», «!», brackets and quotes alone. */
const PUNCTUATION = /^[,;.!¡¿()[\]{}"'«»“”‘’`]+$/u
/**
 * A sign written between a label and its value («:», «=», «->», «👉», «·», «...»), never a sentence's comma or full
 * stop, nor a table's «|» (its columns are read by tableValue, a header beside a header is no value).
 */
const separates = (t: string) => isSign(t) && !/^[?¿|]+$/u.test(t) && (!PUNCTUATION.test(t) || /\.{2,}/u.test(t))
/** The token ends a sentence: «.», «!», «?», «…», «;» at its end (after its closing quotes or brackets). */
const endsSentence = (t: string) => /[.!?…;][)\]}»”’'"`*_]*$/u.test(t) && !/\d[.,]\d+$/u.test(t)
/** The token ends a clause: a sentence's end or a comma. */
const endsClause = (t: string) => endsSentence(t) || /,[)\]}»”’'"`*_]*$/u.test(t)

/** A page, a path or a file: what a sentence points to, never a value. */
const pointer = (core: string) => /^(?:[^\]\n]+\]\((?:https?:\/\/|www\.|\/|#|mailto:)|https?:\/\/|www\.|~\/|\.\.?\/|\/[^/\s]+\/|[\w.-]*\.(?:txt|json|env|ya?ml|toml|ini|conf|cfg|csv|md|log|pdf|key|pem|sh|ts|js|py|html?|png|jpe?g|gif|svg|zip|docx?|xlsx?)$|\.(?:env|gitignore|npmrc|ssh)(?:$|[./]))/i.test(core)
/** An e-mail address or a site («ana@example.test», «web2.example.com»): never a key's look. */
const place = (core: string) => /^[^\s@]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}$/u.test(core) || /^(?:[\p{Ll}\p{N}-]+\.)+\p{Ll}{2,}$/u.test(core)

/** An environment variable's name («OPENAI_API_KEY», «AWS_S3_BUCKET»): what a value is kept under, not one. */
const isEnvVar = (core: string) => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(core)

/**
 * Words joined into one by «.» or «_», or three or more by «-», each with its capital («Mar.Abierto-Azul», «Gato_Azul»,
 * «Mar-Abierto-Azul»): built the way a password is, not the way a name or code is written («Jean-Luc», «EE.UU.»,
 * «Node.js», «process.env»). `lower`: lower-case ones joined by «.» or «_» count too («gato.azul»), where a site is not
 * likely (a reply to a card about a password).
 */
function joined(core: string, lower = false): boolean {
  if (core.length < 6 || core.length > 400 || !/^\p{L}+(?:[._-]\p{L}+)+$/u.test(core)) return false
  const parts = core.split(/[._-]/u)
  const capitals = /\p{Ll}/u.test(core) && parts.every((p) => /^\p{Lu}/u.test(p))
  return /[._]/u.test(core) ? capitals || lower : parts.length >= 3 && capitals
}

/**
 * A key's look: an access key's shape, a recovery key in even groups («abcd-efgh-ijkl-mnop»), six characters or more
 * that mix letters with digits or with a password's signs («hunter2», «Gato2024», «Tr0ub4dor&3», «xT7#mQ9p»), or words
 * joined the way a password is («Mar.Abierto-Azul»). Never what a sentence points to, a standard or a model, a variable's
 * name, a date, an amount, a time or a version.
 */
function keyLook(token: string): boolean {
  // «MIN_LENGTH=12»: in an assignment written as one word, what is assigned.
  const assigned = token.indexOf('=')
  const core = bare(assigned > 0 && assigned < token.length - 1 ? token.slice(assigned + 1) : token)
  if (core.length < 6 || core.length > 400) return false
  if (accessKeyShapeIn(core)) return true
  if (pointer(core) || place(core) || NAMED_THING.test(core) || isEnvVar(core) || MEASURE.test(core)) return false
  const groups = core.split('-')
  if (groups.length >= 3 && groups.every((g) => g.length === groups[0]!.length && g.length >= 4 && /^[\p{L}\p{N}]+$/u.test(g))) return true
  return (/\p{L}/u.test(core) && (/\p{N}/u.test(core) || /[!@#$%^&*~]/u.test(core.slice(1)))) || joined(core)
}

/** Signs alone are a value when two different password signs or more are there («!@#$», «€£», «🔥🐶»), or two of one that no mask uses («$$$»); never «...», «¿?», «${{» or a mask. */
function signsValue(t: string): boolean {
  if (/^[.…?¿!¡,;:\-–—]+$/u.test(t)) return false
  const signs = [...t].filter((c) => /[!@#$%^&*~+=?€£¥§¤]/u.test(c) || (c > '\u2000' && /\p{S}/u.test(c)))
  return new Set(signs).size >= 2 || signs.filter((c) => /[!@$%^&~+=?€£¥§¤]/u.test(c)).length >= 2
}

/** A word her sentence starts with: a preposition, a link, a negation, an adverb, a question word, a verb that carries it, a reference to another one, a courtesy («Contraseña, por favor», «password please»). */
const startsSentence = (w: string) => PREPOSITION.has(w) || LINK.has(w) || NEGATION.has(w) || ADVERB.has(w) || QUESTION.has(w) || AUXILIARY.has(w) || REFERENCE.has(w) || REQUEST.has(w)
/** Her requests and thanks, never a password in practice («password please», «la contraseña, gracias»): a greeting or a «sí» may be one («hola»). */
const REQUEST = wordSet('please pls plz porfa porfi plis favor gracias thanks thx')

/** Prepositions that say where it is, whose, what for, how or what it is made of («de Netflix», «para el wifi», «in the vault», «sin espacios»). */
const SAYS_WHERE = wordSet('de del para en con sin por in on at for of with without under by from like inside behind')

/**
 * After such a preposition, past its determiners, what may be said of a password: her Cofre, a login's field, which one,
 * what it is made of or how many, a time, a state, another label, a pointer to another one, an adverb of («en el Cofre», «de siempre», «sin espacios», «with capitals», «on the back of the router»). Anything
 * else opens a phrase («for the win», «under the sea», «with or without you»).
 */
function placeOf(words: string[]): boolean {
  let k = 0
  while (k < words.length && (DEFINITE.has(words[k]!) || POSSESSIVE.has(words[k]!) || INDEFINITE.has(words[k]!) || QUANTIFIER.has(words[k]!))) k++
  const x = words[k] ?? ''
  return !!x && (OURS.has(x) || LOGIN.has(x) || KIND.has(x) || MADE_OF.has(x) || NUMBER_WORD.has(x) || /^\d/u.test(x) || isTimeWord(x) || isState(x) || REFERENCE.has(x) || ADVERB.has(x) || LABEL_ALONE.test(x))
}

/**
 * After «es», a change's «a» or «to», or a verb that puts it to use, the words that say something of it instead of
 * giving it (rule 3): a question word or a pointer to another one; a preposition that says where it is, whose, what for,
 * how or what it is made of, or any before a number («entre 8 y 12»); one adverb or negation alone, or adverbs and
 * negations before what may be said of it (a state, a determiner, a pointer, a number, such a preposition: «muy
 * larga», «not working», «todavía la de antes»); «being». Nothing else there opens her sentence: an order, a clause with
 * a subject and verb of its own, a run of adverbs, or a phrase that opens with another preposition is a value («call me
 * maybe», «we are the champions», «nunca más», «never again», «hasta luego cocodrilo»). After a sign (`sign`) she may
 * write a note of her own, so an auxiliary, a link, a negation and adverbs before her words are hers too («Contraseña:
 * está en la nevera», «Password: not set», «contraseña: luego te la paso»).
 */
function describes(words: string[], sign = false): boolean {
  const [w = '', next = ''] = words
  if (QUESTION.has(w) || REFERENCE.has(w) || /^(?:being|been|siendo|sido)$/u.test(w)) return true
  if (sign && (AUXILIARY.has(w) || LINK.has(w) || NEGATION.has(w))) return true
  // After a sign, an order whose joined pronoun stands for it, or that says where of hers to look, is her note
  // («contraseña: mírala en el Cofre», «búscala», «mira en el Cofre»; not «look at me»).
  if (sign && actsOn(w) && (/(?:la|lo|las|los|sela|selo)$/u.test(w) || (PREPOSITION.has(next) && placeOf(words.slice(2))))) return true
  if (PREPOSITION.has(w)) return (SAYS_WHERE.has(w) && placeOf(words.slice(1))) || /^\d/u.test(next) || NUMBER_WORD.has(next)
  if (ADVERB.has(w) || NEGATION.has(w)) {
    let k = 1
    while (k < words.length && words[k] && (ADVERB.has(words[k]!) || NEGATION.has(words[k]!))) k++
    const x = words[k]
    if (!x) return k === 1
    if (isState(x) || DEFINITE.has(x) || POSSESSIVE.has(x) || REFERENCE.has(x) || SAYS_WHERE.has(x) || /^\d/u.test(x) || NUMBER_WORD.has(x)) return true
    return sign && (PRONOUN.has(x) || startsSentence(x))
  }
  return false
}

/** Two words or more, each with its capital or a digit («Llama Roja», «Vera Wang», «Llama 4»): a name, as a value is written. */
const titled = (run: string[]) => run.length > 1 && run.every((x) => /^[\p{Lu}\p{N}]/u.test(bare(x)))

/** Every word names what a password is made of, or counts it («letras y números», «una mezcla de letras», «a mix of letters and numbers»). */
const madeOf = (words: string[]) => words.some((w) => MADE_OF.has(w)) && words.every((w) => !w || MADE_OF.has(w) || sentenceWord(w) || isState(w) || NUMBER_WORD.has(w) || /^\d+$/u.test(w))

/** A word that may be a value's: none of a sentence's, of a state's, of what a password is made of. */
const valueWord = (w: string | undefined) => !!w && !sentenceWord(w) && !isState(w) && !MADE_OF.has(w)
/** The same, with a letter: a noun or a verb of her phrase («gato», «come»). */
const contentWord = (w: string | undefined) => valueWord(w) && /\p{L}/u.test(w!)

/**
 * After a determiner or a possessive (rule 3): a noun that is the value («la casa azul», «the quick brown fox», «mi gato
 * come pescado»), or her words, which name a kind of thing («un desastre», «a pain to remember»), point to another one
 * («la de siempre», «la misma», «la que te di», «the one I use», «la nueva») or to something of hers («mi cumpleaños»,
 * «mi fecha de nacimiento», «el nombre de mi perro»: a possessive before one noun or nouns joined by «de», or inside).
 * After «la» a verb of hers makes it her pronoun («la olvidé», «la tengo apuntada»).
 */
function pointsElsewhere(words: string[]): boolean {
  if (INDEFINITE.has(words[0]!)) return true
  let k = 0
  while (k < words.length && (DEFINITE.has(words[k]!) || POSSESSIVE.has(words[k]!))) k++
  const n = words[k]
  // «la de siempre», «el del banco», «all of them»: a preposition after a determiner says which; another one opens a phrase («all for one»).
  const which = PREPOSITION.has(n ?? '') ? /^(?:de|del|para|of)$/u.test(n!) : startsSentence(n ?? '')
  // «the old one», «the iPad one»: the one it says, unless a preposition or a link stands before it («all for one»).
  const one = /^ones?$/u.test(words.at(-1) ?? '') && !words.slice(k, -1).some((x) => PREPOSITION.has(x) || LINK.has(x))
  if (!n || n === 'one' || n === 'ones' || one || MEASURE.test(n) || QUANTITY.test(n) || PRONOUN.has(n) || isState(n) || actsOn(n) || which) return true
  if (POSSESSIVE.has(words[0]!)) return words.slice(k).some((x) => /['’]s$/u.test(x)) || !(contentWord(words[k + 1]) && (contentWord(words[k + 2]) || k + 2 >= words.length))
  // «el nombre de mi perro», «the name of my first pet»: something of hers, too; «el token SSH», another credential.
  if (words.slice(k).some((x) => POSSESSIVE.has(x) || LABEL_ALONE.test(x))) return true
  return madeOf(words.slice(k))
}

/**
 * Words where a value goes that say something of it instead of giving it (rule 3): her sentence, a kind of thing, a
 * pointer to another one or to something of hers, its state, what it is made of, a quantity, a mask, a standard, a page,
 * or code that names one («process.env.PASSWORD», «${API_KEY}», «bcrypt(password)»).
 */
function says(run: string[], where: Where = 'sign'): boolean {
  const first = run[0]!, core = bare(first), w = plain(first)
  if (!w) return !signsValue(core || first)
  if (MASK.test(core) || QUANTITY.test(core) || NAMED_THING.test(core) || pointer(core)) return true
  if (/[()[\]{}<>$=]/u.test(core) || (core.search(IN_CODE) >= 0 && !LABEL_ALONE.test(core))) return true
  const words = run.map(plain)
  const next = words[1] ?? ''
  // Where only what is said of it can stand (after «es», a change's «a» or «to», a verb that uses it), not where she
  // may write anything (after a sign, as a field).
  const predicate = where === 'copula' || where === 'use'
  // A name with its capitals is a value («Contraseña: Llama Roja», «Password: Vera Wang»), unless it opens like her sentence.
  if (titled(run) && !sentenceWord(w) && !isState(w)) return false
  // A number before what a password is made of, or before «veces», counts it: «8 caracteres», «tres veces más larga»;
  // before any other word it opens a phrase («dos gatos y un perro»).
  if (next && (/^\d+(?:[.,]\d+)?$/u.test(core) || NUMBER_WORD.has(w)) && (MADE_OF.has(next) || /^(?:vez|veces|times)$/u.test(next))) return true
  // «a la playa»: before a determiner «a» is the Spanish preposition, not the English article.
  if (DEFINITE.has(w) || (INDEFINITE.has(w) && !(w === 'a' && (DEFINITE.has(next) || POSSESSIVE.has(next)))) || POSSESSIVE.has(w)) return pointsElsewhere(words)
  // A pronoun opens a phrase («te quiero», «i love you», «we are the champions»); before another pronoun, a determiner
  // or a state it is hers («te la digo», «it is in the vault» after a sign).
  if (PRONOUN.has(w)) return !next || PRONOUN.has(next) || DEFINITE.has(next) || isState(next) || (!predicate && startsSentence(next))
  if (predicate ? describes(words) : where === 'sign' ? describes(words, true) : startsSentence(w)) return true
  // A state says something of it alone or before more of her sentence («incorrecta», «expired yesterday», «is getting
  // rejected again»); before a word of a value it starts a phrase («correct horse battery staple»).
  if (isState(w) && (!next || !valueWord(next))) return true
  return madeOf(words)
}

/** Words in quotes where a value goes, without them («"perro azul"» → perro azul), when the quotes open on a word and close within the run; else null. */
function quotedWords(run: string[]): string[] | null {
  const close = QUOTES[run[0]![0]!]
  if (!close || !WORD_CHAR.test(run[0]![1] ?? '')) return null
  for (let n = 0; n < run.length; n++) {
    if (run[n]!.replace(/[.,;:!?…)\]]+$/u, '').endsWith(close) && (n > 0 || run[0]!.length > 2)) {
      const words = run.slice(0, n + 1)
      words[0] = words[0]!.slice(1)
      words[n] = words[n]!.replace(/[.,;:!?…)\]]+$/u, '').slice(0, -1)
      return words
    }
  }
  return null
}

/** How much a label takes: any value («plain»), a key's look or a number («number»), or only a key's look («key»). */
type Takes = 'plain' | 'number' | 'key'

interface Tok {
  /** As written. */
  text: string
  /** Line breaks between it and the token before. */
  lines: number
  /** The label it is, as the classes read it («contrasena», «api key»), or empty. */
  label: string
  /** Its sentence: a full stop, a question or a line break starts the next one. */
  sentence: number
  /** Written against the token before, with no space between («contraseña:» → «:»). */
  glued: boolean
  /** Joined to the label before it by «_» or «-» («password_min_length», «contraseña-wifi»). */
  joined: boolean
  /** The word as the classes read it (plain), once. */
  w: string
}

/**
 * The text as tokens, runs of non-spaces, with each label a token of its own and the sign written against it after
 * it («contraseña:Gato2024» → «contraseña», «:», «Gato2024»; «DB_PASSWORD=x» → «DB_», «PASSWORD», «=», «x»).
 */
function tokenize(s: string, labels = labelsIn(s)): Tok[] {
  const out: Tok[] = []
  let li = 0, pos = 0, sentence = 0, lines = 0, glued = false, joined = false
  const push = (from: number, to: number, label: string) => {
    if (to <= from) return
    const last = out[out.length - 1]
    if (last && (lines > 0 || endsSentence(last.text))) sentence++
    const text = s.slice(from, to)
    out.push({ text, lines, label, sentence, glued, joined, w: plain(text) })
    lines = 0
    glued = true
    joined = false
  }
  for (const m of s.matchAll(/\S+/gu)) {
    let b = m.index + m[0].length
    if (b <= pos) continue
    for (let k = pos; k < m.index; k++) if (s.charCodeAt(k) === 10) lines++
    let from = Math.max(m.index, pos)
    glued = from > m.index
    while (li < labels.length && labels[li]!.index < b) {
      const l = labels[li++]!
      if (l.index < from) continue
      const end = l.index + l.text.length
      push(from, l.index, '')
      push(l.index, end, labelName(l.text))
      from = end
      if (end > b) b = end + (/^\S{0,400}/u.exec(s.slice(end, end + 400))?.[0].length ?? 0)
      // What is written against it: «'s», a joiner («clave-wifi», «contraseña_x») or a sign that separates.
      const rest = s.slice(from, Math.min(b, from + 24))
      if (/^[-_](?=[\p{L}\p{N}])/u.test(rest)) { from++; joined = true; continue }
      const sign = /^['’]s(?![\p{L}\p{N}])/u.exec(rest)?.[0] ?? /^[^\p{L}\p{N}]+/u.exec(rest)?.[0] ?? ''
      push(from, from + sign.length, '')
      from += sign.length
    }
    push(from, b, '')
    pos = b
  }
  return out
}

/** The words of a value from token `k` on: its clause, at most `max` words, on the line where it starts («ana@example.test, perro» together). */
function runFrom(t: Tok[], k: number, max = 6): string[] {
  const out: string[] = []
  for (let glued = 0; k < t.length && out.length < max; k++) {
    const tk = t[k]!
    // A word written against the one before is the same word («process.env.DB_» and «PASSWORD»); a few pieces at most,
    // so a token cut by many labels («contraseña:contraseña:…») is not read whole again for each of them.
    if (out.length && tk.glued) { if (++glued > 8) break; out[out.length - 1] += tk.text; if (endsClause(tk.text)) break; continue }
    if (out.length && (tk.lines > 0 || (COORDINATE.has(tk.w) && !isSign(t[k - 1]!.text) && !/@/u.test(t[k - 1]!.text)))) break
    out.push(tk.text)
    if (endsClause(tk.text) && !(out.length === 1 && /@/u.test(tk.text))) break
  }
  return out
}

/**
 * Where a run of words stands: after a sign («:», «=», «→», a table's cell under its label), after «es» or «is» or
 * answering a question, after a verb that uses it, before the label, or as a field (no separator stands before them).
 */
type Where = 'sign' | 'copula' | 'before' | 'field' | 'use'

/**
 * A run of words where a value goes, for a label that takes `takes`: a value (true), or her words about it (rule 3).
 * `user`: the label goes with a user's field («Usuario y contraseña: ana@example.test Gato2024»), so an address first
 * is the user and the value is what follows it. Quoted words after a sign are its value whatever they say («password:
 * "see you soon"»), elsewhere unless they quote its state («"demasiado corta"», «"no es válida"»). As a field, only
 * words that are none of a sentence's are a value («contraseña perro», not «contraseña no funciona»). After a verb that
 * uses it, the words up to her next preposition or link, read as after «es» («usa la contraseña perro para entrar»,
 * «save my password llama in the vault», «use the password the red fox jumps»).
 */
function valueIn(run: string[], takes: Takes, user = false, where: Where = 'sign'): boolean {
  if (user && run.length && /@/u.test(run[0]!) && place(bare(run[0]!))) run = run.slice(1).filter((w) => !/^(?:[/;,|·-]+|y|and)$/iu.test(w))
  if (where === 'use') {
    const cut = run.findIndex((t, n) => n > 0 && (PREPOSITION.has(plain(t)) || LINK.has(plain(t))) && !DEFINITE.has(plain(t)) && !INDEFINITE.has(plain(t)))
    if (cut > 0) run = run.slice(0, cut)
  }
  if (!run.length) return false
  if (takes !== 'plain') {
    if (run.some(keyLook)) return true
    return takes === 'number' && /^\d+(?:[./-]\d+)*$/u.test(bare(run[0]!)) && (run.length === 1 || endsClause(run[0]!) || isSign(run[1]!))
  }
  const quoted = where !== 'field' ? quotedWords(run) : null
  // Quoted after «es» it is a value unless it quotes what a page says of it, every word a state or a word of a sentence
  // («"incorrecta"», «"no es válida"», «"must contain a number"»; not «"the best day"»).
  const quotesState = (words: string[]) => words.some((t) => isState(plain(t))) && words.every((t) => { const p = plain(t); return !p || sentenceWord(p) || isState(p) || MADE_OF.has(p) || actsOn(p) })
  if (quoted) return where === 'sign' ? quoted.some((t) => !!plain(t) || signsValue(bare(t))) : !quotesState(quoted) && quoted.some((t) => !!plain(t))
  // After a verb that puts it to use, a preposition right after the label says where or how («entra con la contraseña
  // desde el móvil», «add my password to the vault»).
  if (where === 'use' && PREPOSITION.has(plain(run[0]!)) && !(plain(run[0]!) === 'a' && !DEFINITE.has(plain(run[1] ?? '')) && !POSSESSIVE.has(plain(run[1] ?? '')))) return false
  const whole = run.every((t, n) => (valueWord(plain(t)) || isState(plain(t)) || DEFINITE.has(plain(t)) || !plain(t)) && !(n + 1 < run.length && /^\d+$/u.test(bare(t)) && /^\p{L}/u.test(plain(run[n + 1]!))))
  if (where === 'field') return !says(run, where) && whole && run.every((t) => !DEFINITE.has(plain(t)))
  // Before the label, a value with no question or link of a sentence in it («¿Sabes cuál es mi contraseña?» is hers).
  if (where === 'before') return !says(run, where) && run.every((t) => { const p = plain(t); return !QUESTION.has(p) && !(LINK.has(p) && !COORDINATE.has(p)) })
  return !says(run, where)
}

/** The token is «es», «is», «'s», «(es», «es:» or «that's»: what joins a label and its value. */
function copula(text: string): boolean {
  if (/^(?:it|that|this)?['’]s[:.…,]*$/iu.test(text)) return true
  const core = text.replace(/^[(¿¡"'«“]+/u, '').replace(/[:.…,]+$/u, '')
  return COPULA.has(core.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase())
}

/**
 * Right before the «es» at `j`, a subject of its own: a noun with its determiner or a name, after a comma or a link
 * («…, el usuario es ana», «…y el problema es grave», «…si el modelo es…», «…porque Leo es…»). Not while her words
 * still tell which label it is, where «y» joins two of them («la contraseña del banco y el correo es…»).
 */
function ownSubject(t: Tok[], j: number, predicate: boolean): boolean {
  const k = j - 1
  if (k < 1 || endsClause(t[k]!.text) || isSign(t[k]!.text)) return false
  const noun = t[k]!.w
  if (!noun || sentenceWord(noun) || isState(noun) || t[k]!.label) return false
  const boundary = (b: number) => b >= 0 && (endsClause(t[b]!.text) || PUNCTUATION.test(t[b]!.text) || ((SUBORDINATE.has(t[b]!.w) || COORDINATE.has(t[b]!.w)) && (predicate || !COORDINATE.has(t[b]!.w))))
  const d = t[k - 1]!.w
  if ((DEFINITE.has(d) || POSSESSIVE.has(d) || INDEFINITE.has(d)) && boundary(k - 2)) return true
  return /^\p{Lu}/u.test(t[k]!.text) && boundary(k - 1)
}

/**
 * From the label at `i` on to the end of its sentence or the next label (rule 2): the value its sign, its «es» or a
 * change's «a», «por» or «to» brings, past what tells which one and her asides («del wifi», «, por cierto,», «que me dio
 * Leo»). An «es» whose subject is another's is passed by; one in an aside («, que es la de siempre,») may say something
 * of it, and the label's own may still follow. `changing`: a verb that changes it acts on it right before it;
 * `setting`: that verb is «set».
 */
function valueAfter(t: Tok[], i: number, takes: Takes, user: boolean, changing: boolean, setting = false): boolean {
  let relative = false, predicate = false, change = changing, changedAt = -2
  for (let j = i + 1; j < t.length; j++) {
    const tk = t[j]!, w = tk.w
    if (tk.lines > 0) return heading(t, i, j) && valueIn(signRun(t, j), takes, user, 'copula')
    if (tk.label) return false
    if (separates(tk.text)) return valueIn(signRun(t, j + 1), takes, user)
    if (/^[?¿]+$/u.test(tk.text)) return answered(t, i, j, takes, user)
    if (copula(tk.text)) {
      if (ownSubject(t, j, predicate)) { predicate = true; continue }
      if (copulaValue(t, j, takes, user)) return true
      // «was changed to», «fue cambiada a»: the change brings it.
      if (j + 1 < t.length && CHANGE.test(t[j + 1]!.w)) continue
      if (!relative) return false
      relative = false
      continue
    }
    const becomes = w === 'en' && j > 0 && BECOMES.test(t[j - 1]!.w)
    // «with a stronger one», «for a longer one»: after another preposition «a» is the English article.
    const article = w === 'a' && PREPOSITION.has(t[j - 1]!.w)
    if ((change && CHANGE_TO.has(w) && !article) || (changedAt === j - 1 && CHANGE_IN.has(w)) || becomes) {
      if (changedTo(t, j, takes, user, setting)) return true
      // A change brings one value, what its first «a», «to» or «as» says: «to a longer one» is not read again from its «a».
      change = false
    }
    // «For the gym password use blueberry»: a verb that puts it to use, right after what tells which one. Not when the
    // label is what the verb uses («Con la API key prueba estos modelos»): then the verb's words are what it is used on.
    if (USE.test(w) && j - i <= 8 && qualifiers(t, i + 1, j) && !instrument(t, i) && valueIn(runFrom(t, j + 1), takes, user, 'use')) return true
    if (isSign(tk.text)) {
      if (endsSentence(tk.text)) return false
      if (endsClause(tk.text)) change = false
      continue
    }
    // A separator written against a word of hers: «nueva:», «wifi:casa1234», «(wifi)=casa1234».
    const sep = /[:=](?!\/\/)/u.exec(tk.text)
    if (sep && !/^\d{1,2}:\d{2}/u.test(tk.text)) {
      const after = tk.text.slice(sep.index + 1).replace(/^[:=\s]+/u, '')
      const run = after ? [after, ...runFrom(t, j + 1, 5)] : signRun(t, j + 1)
      // «Contraseña cambiada: 23/11/2026», «Password last changed: 2025-03-12»: a date after a word of hers says when.
      return !(run.length === 1 && WHEN.test(bare(run[0]!))) && valueIn(run, takes, user)
    }
    // «…del wifi...», «…nueva…»: dots written against a word of hers.
    if (/(?:\.{2,}|…)$/u.test(tk.text)) return valueIn(signRun(t, j + 1), takes, user)
    if (/\?[)\]}»”’'"`*_]*$/u.test(tk.text)) return answered(t, i, j, takes, user)
    if (endsSentence(tk.text)) return false
    if (LINK.has(w) && !COORDINATE.has(w)) relative = true
    if (COORDINATE.has(w) || SUBORDINATE.has(w) || endsClause(tk.text)) change = false
    if (CHANGE.test(w)) { change = true; changedAt = j }
    if (NEGATION.has(w) || AUXILIARY.has(w) || PRONOUN.has(w) || (contentWord(w) && /^\p{Ll}/u.test(bare(tk.text)) && !KIND.has(w) && !PREPOSITION.has(t[j - 1]!.w) && !DEFINITE.has(t[j - 1]!.w))) predicate = true
  }
  return false
}

/**
 * What a change's «a», «por», «to» or «as» at `j` brings (rule 2): its new value («cambié la contraseña a perro», «cámbiala
 * por girasol», «set the password to sunshine», «set it as sunshine»), in quotes whatever it says. Not whom or when it
 * was changed for, which Spanish says with a determiner, a place in a row or a «… de» after its «a» («le cambié la
 * contraseña a la cuenta de Netflix», «al router», «a las nueve», «a primera hora»); nor what for, a verb with more after
 * it or «be» («to expire every 90 days», «a caducar cada mes», «to be safe»); nor «as» after any verb but «set» («as a
 * precaution»). What «por» brings is read like what «es» brings, so «por una más segura» says what it is like.
 */
function changedTo(t: Tok[], j: number, takes: Takes, user: boolean, setting: boolean): boolean {
  const w = t[j]!.w
  if (w === 'al' || (w === 'as' && !setting)) return false
  const run = runFrom(t, j + 1)
  if (!run.length) return false
  const first = plain(run[0]!), second = run.length > 1 && !endsClause(run[0]!) ? plain(run[1]!) : ''
  if (!quotedWords(run)) {
    if (w === 'a' && (DEFINITE.has(first) || POSSESSIVE.has(first) || INDEFINITE.has(first) || ORDINAL.test(first) || second === 'de' || second === 'del')) return false
    // «por si acaso», «por qué», «porque»: her reason, a clause of its own.
    if (w === 'por' && (LINK.has(first) || QUESTION.has(first))) return false
    if ((w === 'to' || w === 'into') && (AUXILIARY.has(first) || (contentWord(first) && (DEFINITE.has(second) || POSSESSIVE.has(second) || PRONOUN.has(second) || PREPOSITION.has(second) || REFERENCE.has(second))))) return false
    // «puse la contraseña a caducar cada 90 días», «set the PIN to expire monthly», «to never expire»: what for, a verb that acts on it.
    const verb = run.map(plain).find((x) => !ADVERB.has(x) && !NEGATION.has(x)) ?? ''
    if (run.length > 1 && actsOn(verb) && !AUXILIARY.has(verb) && ((w === 'a' && /(?:ar|er|ir)$/u.test(verb)) || (w === 'to' && /^[a-z']+$/u.test(verb) && !/(?:ar|er|ir)$/u.test(verb)))) return false
  }
  return valueIn(run, takes, user, 'copula')
}

/** After «es» at `j`: its value; or, when what follows only says which one («es la siguiente:», «is the following:»), the value after that «:». */
function copulaValue(t: Tok[], j: number, takes: Takes, user: boolean): boolean {
  if (valueIn(copulaRun(t, t[j]!.text, j), takes, user, /[:.…]$/u.test(t[j]!.text) ? 'sign' : 'copula')) return true
  for (let k = j + 1, n = 0; k < t.length && n < 4 && t[k]!.lines === 0; k++, n++) {
    if (separates(t[k]!.text) || /:$/u.test(t[k]!.text)) return valueIn(signRun(t, k + 1), takes, user)
    if (endsClause(t[k]!.text)) return false
  }
  return false
}

/** The words after a sign: on its line, or alone on the next ones past a fence, a bullet or a blank line («Contraseña:\n\n```\nperro»). */
function signRun(t: Tok[], k: number): string[] {
  while (k < t.length && separates(t[k]!.text) && !signsValue(t[k]!.text) && t[k]!.lines === 0) k++
  // «${API_KEY}», «{{ secrets.PASSWORD }}», «<tu token>»: a placeholder, not a value.
  if (k > 0 && /[{<]$/u.test(t[k - 1]!.text)) return []
  if (k < t.length && t[k]!.lines > 0) {
    if (t[k]!.lines > 3) return []
    for (let n = 0; n < 3 && k < t.length && (/^(?:`{3,}|~{3,})[\w-]*$/u.test(t[k]!.text) || /^[-*•>]$/u.test(t[k]!.text)); n++) k++
    if (k + 1 < t.length && /^\d+[.)]$/u.test(t[k]!.text) && t[k + 1]!.lines === 0) return []
  }
  return k < t.length ? runFrom(t, k) : []
}

/** The words after «es»: past «todavía», «still» or a sign («es: perro», «is still sunshine»), or on the next line («es\nperro»). */
function copulaRun(t: Tok[], text: string, j: number): string[] {
  let k = j + 1
  if (/[:.…]$/u.test(text)) return signRun(t, k)
  while (k < t.length && t[k]!.lines === 0 && (BETWEEN.has(t[k]!.w) || (separates(t[k]!.text) && !signsValue(t[k]!.text)))) k++
  return signRun(t, k)
}

/** The answer after a question that is only its label («¿La contraseña? Gato2024», «Mi contraseña? Es perro»). */
function answerRun(t: Tok[], k: number): string[] {
  if (k < t.length && copula(t[k]!.text)) return copulaRun(t, t[k]!.text, k)
  return k < t.length && t[k]!.lines <= 1 ? runFrom(t, k) : []
}

/**
 * The answer to a question that ends with the label. One that says «es» or «it is» gives its value, whatever words open
 * the question («Remember the Wi-Fi password? It is blueberry», «¿Sabes cuál es mi contraseña? Es perro»). After a
 * question that is only the label, with what tells which one, any answer does («¿La contraseña? Gato2024», «My Netflix
 * password? sunshine»), not after one with a verb of its own («¿Tienes mi contraseña? Responde», «¿Cuál es la
 * contraseña del wifi? La necesito para la tele»).
 */
function answered(t: Tok[], i: number, q: number, takes: Takes, user: boolean): boolean {
  // The question ends with the label: only what tells which one between it and its «?» («¿La clave del wifi?»), not a
  // verb or more of her sentence («¿Mi contraseña distingue mayúsculas?», «Did you change my password yesterday?»).
  if (q - i > 6 || !qualifiers(t, i + 1, isSign(t[q]!.text) ? q : q + 1)) return false
  // «It is», «es», «that's»: the answer says it, whatever words open the question.
  let c = q + 1
  if (c + 1 < t.length && /^(?:it|that|this|esa|eso|esta|esto)$/u.test(t[c]!.w) && t[c + 1]!.lines === 0) c++
  if (c < t.length && t[c]!.lines <= 1 && copula(t[c]!.text)) return valueIn(copulaRun(t, t[c]!.text, c), takes, user, 'copula')
  // At most three words before the label: read back no further, so a long sentence is not read again for each label.
  let k = i
  while (k > 0 && i - k <= 3 && t[k - 1]!.sentence === t[i]!.sentence) k--
  if (i - k > 3) return false
  const before = t.slice(k, i)
  // «My Netflix password?», «My email password?»: after a determiner, a name or a noun before it tells which one; the
  // capital of the sentence's first word does not («¿Tienes mi contraseña?»).
  const bareOne = before.every((tk, n) => {
    const w = tk.w
    return !w || DEFINITE.has(w) || POSSESSIVE.has(w) || KIND.has(w) || (n > 0 && (/^\p{Lu}/u.test(bare(tk.text)) || (contentWord(w) && !keyLook(tk.text))))
  })
  return bareOne && valueIn(answerRun(t, q + 1), takes, user, q + 1 < t.length && copula(t[q + 1]!.text) ? 'copula' : 'sign')
}

/** «con» or «with» opens the phrase of the label at `i` («Con la API key…», «with my Wi-Fi password…»): it is what something is done with. */
function instrument(t: Tok[], i: number): boolean {
  for (let k = i - 1; k >= 0 && i - k <= 4 && t[k + 1]!.lines === 0 && !endsClause(t[k]!.text); k--) {
    const w = t[k]!.w
    if (w === 'con' || w === 'with') return true
    if (!(DEFINITE.has(w) || POSSESSIVE.has(w) || INDEFINITE.has(w) || (contentWord(w) && !sentenceWord(w)))) return false
  }
  return false
}

/** The label at `i` is its line's heading: only «la», «mi», «###», «**» or what tells which one before it («my phone PIN»), only what tells which one after it, up to `end`. */
function heading(t: Tok[], i: number, end: number): boolean {
  let k = i
  while (k > 0 && t[k]!.lines === 0) {
    k--
    const w = t[k]!.w
    if (i - k > 3 || !(isSign(t[k]!.text) || sentenceWord(w) || KIND.has(w) || (i - k < 3 && contentWord(w) && !keyLook(t[k]!.text)))) return false
  }
  return qualifiers(t, i + 1, end)
}

/** Tokens `from` to `end` only tell which one a label is: «del wifi», «de la app del banco», «nueva», «wifi», «Netflix». */
function qualifiers(t: Tok[], from: number, end: number): boolean {
  for (let k = from; k < end; k++) {
    const w = t[k]!.w
    if (w === 'de' || w === 'del' || w === 'para' || w === 'for' || w === 'of') {
      let determined = false
      while (k + 1 < end && sentenceWord(t[k + 1]!.w)) { k++; determined ||= DEFINITE.has(t[k]!.w) || POSSESSIVE.has(t[k]!.w) }
      k++
      // «for my work laptop»: in English the words that tell which one stand before the noun.
      while (determined && (w === 'for' || w === 'of') && k + 1 < end && contentWord(t[k + 1]!.w)) k++
      continue
    }
    if (!(isSign(t[k]!.text) || KIND.has(w) || isState(w) || /^\p{Lu}/u.test(t[k]!.text))) return false
  }
  return true
}

/**
 * Past «de …», its kind and its state, the words right after a label (rule 2): as a field, its value when they are none
 * of a sentence's («contraseña del wifi perro»; none in «Token de GitHub caducado» or «Contraseña Netflix no funciona»);
 * after a verb that uses, keeps or hands it over, a value as after «es» («usa la contraseña de Netflix perro para entrar»,
 * «use the password the red fox jumps»).
 */
function fieldValue(t: Tok[], i: number, takes: Takes, where: 'field' | 'use'): boolean {
  let k = i + 1
  for (let n = 0; k < t.length && n < 8 && t[k]!.lines === 0; n++) {
    const w = t[k]!.w
    if (k > i + 1 && endsClause(t[k - 1]!.text)) return false
    if (PUNCTUATION.test(t[k]!.text)) { k++; continue }
    if (w === 'de' || w === 'del' || w === 'para' || w === 'for' || w === 'of') {
      k++
      // «password for user ana», «contraseña del usuario ana»: a field of hers and its value say whose.
      if (k + 1 < t.length && t[k + 1]!.lines === 0 && FIELD.has(t[k]!.w)) { k += 2; continue }
      let determined = false
      while (k < t.length && t[k]!.lines === 0 && sentenceWord(t[k]!.w) && !endsClause(t[k]!.text)) { determined ||= DEFINITE.has(t[k]!.w) || POSSESSIVE.has(t[k]!.w); k++ }
      if (k < t.length && endsClause(t[k]!.text)) return false
      k++
      // English puts the words that tell which one before its noun («for the shared drive»); Spanish after it, where its
      // states are read anyway («de la unidad compartida»): «de Netflix», «del wifi» take one word.
      while (determined && (w === 'for' || w === 'of') && k < t.length && t[k]!.lines === 0 && contentWord(t[k]!.w) && !t[k]!.label && !keyLook(t[k]!.text) && !endsClause(t[k - 1]!.text)) k++
      continue
    }
    if (KIND.has(w) || (w && isState(w) && !keyLook(t[k]!.text))) { if (endsClause(t[k]!.text)) return false; k++; continue }
    break
  }
  if (k >= t.length || t[k]!.lines > 0 || (k > i + 1 && endsClause(t[k - 1]!.text))) return false
  // «Password expires: 2026-12-31», «Contraseña Netflix: perro»: the field's name goes on to its sign, the value after it.
  const named = /^[\p{L}\p{N}][^:=]*[:=]$/u.test(t[k]!.text)
  const run = named ? signRun(t, k + 1) : runFrom(t, k)
  if (named && run.length === 1 && WHEN.test(bare(run[0]!))) return false
  // «Contraseña cambiada: 23/11/2026», «Password last changed: 2025-03-12»: after a state, a date or a time says when.
  if (k > i + 1 && run.length === 1 && WHEN.test(bare(run[0]!))) return false
  return valueIn(run, takes, false, where)
}

/**
 * Right before the label at `i`, past «mi», «la nueva», «the wifi»: «perro es mi contraseña», «perro: mi contraseña»,
 * «girasol (mi contraseña)», «usa perro como contraseña», «use sunshine as my password». A capital word that opens
 * the text or a line before «:» is a heading («Atención: mi contraseña»), and before «,» whom she addresses («Faro, mi
 * contraseña…»): not a value.
 */
function valueBefore(t: Tok[], i: number, take: Takes, keep: boolean): boolean {
  let p = i - 1, paren = false, determined = false
  for (let n = 0; p >= 0 && n < 3; n++) {
    const tk = t[p]!, w = tk.w
    if (t[p + 1]!.lines > 0 || endsClause(tk.text) || copula(tk.text) || separates(tk.text) || /^(?:como|as|de)$/u.test(w) || tk.label || keyLook(tk.text) || FIELD.has(w) || (LINK.has(w) && !QUESTION.has(w))) break
    if (tk.text.startsWith('(')) { paren = true; p--; break }
    // «mi», «la nueva», and between the determiner and the label a noun that tells which one («the card PIN», «my bank password»).
    if (!(sentenceWord(w) || KIND.has(w) || isState(w) || (!determined && contentWord(w) && /^[\p{L}\p{N}'’-]+$/u.test(tk.text)))) break
    determined ||= DEFINITE.has(w) || POSSESSIVE.has(w) || INDEFINITE.has(w)
    p--
  }
  if (p < 0 || t[p + 1]!.lines > 0) return false
  const link = t[p]!.text, w = plain(link)
  // «perro, esa es mi contraseña», «Mandarina. Esa es la contraseña del wifi.», «Walnut. That's the guest password»: what
  // «esa» or «that» points back to, before its comma or in the sentence before (not a word of courtesy: «Gracias. Esa es…»).
  const back = (end: number) => {
    const run = clauseBack(t, end, 6)
    return run.length > 0 && !(endsSentence(t[end]!.text) && run.length === 1 && COURTESY.has(plain(run[0]!))) && valueIn(run, take, false, 'before')
  }
  if (/^(?:it|that|this)['’]s$/iu.test(link)) return p > 0 && /[,.!]$/u.test(t[p - 1]!.text) && back(p - 1)
  if (copula(link)) {
    // «Hey, is my password safe?» asks.
    const those = p >= 2 && /^(?:esa|ese|esta|este|eso|esto|that|this)$/u.test(t[p - 1]!.w) && /[,.!]$/u.test(t[p - 2]!.text)
    const end = those ? p - 2 : p - 1
    return end >= 0 && (those || !endsClause(t[end]!.text)) && !/:$/u.test(t[end]!.text) && back(end)
  }
  if (w === 'como' || w === 'as' || w === 'de') {
    const run: string[] = []
    let k = p - 1
    for (; k >= 0 && run.length < 3 && t[k + 1]!.lines === 0; k--) {
      const x = t[k]!.w
      if (!x || t[k]!.label || sentenceWord(x) || assigns(x) || x === 'cofre' || x === 'vault' || endsClause(t[k]!.text)) break
      run.unshift(t[k]!.text)
    }
    return run.length > 0 && (keep || (k >= 0 && assigns(t[k]!.w))) && valueIn(run, take, false, 'before')
  }
  if (!labelEndsClause(t, i, /:$/u.test(link)) || (paren && i + 1 < t.length && separates(t[i + 1]!.text))) return false
  const own = !isSign(link) && /[:=→,-]$/u.test(link)
  if (!paren && !own && !separates(link)) return false
  const run = clauseBack(t, own || paren ? p : p - 1, 6)
  // Words before a sign that name another field head it («Login failed: wrong password», «Usuario: …»): no value.
  if (!run.length || run.some((x) => FIELD.has(plain(x)))) return false
  const first = (own || paren ? p : p - 1) - run.length + 1
  if (/[:,]$/u.test(link) && run.length === 1 && (first === 0 || t[first]!.lines > 0) && /^\p{Lu}/u.test(run[0]!)) return false
  if (own) run[run.length - 1] = run[run.length - 1]!.replace(/[:=→,-]+$/u, '')
  return valueIn(run, take, false, 'before')
}

/** The tokens of the clause that ends at `end`, at most `max`, when they reach its start (the text's, a line's, after a sign, a comma or a «…:»); else none. */
function clauseBack(t: Tok[], end: number, max = 4): string[] {
  const out: string[] = []
  let k = end
  for (; k >= 0 && out.length < max; k--) {
    const tk = t[k]!
    if (separates(tk.text) || (k < end && (endsClause(tk.text) || /:$/u.test(tk.text)))) return out
    if (tk.label) return []
    out.unshift(tk.text)
    if (tk.lines > 0) return out
  }
  return k < 0 || endsClause(t[k]!.text) || separates(t[k]!.text) || /:$/u.test(t[k]!.text) ? out : []
}

/**
 * After the label at `i` comes only what tells which one it is, then the end of its clause: «perro: mi contraseña del
 * wifi», «girasol (mi contraseña)». `sentence`: the end of its sentence or line, not a comma («Quick one: my phone PIN
 * expired, I need a new one» is a lead-in, not a value before the label).
 */
function labelEndsClause(t: Tok[], i: number, sentence = false): boolean {
  const ends = (text: string) => (sentence ? endsSentence(text) : endsClause(text))
  for (let k = i + 1, n = 0; n < 5; k++, n++) {
    if (k >= t.length || t[k]!.lines > 0) return true
    const text = t[k]!.text, w = plain(text)
    if (/\)[)\]}»”’'"`*_]*$/u.test(text) || /^\)/u.test(text)) return !/[\p{L}\p{N}]/u.test(text.slice(text.lastIndexOf(')') + 1)) && (k + 1 >= t.length || t[k + 1]!.lines > 0 || endsClause(text) || separates(t[k + 1]!.text)) && (/^\)/u.test(text) || qualifiers(t, k, k + 1))
    if (separates(text) || (PUNCTUATION.test(text) && ends(text))) return true
    if (w === 'de' || w === 'del' || w === 'for' || w === 'of') {
      while (k + 1 < t.length && t[k + 1]!.lines === 0 && (DEFINITE.has(t[k + 1]!.w) || POSSESSIVE.has(t[k + 1]!.w))) { k++; n++ }
      k++; n++
      if (k < t.length && ends(t[k]!.text)) return true
      continue
    }
    if (!(KIND.has(w) || isState(w) || /^\p{Lu}/u.test(text))) return false
    if (ends(text)) return true
  }
  return false
}

/** Her clause names a user beside the label («Usuario y contraseña:», «mi correo y contraseña», «El email de la API key es …»), or the line before is the user's. */
function userBeside(t: Tok[], i: number): boolean {
  let k = i - 1
  for (let n = 0; k >= 0 && n < 6 && t[k]!.sentence === t[i]!.sentence; k--, n++) if (FIELD.has(t[k]!.w)) return true
  // A list of fields: the line before starts with one («usuario: ana\nclave: perro»).
  if (k >= 0 && t[k + 1]!.lines > 0) {
    let start = k
    for (let n = 0; start > 0 && n < 8 && t[start]!.lines === 0; n++) start--
    if (t[start]!.lines > 0 || start === 0) if (FIELD.has(t[start]!.w)) return true
  }
  return i + 2 < t.length && COORDINATE.has(t[i + 1]!.w) && FIELD.has(t[i + 2]!.w)
}

/** Prepositions of origin or of whose, that make what follows a thing's name («desde Windows11», «de Netflix2», «from iOS18»). */
const PLACING = wordSet('desde de del para hacia from of for via')

/**
 * A key's look at `k` is a thing's name, not a value (rule 1), when a preposition of origin or of whose stands right
 * before it («desde Windows11», «de Netflix2») or a determiner opens its name, right before it or before up to three
 * words of that name, at its clause's start or after a preposition («el iPhone15», «con el MacBookAir2020», «on my
 * Pixel8a»; not «de la oficina Gato2024», a field's). «en», «on», «at» or «a» alone place nothing: a value is set at
 * them («sigue en M4ripos4!», «cámbiala a Gato2024»).
 */
function placed(t: Tok[], k: number): boolean {
  if (k === 0 || t[k]!.lines > 0) return false
  if (PLACING.has(t[k - 1]!.w)) return true
  for (let j = k - 1, n = 0; j >= 0 && n <= 3 && t[j + 1]!.lines === 0; j--, n++) {
    const w = t[j]!.w
    if (DEFINITE.has(w) || POSSESSIVE.has(w) || (INDEFINITE.has(w) && w !== 'a')) {
      if (n === 0) return true
      const p = j > 0 && t[j]!.lines === 0 ? t[j - 1]!.w : ''
      return j === 0 || t[j]!.lines > 0 || endsClause(t[j - 1]!.text) || separates(t[j - 1]!.text) || (PREPOSITION.has(p) && !/^(?:de|del|a|al)$/u.test(p))
    }
    if (!w || t[j]!.label || sentenceWord(w) || USE.test(w) || CHANGE.test(w) || TYPES.test(w) || endsClause(t[j]!.text) || isSign(t[j]!.text)) return false
  }
  return false
}

/** A key's look anywhere in the text that is no thing's name (rule 1). */
function keyAnywhere(t: Tok[]): boolean {
  for (let k = 0; k < t.length; k++) if (!t[k]!.label && keyLook(t[k]!.text) && !placed(t, k)) return true
  return false
}

/**
 * What the label at `i` takes: a language model's token, a label before a compound («password manager», «token
 * limit») and «clave» as an adjective («palabra clave», «es clave», «punto clave») take only a key's look; a token, and
 * a bare «la clave», a key's look or a number; any other, any value. `named`: the text names a secret elsewhere, which
 * a «valor» or «value» needs to be a label at all. `verb`: a verb that uses, keeps, hands over or changes it acts on it
 * (governing), so it is a credential.
 */
function takes(t: Tok[], i: number, named: boolean, verb: boolean): Takes | null {
  if (t[i]!.label === 'clave' && !verb) verb = verbAfter(t, i)
  const name = t[i]!.label
  const prev = i > 0 && t[i - 1]!.sentence === t[i]!.sentence && !endsClause(t[i - 1]!.text) ? t[i - 1]!.w : ''
  if (name === 'valor' || name === 'value') return named ? 'plain' : null
  const next = i + 1 < t.length && t[i + 1]!.lines === 0 ? t[i + 1]!.w : ''
  // «my password's length», «the password's hint»: a possessive before one of its parts names that part.
  const owns = /^['’]s$/u.test(t[i + 1]?.text ?? '') && i + 2 < t.length && COMPOUND.has(t[i + 2]!.w)
  // «password_min_length = 8», «TOKEN_TTL_SECONDS=900», «max_password_attempts: 5»: a word joined after the label, with
  // more after it, names one of its properties; unless it tells which one («contraseña_wifi perro») or is all that
  // follows («contraseña-perro»).
  const joined = t[i + 1]?.joined ? t[i + 1]!.text : ''
  const parts = plain(joined).split(/[\s_:=-]+/u).filter(Boolean)
  const property = parts.length > 0 && !(parts.length === 1 && KIND.has(parts[0]!)) && (/[:=]/u.test(joined) || (i + 2 < t.length && t[i + 2]!.lines === 0))
  // Several tokens are a model's pieces of text far more often than keys («tokens de entrada: 1200»).
  if (COMPOUND.has(next) || owns || property || (name === 'token' && MODEL_TOKEN.has(prev)) || name === 'tokens') return 'key'
  if (name === 'token') return 'number'
  if (name !== 'clave') return 'plain'
  // Hers or beside her user, or put to use: a credential's («mi clave», «usuario ana clave perro», «entra con la clave perro»).
  if (POSSESSIVE.has(prev) || verb || userBeside(t, i)) return 'plain'
  // After a noun or «es», the adjective «key»: «palabra clave», «punto clave», «esto es clave».
  if (prev && (COPULA.has(prev) || (!sentenceWord(prev) && !FIELD.has(prev) && !isSign(t[i - 1]!.text) && !/@/u.test(t[i - 1]!.text)))) return 'key'
  // Whose or which one: «la clave del wifi», «la clave para el banco», «clave wifi», «la clave nueva», «la clave que me
  // dio Leo»; «la clave para aprobar» is still the crux.
  const after = i + 2 < t.length && t[i + 2]!.lines === 0 ? t[i + 2]!.text : ''
  if (next === 'de' || next === 'del' || next === 'que' || KIND.has(next) || isState(next)) return 'plain'
  // In an aside: «la clave, que me dio Leo, es…», «la clave (la del portátil) es…».
  const opens = i + 1 < t.length && t[i + 1]!.lines === 0 && (isSign(t[i + 1]!.text) || t[i + 1]!.text.startsWith('('))
  if (opens) {
    const k = isSign(t[i + 1]!.text) ? i + 2 : i + 1
    const a = k < t.length ? t[k]!.w : '', b = k + 1 < t.length ? t[k + 1]!.w : ''
    if (a === 'que' || (DEFINITE.has(a) && /^(?:que|de|del)$/u.test(b))) return 'plain'
  }
  // «la clave para Netflix», «la clave para el wifi»: whose; «la clave para el éxito», «para mi madre»: still the crux.
  const then = i + 3 < t.length && t[i + 3]!.lines === 0 ? t[i + 3]!.w : ''
  if (next === 'para' && (/^\p{Lu}/u.test(after) || KIND.has(plain(after)) || ((DEFINITE.has(plain(after)) || POSSESSIVE.has(plain(after))) && KIND.has(then)))) return 'plain'
  return 'number'
}

/** A verb that uses, keeps or changes it after the label at `i`, before its «es», its sign, the end of its clause or the next label («la clave la cambié a girasol»; not «la clave es el envío de correos»). */
function verbAfter(t: Tok[], i: number): boolean {
  for (let k = i + 1; k < t.length && !t[k]!.label && t[k]!.sentence === t[i]!.sentence; k++) {
    const w = t[k]!.w
    if (copula(t[k]!.text) || separates(t[k]!.text) || endsClause(t[k]!.text) || COORDINATE.has(w)) return false
    if (USE.test(w) || CHANGE.test(w)) return true
  }
  return false
}

/** The label at `i` is written as a field: nothing of a sentence right before it («contraseña perro»), after another field or an address, or it is «valor». */
function isField(t: Tok[], i: number): boolean {
  // «valor» and «value» are a field's name wherever they stand: «la contraseña tiene el valor 4821».
  if (t[i]!.label === 'valor' || t[i]!.label === 'value') return true
  const k = i - 1
  // «check_password(», «(contraseña»: part of a name in code or a bracket's, not a field.
  if (k >= 0 && t[i]!.lines === 0 && (/\($/u.test(t[k]!.text) || (t[i]!.glued && /[\p{L}\p{N}_]$/u.test(t[k]!.text)))) return false
  if (k < 0 || t[i]!.lines > 0 || endsClause(t[k]!.text) || separates(t[k]!.text) || t[k]!.sentence !== t[i]!.sentence) return true
  const w = t[k]!.w
  // «usuario ana contraseña perro», «Netflix contraseña perro»; not «my bank password», «la nueva contraseña» or «the door
  // code passcode», a noun with the words that tell which one, after its determiner.
  let d = k
  while (d > 0 && k - d < 3 && t[d]!.sentence === t[i]!.sentence && (contentWord(t[d]!.w) || isState(t[d]!.w)) && !endsClause(t[d - 1]!.text)) d--
  const modifier = t[d]!.sentence === t[i]!.sentence && (DEFINITE.has(t[d]!.w) || POSSESSIVE.has(t[d]!.w) || INDEFINITE.has(t[d]!.w))
  if (modifier && !sentenceWord(w)) return false
  if (!sentenceWord(w) && !COPULA.has(w)) return true
  for (let n = 0, j = k; n < 4 && j >= 0 && t[j]!.sentence === t[i]!.sentence; n++, j--) if (FIELD.has(t[j]!.w) || hasAddress(t[j]!.text)) return true
  return false
}

/** A table's divider line: «|---|:--|». */
const DIVIDER = /^\|?[\s:|-]+\|?$/u

/**
 * Markdown tables: under a header that is a label, each cell is a value as if it followed its «:»; in a row of two
 * cells that starts with a label and heads nothing («| Clave | perro |»), so is the cell beside it.
 */
function tableValue(s: string): boolean {
  if (!s.includes('|')) return false
  const lines = s.split('\n')
  // Column labels and short values repeat throughout a table. All results here
  // depend only on the cell text and its expected value type and expire with this scan.
  type Cell = { tokens: Tok[]; header?: Takes | null; values: Partial<Record<Takes, boolean>> }
  const cellsByText = new Map<string, Cell>()
  const readCell = (text: string): Cell => {
    const saved = cellsByText.get(text)
    if (saved) return saved
    const cell = { tokens: tokenize(text), values: {} }
    if (cellsByText.size < 128) cellsByText.set(text, cell)
    return cell
  }
  const cellValue = (text: string | undefined, take: Takes) => {
    if (!text) return false
    const cell = readCell(text.slice(0, 400))
    return cell.values[take] ??= cell.tokens.length > 0 && valueIn(signRun(cell.tokens, 0), take)
  }
  const headerType = (text: string): Takes | null => {
    const cell = readCell(text.slice(0, 200))
    if (cell.header !== undefined) return cell.header
    const tokens = cell.tokens
    const at = tokens.findIndex(tk => tk.label && tk.label !== 'valor' && tk.label !== 'value')
    if (at < 0 || tokens.some(tk => /^(?:gestor|administrador|administradora|recovery|recuperacion)$/u.test(tk.w))) {
      cell.header = null
    } else {
      const take = takes(tokens, at, true, false)
      cell.header = take === 'number' && tokens[at]!.label === 'clave' ? 'plain' : take
    }
    return cell.header
  }
  let cols: { idx: number; takes: Takes }[] = []
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.trim()
    if (!line.includes('|')) { cols = []; continue }
    if (DIVIDER.test(line)) continue
    const cells = line.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((c) => c.trim())
    // The columns are in order: a row is read only as far as its cells go, so a wide header costs once.
    for (const { idx, takes } of cols) {
      if (idx >= cells.length) break
      if (cellValue(cells[idx], takes)) return true
    }
    const header: { idx: number; takes: Takes }[] = []
    for (let idx = 0; idx < cells.length; idx++) {
      const take = headerType(cells[idx]!)
      if (take) header.push({ idx, takes: take })
    }
    if (!header.length) continue
    if (cells.length === 2 && header[0]!.idx === 0 && !DIVIDER.test(lines[n + 1]?.trim() ?? '')) {
      if (cellValue(cells[1], header[0]!.takes)) return true
    } else cols = header
  }
  return false
}

/**
 * The verb that acts on the label at `i`: right before it, past its determiner, the words that say which one («the
 * wifi», «my Netflix», «la nueva»), «con», «with», the job it gives the label («de», «como», «as»), and the pronouns
 * Spanish puts before a verb («cambié la contraseña», «te paso mi clave», «entra con la contraseña», «le puse de
 * contraseña», «set the wifi password»). Never a noun after its determiner («en mi puesto la clave», «en cada paso la
 * clave»). `set`: that verb is «set», whose «as» brings a value.
 */
function governing(t: Tok[], i: number): { use: boolean; change: boolean; set: boolean } {
  let k = i - 1
  for (let n = 0; k >= 0 && n < 6 && t[k + 1]!.lines === 0 && !endsClause(t[k]!.text) && !isSign(t[k]!.text); n++, k--) {
    const w = t[k]!.w
    if (USE.test(w) || CHANGE.test(w)) {
      const d = k > 0 && t[k]!.lines === 0 ? t[k - 1]!.w : ''
      if (DEFINITE.has(d) || POSSESSIVE.has(d) || INDEFINITE.has(d)) break
      return { use: USE.test(w), change: CHANGE.test(w), set: setsIt(w) }
    }
    // «guarda en el cofre la clave», «log in with the password»: the Cofre a keep order names, a verb's particle.
    const cofre = OURS.has(w) || (/^(?:en|in|al|a|to|into)$/u.test(w) && t.slice(k + 1, k + 3).some((x) => OURS.has(x.w)))
    const particle = /^(?:in|on|up|into)$/u.test(w) && k > 0 && (USE.test(t[k - 1]!.w) || CHANGE.test(t[k - 1]!.w))
    if (!(DEFINITE.has(w) || POSSESSIVE.has(w) || INDEFINITE.has(w) || PRONOUN.has(w) || /^(?:con|with|como|as)$/u.test(w) || (w === 'de' && n === 0) || cofre || particle || isState(w) || KIND.has(w) || /^\p{Lu}/u.test(t[k]!.text) || (n <= 1 && contentWord(w) && !actsOn(w)))) break
  }
  return { use: false, change: false, set: false }
}

/** What says whose or which one a label is, with the word after it: «de Netflix», «del wifi», «para el banco», «of my email», «for the guest wifi». */
const WHOSE = wordSet('de del para of for')

/**
 * A number that is a time, a date or a count: «9:30», «23/11/2026», «9am», «a las 9», «at 9», «el 30 de noviembre»,
 * «November 30», «cada 90 días», «tres veces», «12 caracteres», «4 digits».
 */
function timeNumber(t: Tok[], k: number): boolean {
  const core = bare(t[k]!.text), w = t[k]!.w
  if (WHEN.test(core) || /^\d{1,2}(?:[:.h]\d{2})?(?:am|pm|h|hs)$/iu.test(core)) return true
  if (!/^\d{1,4}$/u.test(w) && !NUMBER_WORD.has(w)) return false
  const near = (d: number) => (k + d >= 0 && k + d < t.length && t[k + d]!.sentence === t[k]!.sentence ? t[k + d]!.w : '')
  const next = near(1), prev = near(-1)
  if (isTimeUnit(next) || MADE_OF.has(next) || isMonth(next) || isMonth(prev) || (next === 'de' && isMonth(near(2)))) return true
  return (prev === 'las' || prev === 'la' || prev === 'at') && (NUMBER_WORD.has(w) || Number(w) <= 24)
}

/**
 * Whether each token is plainly no value (the gate, D7): a label, signs, a word of a sentence, a courtesy, Faro or her
 * Cofre, a field of a login, which one it is (KIND), what a password is made of, a place in a row, a time, a word that
 * describes it or what was done to it, a verb that acts on one, an address or a page, a mask, a number that is a time
 * or a count; the word after «de», «del», «para», «of», «for» (two after a determiner in English, «for the guest wifi»,
 * and a name that goes on in capitals, «de Amazon Prime»); in English, up to two words between a determiner, or the
 * start of a clause, and a label or «one» («my Netflix password», «the iPad one»). `shown`: a word a card itself shows.
 */
function quietTokens(t: Tok[], shown?: (word: string) => boolean): boolean[] {
  const word = (w: string) => sentenceWord(w) || COURTESY.has(w) || OURS.has(w) || LOGIN.has(w) || KIND.has(w) || MADE_OF.has(w) || ORDINAL.test(w) || isTimeWord(w) || isState(w) || actsOn(w)
  const quiet = t.map((tk, k) => {
    if (tk.label) return true
    const core = bare(tk.text), w = tk.w
    if (!w) return !signsValue(core || tk.text)
    // «sí,claro»: words a comma joins without a space are read one by one.
    if (word(w) || (/[,;]/u.test(w) && w.split(/[,;]+/u).every((x) => !x || word(x)))) return true
    return place(core) || pointer(core) || MASK.test(core) || timeNumber(t, k) || (!!shown && shown(core))
  })
  const modifier = (w: string) => isState(w) || KIND.has(w) || LOGIN.has(w) || ORDINAL.test(w)
  const determiner = (w: string) => DEFINITE.has(w) || POSSESSIVE.has(w) || INDEFINITE.has(w)
  const marked = new Set<number>()
  for (let k = 0; k < t.length; k++) {
    const tk = t[k]!
    // «de», «para», «of», «for» say whose or which one after a label, «one», a determiner («la de Netflix»), a login's
    // field or a kind, a word they already said, or a verb that acts on it («usa la del Cofre para el wifi»).
    const p = k > 0 && t[k]!.lines === 0 ? t[k - 1]! : undefined
    const names = !!p && !endsClause(p.text) && (!!p.label || p.w === 'one' || p.w === 'ones' || DEFINITE.has(p.w) || LOGIN.has(p.w) || KIND.has(p.w) || isState(p.w) || marked.has(k - 1) || (actsOn(p.w) && !AUXILIARY.has(p.w)))
    // After a label a verb changes, «for» may bring the new value («swap the wifi password for cardamom»): only a name in
    // capitals or a word after its determiner says whose there.
    const swapped = names && tk.w === 'for' && !!p?.label && governing(t, k - 1).change && k + 1 < t.length && /^\p{Ll}/u.test(bare(t[k + 1]!.text))
    if (WHOSE.has(tk.w) && !endsClause(tk.text) && names && !swapped) {
      let j = k + 1, determined = false
      while (j < t.length && t[j]!.lines === 0 && determiner(t[j]!.w) && !endsClause(t[j]!.text)) { determined = true; j++ }
      const most = determined && (tk.w === 'of' || tk.w === 'for') ? 2 : 1
      let ended = false
      const mark = (m: number) => { if (!keyLook(t[m]!.text)) { quiet[m] = true; marked.add(m) } }
      for (let n = 0; n < most && j < t.length && t[j]!.lines === 0 && !ended; n++, j++) { mark(j); ended = endsClause(t[j]!.text) }
      // A name goes on in capitals while it is no word of a sentence nor another label: each word is marked once.
      while (!ended && j > 0 && j < t.length && t[j]!.lines === 0 && /^\p{Lu}/u.test(bare(t[j - 1]!.text)) && !marked.has(j) && !t[j]!.label && !sentenceWord(t[j]!.w) && /^\p{Lu}/u.test(bare(t[j]!.text))) { mark(j); ended = endsClause(t[j]!.text); j++ }
    }
    if (tk.label || tk.w === 'one' || tk.w === 'ones') {
      let j = k - 1, n = 0
      for (; j >= 0 && t[j + 1]!.lines === 0 && !endsClause(t[j]!.text) && !isSign(t[j]!.text) && !determiner(t[j]!.w) && n <= 2; j--) {
        if (!quiet[j]) n++
        else if (!modifier(t[j]!.w)) break
      }
      const opens = j < 0 || t[j + 1]!.lines > 0 || endsClause(t[j]!.text) || isSign(t[j]!.text) || determiner(t[j]!.w)
      if (n > 0 && n <= 2 && opens) for (let m = j + 1; m < k; m++) if (!keyLook(t[m]!.text)) { quiet[m] = true; marked.add(m) }
    }
  }
  return quiet
}

/**
 * The gate (D7): the sentence of a label that takes any value, or the sentence after it, holds a word that may be its
 * value. Each sentence is read once, however many labels it holds.
 */
function gateHolds(t: Tok[], labels: number[]): boolean {
  if (!labels.length) return false
  const quiet = quietTokens(t)
  const open = new Set<number>()
  for (let k = 0; k < t.length; k++) if (!quiet[k]) open.add(t[k]!.sentence)
  return labels.some((i) => open.has(t[i]!.sentence) || open.has(t[i]!.sentence + 1))
}

function labelledValue(s: string, keep: boolean, gate = true): boolean {
  if (tableValue(s)) return true
  const labels = labelsIn(s)
  if (!labels.length) return false
  const t = tokenize(s, labels)
  const named = t.some((tk) => tk.label && tk.label !== 'valor' && tk.label !== 'value')
  let names = false
  const open: number[] = []
  for (let i = 0; i < t.length; i++) {
    if (!t[i]!.label) continue
    // «[contraseña](ajustes.html)», «<token>», «${API_KEY}»: a link's words, a placeholder.
    const before = t[i - 1]?.text ?? '', after = t[i + 1]?.text ?? ''
    if ((/\[$/u.test(before) && /^\]\(/u.test(after)) || (/(?:<|\{)$/u.test(before) && /^[>}]/u.test(after))) continue
    const verb = governing(t, i)
    const take = takes(t, i, named, verb.use || verb.change)
    if (!take) continue
    names = true
    if (take === 'key') continue
    if (take === 'plain' && t[i]!.label !== 'valor' && t[i]!.label !== 'value') open.push(i)
    if (verb.use && fieldValue(t, i, take, 'use')) return true
    if (isField(t, i) && fieldValue(t, i, take, 'field')) return true
    if (valueAfter(t, i, take, userBeside(t, i), verb.change, verb.set)) return true
    if (valueBefore(t, i, take, keep)) return true
  }
  return names && (keyAnywhere(t) || (gate && gateHolds(t, open)))
}

/**
 * Her reply to a card about a password (ask-privacy.ts) gives no value only when it is plainly value-less by the gate's
 * own reading (D7): every word of it is a word of a sentence, a courtesy, a time, a verb that acts on a credential, a
 * word that describes one, what says whose or which one it is, or a word the card itself shows (`shown`), which she may
 * write back («la del banco», «sí, cámbiala mañana», «Netflix»). Any other word may be the value: her reply goes to the
 * private field, and one tap sends it as written.
 */
export function replyGivesValue(text: string, shown: (word: string) => boolean): boolean {
  const t = tokenize(String(text ?? ''))
  // A word joined like a password («gato.azul»), unless the card names a piece of it («cuadernia.test» on a card about Cuadernia).
  if (t.some((tk) => { const core = bare(tk.text); return joined(core, true) && !core.split(/[._-]/u).some(shown) })) return true
  return quietTokens(t, shown).some((q) => !q)
}

/**
 * She asks for something to be kept in the Cofre («guárdalo en el Cofre», «añade esto al Cofre», «save it to the
 * vault»): not «no lo guardes», nor «¿cómo guardo…?», nor where keeping is what another clause is about («antes de
 * guardar esto en el Cofre, …»). Where its verb and its Cofre are in `text`, or null.
 */
interface KeepOrder { verbEnd: number; vault: number; vaultEnd: number }
const KEEP = /(?<![\p{L}\p{N}])(gu[aá]rd\p{L}*|a[ñn][aá]d\p{L}*|agr[eé]g\p{L}*|apunt\p{L}*|anot\p{L}*|registr\p{L}*|almacen\p{L}*|m[eé]te(?:lo|la|los|las|me|melo|mela)?|p[oó]n(?:lo|la|los|las|me|melo|mela)?|d[eé]ja(?:lo|la|los|las|me|melo|mela)?|s[uú]be(?:lo|la|los|las|me)?|gr[aá]ba(?:lo|la|los|las|me)?|sav(?:e[sd]?|ing)|stor(?:e[sd]?|ing)|add(?:ed|ing|s)?|put|puts|putting|keep|stash|drop|stick|lock|file)(?![\p{L}\p{N}])/giu
const VAULT = /(?<![\p{L}\p{N}])(?:cofre|vault|credenciales|credentials)(?![\p{L}\p{N}])/giu
/** An order as she gives it: «guarda», «guárdalo», «añade», «agrégame», «save» (not «guardar», «saving», «guardes»). */
const ORDER = /^(?:guarda|guarde|guardad|guard[aá](?:me|te|lo|la|los|las|melo|mela|melos|melas)|anade|anada|anad[ae](?:me|lo|la|los|las|melo|mela)|agrega|agregue|agreg[aá](?:me|lo|la|los|las|melo|mela)|apunta|apunte|apunt[aá](?:me|lo|la|los|las|melo|mela)|anota|anote|anot[aá](?:me|lo|la|los|las|melo|mela)|registra|registrala|registralo|almacena|almacenala|almacenalo|mete|metelo|metela|metelos|metelas|meteme|pon|ponlo|ponla|ponlos|ponlas|ponme|deja|dejalo|dejala|dejame|sube|subelo|subela|graba|grabalo|grabala|save|store|add|put|keep|stash|drop|stick|lock|file)$/u

function keepIntent(text: string): KeepOrder | null {
  const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
  const vaults = [...text.matchAll(VAULT)].map((m) => [m.index, m.index + m[0].length] as const)
  if (!vaults.length) return null
  let v = 0
  for (const m of text.matchAll(KEEP)) {
    while (v < vaults.length && vaults[v]![0] < m.index) v++
    if (v >= vaults.length || vaults[v]![0] - m.index > 120) continue
    const verb = fold(m[1]!)
    if (/^(?:guardad[oa]s?|anadid[oa]s?|agregad[oa]s?|apuntad[oa]s?|anotad[oa]s?|saved|stored|added)$/u.test(verb)) continue
    const before = text.slice(Math.max(0, m.index - 120), m.index).toLowerCase()
    const clause = fold(before.slice(Math.max(...['.', '!', '?', '\n', ',', ';'].map((c) => before.lastIndexOf(c))) + 1))
    const words = clause.split(/\s+/u).filter(Boolean)
    const neg = words.findIndex((w) => NEGATION.has(w) || /^(?:dont|shouldn't|wouldn't|couldn't)$/u.test(w))
    if (neg >= 0 && !words.slice(neg + 1).some((w) => /^(?:olvid|forget)/u.test(w))) continue
    const after = fold(text.slice(m.index, m.index + 200))
    const end = after.search(/[.!?\n]/u)
    // Not an order where keeping is what another clause says: «si decides guardar…», «before saving…», «if you add…»;
    // unless what to keep follows its «:» («When you can save this to the vault: …»).
    const order = (ORDER.test(verb) && !/(?:^|\s)(?:i|you|we|they|to)\s+(?:\S+\s+)?$/u.test(clause + ' ')) || /:\s*[^\s?]/u.test(end < 0 ? after : after.slice(0, end))
    if (!order && /(?:^|\s)(?:antes de|despues de|en vez de|en lugar de|para evitar|sin|si|cuando|mientras|aunque|before|after|instead of|without|if|when|while|whether|unless)(?:\s|$)/u.test(clause)) continue
    const head = fold(before.slice(Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n')) + 1))
    if (head.includes('¿') || (end >= 0 && after[end] === '?')) {
      const wh = /(?:^|[^\p{L}])(?:como|donde|cuando|que|cual|cuales|quien|how|where|when|what|which|why|who)(?![\p{L}])/u.test(head)
      const asks = /(?:^|[^\p{L}])(?:puedes|podrias|te\s+importaria|me\s+(?:guardas|anades|agregas)|can\s+you|could\s+you|would\s+you|will\s+you|(?:do|would)\s+you\s+mind)(?![\p{L}])/u.test(head + verb)
      if (wh || !asks) continue
    } else if (/^(?:saving|storing|adding)$/u.test(verb) && !(/^(?:saving|storing|adding)\s+(?:this|these|the\s+following|my)\b/u.test(after) || (end >= 0 ? after.slice(0, end) : after).includes(':'))) {
      continue
    }
    return { verbEnd: m.index + m[0].length, vault: vaults[v]![0], vaultEnd: vaults[v]![1] }
  }
  // «Al cofre: perro (gimnasio)», «To the vault: …»: a line that sends what follows its sign to the Cofre.
  const note = /(?:^|\n)[^\S\n]*(?:(?:al|en el|to the|in the|into the)[^\S\n]+)?(cofre|vault)[^\S\n]*:/iu.exec(text)
  if (note) {
    const at = note.index + note[0].length
    return { verbEnd: at, vault: at - note[1]!.length - 1, vaultEnd: at }
  }
  return null
}

/** What a credential is called («estas credenciales», «mis datos», «la cuenta»): not a word to keep, but what an order names. */
const CREDENTIAL = /^(?:credencial|credenciales|credential|credentials|dato|datos|claves|contrasenas|passwords|cuenta|cuentas|account|accounts|acceso|accesos|access|login|logins|details)$/u
const KEEP_WORD = /^(?:guard\p{L}*|anad\p{L}*|agreg\p{L}*|apunt\p{L}*|anot\p{L}*|mete\p{L}*|sav(?:e[sd]?|ing)|stor(?:e[sd]?|ing)|add(?:ed|ing|s)?|put|puts|putting)$/u
/** Courtesy and the small words around what she says: «gracias», «porfa», «please», «sí», «vale», «bueno», «oh». */
const COURTESY = wordSet(`gracias porfa porfi plis favor please pls plz thanks thank thx ty hola hello hi hey vale ok okay oki si yes yeah yep yup
  nope bueno pues venga vaya oye claro perdona perdon disculpa sorry sure oh ah eh uf ugh jaja haha lol hmm`)
/**
 * Words of her own that may be kept: past its determiners, a first word that is none of a sentence's, of courtesy, nor
 * the order or the Cofre, with no credential's name among them («pon la casa azul en el cofre»; not «la contraseña», «la
 * cuenta», «estas credenciales»); not one name alone with a capital («añade Netflix al Cofre»: the site it is for, «…,
 * Faro»).
 */
function keptValue(words: string[]): boolean {
  let k = 0
  while (k < words.length - 1 && DEFINITE.has(plain(words[k]!.slice(0, 200)))) k++
  const rest = words.slice(k).map((x) => plain(x.slice(0, 200)))
  const w = rest[0] ?? ''
  if (!contentWord(w) || COURTESY.has(w) || KEEP_WORD.test(w) || /^(?:cofre|vault)$/u.test(w) || rest.some((x) => CREDENTIAL.test(x) || LOGIN.has(x) || LABEL_ALONE.test(x))) return false
  return !(words.length - k === 1 && /^\p{Lu}/u.test(bare(words[k]!)))
}

/** What the order names: the words between its verb and the Cofre («guarda perro en el cofre»), or after the Cofre to the end of its clause («guarda en el cofre perro»). */
function orderObject(text: string, o: KeepOrder): string[] {
  const words = (s: string) => s.split(/\s+/u).filter(Boolean)
  if (o.verbEnd <= o.vault) {
    const between = words(text.slice(o.verbEnd, o.vault))
    while (between.length && (PREPOSITION.has(plain(between.at(-1)!)) || DEFINITE.has(plain(between.at(-1)!)) || POSSESSIVE.has(plain(between.at(-1)!)))) between.pop()
    if (between.length) return between
  }
  const rest = text.slice(o.vaultEnd, o.vaultEnd + 400)
  const end = rest.search(/[,;.!?\n]/u)
  return words(end < 0 ? rest : rest.slice(0, end))
}

/**
 * With what to keep (rule 4): a «:» or «=» with something after it, an address, a key's look, a PIN, «pass perro», a
 * word of her own that the order names («guarda en el cofre perro», «save sunshine in the vault»), or what she lists
 * after it («Guarda mis credenciales de Netflix en el Cofre, ana, perro»). An order that names nothing («guárdalo en el
 * Cofre», «sí, y guárdala en el Cofre», «Añade estas credenciales al Cofre», «guarda la cuenta en el Cofre») reaches
 * Faro, which opens the private form for it.
 */
function somethingToKeep(text: string, order: KeepOrder): boolean {
  if (/:(?:[^\S\n]+|[^\S\n]*\n\s*)\S|=\s*\S/u.test(text) || hasAddress(text)) return true
  const words = text.split(/\s+/u).filter(Boolean)
  for (let i = 0; i < words.length; i++) {
    if (keyLook(words[i]!) || /^\d{4,}$/u.test(bare(words[i]!))) return true
    const w = plain(words[i]!.slice(0, 200))
    if ((w === 'pass' || w === 'contra' || w === 'pin') && i + 1 < words.length && !sentenceWord(plain(words[i + 1]!.slice(0, 200)))) return true
  }
  if (keptValue(orderObject(text, order))) return true
  // An order whose verb names what to keep by its pronoun («guárdalo en el Cofre, cariño», «save it in the vault,
  // buddy») keeps that: what follows it is whom she addresses.
  if (/(?:lo|la|los|las|melo|mela)$/u.test(plain(text.slice(0, order.verbEnd).split(/\s+/u).at(-1) ?? '')) || /^\s+(?:it|this|that|them)\b/iu.test(text.slice(order.verbEnd))) return false
  // After the order, a clause of a few words that starts with one to keep: «…en el Cofre, ana, perro».
  const clauses = text.split(/[,;.!?\n]+/u).map((c) => c.split(/\s+/u).filter(Boolean).map((w) => (w.length > 200 ? '' : w)))
  let ordered = false
  for (const cw of clauses) {
    if (ordered && cw.length > 0 && cw.length <= 6 && keptValue(cw)) return true
    ordered ||= cw.some((w) => /^(?:cofre|vault)$/u.test(plain(w)))
  }
  return false
}

function jsonVaultSecret(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !/^```(?:json)?\s*\{/i.test(trimmed)) return false
  const f = vaultChatFields(text)
  const pw = f.password?.trim()
  if (!pw) return false
  return !!(f.domain || f.username) || !says(pw.split(/\s+/u))
}

/**
 * Her words that carry a secret: a one-time code, a pasted key, a login written without labels, a value beside its
 * label, something she asks to keep in the Cofre, or, at the door, a word around a label that may be its value (the
 * gate). Held out of the conversation for the Cofre's private way (the composer, the panel, the server's intercept).
 * `shapes`: the providers' key shapes that count. What she writes now is held to every shape a pasted key can have, so a
 * Gemini key opens Google's private form; the gates that read her messages as her words once they are in (ask-decisions,
 * credential-sources, vault-import, a collaboration's relay) pass KEY_SHAPE and `gate: false`, so a message counts as it
 * did before: the gate is the door's, where «Enviar tal cual» is one tap away, and what she sent as written stays her
 * words for them. Access keys of no provider (a JWT, a Stripe or GitHub token, a PEM key) pasted alone are not here: they
 * reach the conversation, and only what Faro keeps leaves them out (memory.ts detectStoredSecret). Beside a label
 * («token de gitlab glpat-…») they are a value like any other.
 */
export function isVaultSecretText(text: string, shapes: Record<string, RegExp> = PASTE_SHAPE, { gate = true }: { gate?: boolean } = {}): boolean {
  if (isOneTimeCodeText(text)) return true
  if (accessTokenIn(text) || providerKeyIn(text, shapes) || unlabelledLogin(text) || jsonVaultSecret(text)) return true
  const s = text.normalize('NFC')
  const order = keepIntent(s)
  return labelledValue(text, !!order, gate) || (!!order && somethingToKeep(s, order))
}

/**
 * What a draft may keep while she writes: not a secret, nor a label whose value may be being typed right after it
 * («password hunte», «mi contraseña de X es Ga»), so no part of one is stored before it reads as a value. Her words
 * about one, once they go on past it, are kept like any others.
 */
export function draftMayHoldSecret(text: string): boolean {
  if (isVaultSecretText(text)) return true
  // Only a label near the end may still be getting its value: read the end alone.
  const from = Math.max(0, text.length - 240)
  let last = -1
  for (const m of labelsIn(text.slice(from))) if (!/^val/i.test(m.text)) last = from + m.index + m.text.length
  if (last < 0 || text.length - last > 120) return false
  const tail = text.slice(last)
  return !/[.!?;…](?:\s|$)/u.test(tail) && tail.split('\n').length <= 7 && tail.split(/\s+/u).filter(Boolean).length <= 8
}

/** A site as she writes it: a domain or a page («netflix.example», «https://…»). */
const SITE = /^(?:https?:\/\/)?(?:[\p{L}\p{N}-]+\.)+\p{L}{2,63}(?:\/\S*)?$/iu
const hostOf = (site: string) => site.replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '').toLowerCase()
/** One line with an address and a value: alone or after its site and a sign («Netflix: ana@example.test / perro»), or in an order to sign in with them («entra con ana@example.test y perro», «log in with … and …»). */
const ONE_LINE = /^(?:([^\s:|{}"[\]]{1,40}(?:\s[^\s:|{}"[\]]{1,40}){0,2})\s*[:|–—-]\s*|.{0,80}?\b(?:entra|entrar|entrad|accede|acceder|inicia|iniciar|(?:log|sign) ?(?:in|into|on)|login)\b.{0,60}?\b(?:con|with|using|usando)\s+)?([\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,})\s*(?:[/|,;]|\s(?:y|and|-|–)\s|\s)\s*([^\s"'{}[\]]{4,1000}?)[.!]?$/iu

/**
 * A login written without labels (D7): an address and a value on two lines; a site, a user and a value on three (the
 * user an address, or the site a domain); or an address and a value on one line, alone, after the site and a sign, or in
 * an order to sign in with them. The value is one run of characters that is neither a page nor an address, and on one
 * line no word of a sentence («escribe a ana@example.test mañana» is no login).
 */
function unlabelledLogin(text: string): VaultChatFields | undefined {
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const value = (v: string | undefined) => !!v && /^\S{4,1000}$/u.test(v) && !/^(?:https?:|www\.)/iu.test(v) && !isAddress(v)
  if (lines.length === 2 && isAddress(lines[0]!) && value(lines[1])) {
    // Email followed by a short numeric value may be a one-time code. Intercept it privately, but do not
    // infer a reusable password or enough fields to save an account.
    if (/^\d{4,10}$/.test(lines[1]!)) return { username: lines[0] }
    return { username: lines[0], password: lines[1] }
  }
  if (lines.length === 3 && value(lines[2]) && /^\S{1,200}$/u.test(lines[1]!) && lines[0]!.length <= 60 && lines[0]!.split(/\s+/u).length <= 3 && (isAddress(lines[1]!) || SITE.test(lines[0]!))) {
    return { ...(SITE.test(lines[0]!) ? { domain: hostOf(lines[0]!) } : { label: lines[0] }), username: lines[1], password: lines[2] }
  }
  const m = lines.length === 1 && lines[0]!.length <= 300 ? ONE_LINE.exec(lines[0]!) : null
  if (!m || !isAddress(m[2]!.replace(/[.,;:]+$/u, '')) || !value(m[3])) return
  const w = plain(m[3]!)
  if (sentenceWord(w) || COURTESY.has(w) || isTimeWord(w) || isState(w) || actsOn(w)) return
  const site = m[1] && SITE.test(m[1]) ? { domain: hostOf(m[1]) } : m[1] ? { label: m[1] } : {}
  return { ...site, username: m[2]!.replace(/[.,;:]+$/u, ''), password: m[3] }
}

function value(raw: string): string | undefined {
  const s = raw.trim()
  if (!s) return undefined
  if (/^["'«“`]/.test(s)) {
    const close: Record<string, string> = { '"': '"', "'": "'", '«': '»', '“': '”', '`': '`' }
    if (!s.endsWith(close[s[0]!]!) || s.length < 3) return undefined
    return s.slice(1, -1)
  }
  return s
}

/** Labelled fields, one per line or separated by commas/semicolons. Ambiguity opens the secure form. */
export function vaultChatFields(text: string): VaultChatFields {
  // Never turn an OTP into a reusable password or retain it inside a partially parsed username/label.
  // The private browser is the place to enter it; no intake fields are inferred from this message.
  if (isOneTimeCodeText(text)) return {}
  const unlabelled = unlabelledLogin(text)
  if (unlabelled) return unlabelled
  try {
    const data = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```$/, ''))
    if (data && !Array.isArray(data) && typeof data === 'object') {
      const candidate = { domain: data.domain ?? data.site ?? data.sitio, username: data.username ?? data.user ?? data.usuario ?? data.email, password: data.password ?? data.contrasena ?? data.contraseña, label: data.label ?? data.nombre, ...(['password', 'email_code'].includes(data.authMethod) ? { authMethod: data.authMethod } : {}) }
      return Object.fromEntries(Object.entries(candidate).filter(([, v]) => typeof v === 'string'))
    }
  } catch { /* Not JSON: parse labelled fields locally. */ }
  const fields: VaultChatFields = {}
  const names: Record<string, Exclude<keyof VaultChatFields, 'authMethod'>> = { sitio: 'domain', pagina: 'domain', web: 'domain', dominio: 'domain', domain: 'domain', site: 'domain', usuario: 'username', correo: 'username', email: 'username', username: 'username', user: 'username', password: 'password', contrasena: 'password', clave: 'password', passphrase: 'password', nombre: 'label', name: 'label', etiqueta: 'label', label: 'label' }
  const pattern = /(?:^|\n|[,;]\s*)(?:mi |my |la |el )?(sitio|p[áa]gina|web|dominio|domain|site|usuario|correo|email|username|user|contrase[ñn]a|password|passphrase|clave|nombre|name|etiqueta|label)\s*(?:es\b|is\b|:|=)\s*/giu
  const matches = [...text.matchAll(pattern)]
  const seen = new Set<string>()
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!
    const key = names[m[1]!.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()]!
    const raw = text.slice(m.index! + m[0].length, matches[i + 1]?.index ?? text.length)
    const parsed = value(raw)
    // A trailing delimiter may be part of an unquoted password. Ask in the private form; never trim it away.
    if (seen.has(key) || !parsed || parsed.includes('\n') || (key === 'password' && /[,;]$/.test(raw.trim()))) { delete fields[key]; seen.add(key); continue }
    fields[key] = parsed
    seen.add(key)
  }
  if (!fields.domain) {
    const sites = [...text.matchAll(/https:\/\/[a-z0-9.-]+\.[a-z]{2,63}(?:\/[^\s]*)?/gi)]
    if (sites.length === 1) {
      try { fields.domain = new URL(sites[0]![0]).hostname } catch {}
    }
  }
  // Prose is not a password delimiter. Do not accidentally save a trailing instruction as part of a secret.
  const emailCode = emailCodeIntent(text)
  if (!emailCode && fields.password && /\b(?:y (?:guarda|borra|despu[eé]s)|and (?:save|delete|then)|por favor|please)\b/i.test(fields.password)) delete fields.password
  // Preserve an explicit secret if present: a conflicting method opens the private form instead of silently
  // dropping a password/code and creating a different kind of account.
  if (emailCode) fields.authMethod = 'email_code'
  return fields
}

export function completeVaultLogin(fields: VaultChatFields): fields is Required<Pick<VaultChatFields, 'domain' | 'username'>> & VaultChatFields {
  return !!(fields.domain?.trim() && fields.username?.trim() && (fields.authMethod === 'email_code'
    ? !fields.password && isAddress(fields.username)
    : (fields.authMethod === undefined || fields.authMethod === 'password') && fields.password))
}
