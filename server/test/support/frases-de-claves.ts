/*
 * What she may write about a password, put together from parts: who has it, the frame that gives or does not give its
 * value, the value (a word, a name, a phrase, a key's look, a number), an aside of up to thirty words, a device named on
 * the way, Spanish or English, punctuation and line breaks. Each sentence says whether it must be held out of the
 * conversation, and that answer comes from how the sentence is built, by the decisions of 23 Nov (D2–D6), never from
 * the code that reads it:
 *
 *   held  a label with a frame that gives it a value, whatever the value looks like (D2); a bare «la clave» only with a
 *         key's look or a number, or when a verb puts it to use or hands it over (D3); a key's look anywhere in a message
 *         that names a credential (D4).
 *   hers  a question, a complaint, a device or an app named on the way (D4), a description of the password (D2), «la
 *         clave» as the crux (D3), an order to keep something that names no value (D5), a change said with no value.
 *
 * The test takes a fixed sample (one seed); the report reads a larger one against the older versions. Every person,
 * service and password here is invented.
 */

/**
 * `ambiguous`: after a Spanish change's «a», a phrase that opens with a determiner says whom or when as often as the new
 * value («le cambié la contraseña a la cuenta de Netflix», «cambié la contraseña a la casa azul»), and after «to» a verb
 * with its object says what for («to protect the account», «to let me in»): read as whom, when or what for, a cost of
 * the decisions (vault-chat.ts changedTo), and asserted by its own test, not by the sample.
 */
export interface Built { text: string; held: boolean; family: string; pin?: boolean; ambiguous?: boolean; gate?: boolean }

/*
 * `gate`: a sentence of hers with no value that the last gate of the reading holds all the same (D7, 23 Nov), because a
 * word around its label could be a value: a device or a name, «por seguridad», «as a precaution», «kilométrica». Marked
 * by the part it is built from, never by what the code answers: one tap of «Enviar tal cual» sends it as written.
 */
const GATE_PARTS = new Set(['me pide {L} cada dos por tres{D}', '{L} is case sensitive', 'cambié {L} por seguridad', 'cambié {L} por teléfono',
  'cambié {L} al llegar a casa', 'cambié {L} a principios de mes', 'I changed {L} as a precaution', 'I reset {L} as soon as I got home',
  'imposible de recordar', 'kilométrica', 'demasiado floja', 'un engorro', 'impossible to remember', 'so annoying', 'outdated',
  '¿cuál es {L} de la red {D}?', '{L} del portátil {D} no la recuerdo', 'mi usuario es {U} y no recuerdo {L}', 'what is {L} for network {D}?',
  'I have a {D} and {L} prompt never ends', 'my username is {U} and I forgot {L}'])

type Lang = 'es' | 'en'
interface Label { text: string; lang: Lang; fem: boolean; bare?: boolean }
type Kind = 'plain' | 'phrase' | 'key' | 'number'
interface Frame { text: string; lang: Lang; kinds: Kind[]; aside?: boolean; verb?: boolean }

/** A seeded generator (mulberry32): the same seed builds the same sentences on any machine. */
function random(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const LABELS: Label[] = [
  { text: 'mi contraseña', lang: 'es', fem: true }, { text: 'la contraseña', lang: 'es', fem: true },
  { text: 'la contraseña de Cuadernia', lang: 'es', fem: true }, { text: 'la contraseña del wifi', lang: 'es', fem: true },
  { text: 'mi contraseña del banco', lang: 'es', fem: true }, { text: 'la nueva contraseña de Lumbre', lang: 'es', fem: true },
  { text: 'mi clave', lang: 'es', fem: true }, { text: 'la clave del wifi', lang: 'es', fem: true }, { text: 'la clave de Cuadernia', lang: 'es', fem: true },
  { text: 'mi PIN', lang: 'es', fem: false }, { text: 'el PIN de la tarjeta', lang: 'es', fem: false },
  { text: 'la passphrase de la cartera', lang: 'es', fem: true }, { text: 'la clave', lang: 'es', fem: true, bare: true },
  { text: 'my password', lang: 'en', fem: false }, { text: 'the password', lang: 'en', fem: false }, { text: 'the Cuadernia password', lang: 'en', fem: false },
  { text: 'the wifi password', lang: 'en', fem: false }, { text: 'my bank password', lang: 'en', fem: false }, { text: 'my PIN', lang: 'en', fem: false },
  { text: 'the card PIN', lang: 'en', fem: false }, { text: 'my passphrase', lang: 'en', fem: false },
]

const VALUES: Record<Kind, string[]> = {
  plain: ['perro', 'girasol', 'tortuga', 'mariposa', 'abracadabra', 'ábreme', 'hola', 'canela', 'cometa', 'sunshine', 'dragon', 'monkey', 'pineapple',
    'Alfred', 'Ahmed', 'Mildred', 'Fred', 'Jared', 'Wicked', 'Ángela', 'Ávila', 'Clemente', 'vehemente', 'bellísima', 'llama', 'Lucero'],
  phrase: ['la casa azul', 'gato azul', 'noche clara', 'te quiero', 'el perro de san roque', 'todos los gatos son pardos', 'mi gato come pescado',
    'the quick brown fox', 'i love you', 'all roads lead to rome', 'correct horse battery staple', 'let me in'],
  key: ['Gato2024', 'hunter2', 'Tr0ub4dor&3', 'xT7#mQ9p', 'Lago2031', 'M4r1posa', 'Casa_1234', 'Mar.Abierto-7'],
  number: ['4821', '482913', '0000', '1990', '135790'],
}
const SINGLE: Kind[] = ['plain', 'key', 'number']
const ALL: Kind[] = ['plain', 'phrase', 'key', 'number']

/** Frames that give the label a value. {L} the label, {A} an aside, {V} the value, {lo} its pronoun. */
const FRAMES: Frame[] = [
  { text: '{L}{A} es {V}', lang: 'es', kinds: ALL, aside: true }, { text: '{L} sigue siendo {V}', lang: 'es', kinds: ALL },
  { text: '{L} ahora es {V}', lang: 'es', kinds: ALL }, { text: '{L} es todavía {V}', lang: 'es', kinds: ALL }, { text: '{L} será {V}', lang: 'es', kinds: ALL },
  { text: '{L}{A}: {V}', lang: 'es', kinds: ALL, aside: true }, { text: '{L} = {V}', lang: 'es', kinds: ALL }, { text: '{L} → {V}', lang: 'es', kinds: ALL },
  { text: 'te paso {L}: {V}', lang: 'es', kinds: ALL, verb: true }, { text: '{L}:\n{V}', lang: 'es', kinds: ALL },
  { text: 'cambié {L} a {V}', lang: 'es', kinds: ALL, verb: true }, { text: 'he cambiado {L} a {V}', lang: 'es', kinds: ALL, verb: true },
  { text: '{L} {lo} cambié a {V}', lang: 'es', kinds: ALL, verb: true }, { text: 'cambia {L} a {V}', lang: 'es', kinds: ALL, verb: true },
  { text: 'entra con {L} {V}', lang: 'es', kinds: SINGLE, verb: true }, { text: 'usa {L} {V}', lang: 'es', kinds: SINGLE, verb: true },
  { text: 'pon {L} {V}', lang: 'es', kinds: SINGLE, verb: true }, { text: 'escribe {L} {V}', lang: 'es', kinds: SINGLE, verb: true },
  { text: 'prueba con {L} {V}', lang: 'es', kinds: SINGLE, verb: true },
  { text: 'guarda en el cofre {L} {V}', lang: 'es', kinds: SINGLE, verb: true }, { text: 'guárdame {L} {V} en el cofre', lang: 'es', kinds: SINGLE, verb: true },
  { text: '{V} es {L}', lang: 'es', kinds: ALL },
  { text: '{L}{A} is {V}', lang: 'en', kinds: ALL, aside: true }, { text: '{L} is still {V}', lang: 'en', kinds: ALL }, { text: '{L} is now {V}', lang: 'en', kinds: ALL },
  { text: "{L}'s {V}", lang: 'en', kinds: ALL }, { text: '{L}{A}: {V}', lang: 'en', kinds: ALL, aside: true }, { text: '{L} = {V}', lang: 'en', kinds: ALL },
  { text: '{L}:\n{V}', lang: 'en', kinds: ALL }, { text: "here's {L}: {V}", lang: 'en', kinds: ALL },
  { text: 'I changed {L} to {V}', lang: 'en', kinds: ALL, verb: true }, { text: 'set {L} to {V}', lang: 'en', kinds: ALL, verb: true },
  { text: 'reset {L} to {V}', lang: 'en', kinds: ALL, verb: true }, { text: '{L} was changed to {V}', lang: 'en', kinds: ALL, verb: true },
  { text: 'use {L} {V}', lang: 'en', kinds: SINGLE, verb: true }, { text: 'type {L} {V}', lang: 'en', kinds: SINGLE, verb: true },
  { text: 'enter {L} {V}', lang: 'en', kinds: SINGLE, verb: true }, { text: 'log in with {L} {V}', lang: 'en', kinds: SINGLE, verb: true },
  { text: 'please save {L} {V} in the vault', lang: 'en', kinds: SINGLE, verb: true }, { text: 'save {L} {V} to the vault', lang: 'en', kinds: SINGLE, verb: true },
  { text: '{V} is {L}', lang: 'en', kinds: ALL },
]

/** Asides between a label and its «es» or «:»: short, long, with a device, with an «es» of their own. */
const ASIDES: Record<Lang, string[]> = {
  es: ['', ', por cierto,', ', que me dio Leo ayer,', ' que uso para todo', ', la que uso en el iPhone15,', ' que me dio el técnico del banco ayer por la tarde cuando fui a la oficina',
    ', que es la que pusimos con Lucía el verano pasado,', ' (la del portátil de casa, la que me diste ayer por la noche en el bar)'],
  en: ['', ', by the way,', ', which Leo gave me yesterday,', ' (the one Marta set up)', ' that I use for everything', ', which I changed after the router reset last week,',
    ' that the bank technician gave me yesterday afternoon when I went to the office', ', the one I use on my Pixel8a,'],
}
/** Pieces of a longer aside (up to thirty words), none of them a frame. */
const PIECES: Record<Lang, string[]> = {
  es: ['me la dio Leo', 'ayer por la tarde', 'cuando fui a la oficina', 'después de cambiar el router', 'para que no se me olvide', 'como te conté la semana pasada',
    'en la casa de la playa', 'con Marta y Lucía', 'antes de irnos de viaje', 'sin decírselo a nadie', 'desde el iPhone15', 'la de casa'],
  en: ['Leo gave me', 'yesterday afternoon', 'when I went to the office', 'after the router reset', 'so I do not forget it', 'as I told you last week',
    'at the beach house', 'with Marta and Lucía', 'before our trip', 'on my Pixel8a', 'the home one'],
}

/** Devices and versions written without a space, where they are a thing or a place, never a value. */
const DEVICES: Record<Lang, string[]> = {
  es: [' en el iPhone15', ' desde el iPhone15', ' desde Windows11', ' en Windows11', ' en mi Pixel8a', ' con el MacBookAir2020', ' desde la tele LG OLED55C3',
    ' en el iPad10', ' desde macOS15', ' con mis AirPods2'],
  en: [' on my Pixel8a', ' from Windows11', ' on the MacBookAir2020', ' in macOS15', ' from my iPad10', ' on the LG TV OLED55C3', ' with my AirPods2'],
}

const QUESTIONS: Record<Lang, string[]> = {
  es: ['¿cuál es {L}?', '¿sabes cuál es {L}?', '¿me ayudas a cambiar {L}{D}?', '¿dónde guardo {L}?', '¿cada cuánto tengo que cambiar {L}?', '¿cómo recupero {L}{D}?',
    '¿tienes {L}?', '¿por qué no funciona {L}{D}?'],
  en: ['what is {L}?', 'how do I reset {L}{D}?', 'where should I keep {L}?', 'is {L} safe?', 'can you help me change {L}{D}?', 'do you know {L}?'],
}
const COMPLAINTS: Record<Lang, string[]> = {
  es: ['{L} no funciona{D}', 'no me acuerdo de {L}{D}', 'olvidé {L} otra vez', 'no puedo entrar con {L}{D}', '{L} no me deja entrar{D}', 'me pide {L} cada dos por tres{D}'],
  en: ["{L} doesn't work{D}", 'I forgot {L} again', "I can't sign in with {L}{D}", '{L} keeps failing{D}', 'it asks for {L} every time{D}'],
}
/** What she says of it instead of giving it: {L} feminine in Spanish, any in English. */
const DESCRIPTIONS: Record<Lang, string[]> = {
  es: ['{L} es larguísima', '{L} es muy larga', '{L} es segura', '{L} es la misma', '{L} es la de siempre', '{L} es la del banco', '{L} es la misma que la del correo',
    '{L} es incorrecta', '{L}: pendiente', '{L} tiene 12 caracteres', '{L} es de 8 caracteres', '{L}, por cierto, es muy corta', '{L} es demasiado débil'],
  en: ['{L} is too short', '{L} is the same as my email one', '{L} is wrong', '{L} is in the vault', '{L}: pending', '{L} has 12 characters', '{L} is case sensitive'],
}
const CRUX = ['la clave es {C}', 'para mí la clave es {C}', 'creo que la clave es {C}', 'la clave está en {C}', 'la clave: {C}', 'esto es clave', 'la comunicación es clave',
  'el respeto es la clave']
const CRUX_OF = ['madrugar', 'la constancia', 'la paciencia', 'entrenar cada día', 'no rendirse', 'dormir bien', 'el sofrito', 'la práctica', 'escuchar']
const KEEP_NOTHING: Record<Lang, string[]> = {
  es: ['guárdalo en el Cofre', 'sí, y guárdala en el Cofre', 'guarda {L} en el Cofre', 'añade {L} al Cofre cuando puedas', 'guarda la cuenta de Cuadernia en el Cofre'],
  en: ['save {L} in the vault', 'yes, and keep it in the vault', 'add {L} to the vault when you can'],
}
/** Changes that say when, why, how or for whom, not to what (a bare word after «a» or «to» is a value: D2). */
const CHANGE_NOTHING: Record<Lang, string[]> = {
  es: ['cambié {L} a última hora', 'recuérdame cambiar {L} a las 18:30', 'cambia {L} cuando puedas', 'cambié {L} por seguridad', 'cambié {L} por teléfono',
    'le cambié {L} a la cuenta de Cuadernia', 'cambié {L} al llegar a casa', 'cambié {L} a principios de mes'],
  en: ['I changed {L} to something safer', 'remind me to change {L} at 6pm', 'I changed {L} as a precaution', 'I reset {L} to log everyone out',
    'I changed {L} to a longer one', 'I reset {L} as soon as I got home'],
}
/** A key's look away from its label: in another sentence, on another line, past a long run of her words. */
const ANYWHERE: Record<Lang, string[]> = {
  es: ['{V}. Esa es {L}.', '{L}. {V}', '{L}\n\n{V}', '{L}, {F}, {V}', '{V} ← {L}'],
  en: ['{V}. That is {L}.', '{L}. {V}', '{L}\n\n{V}', '{L}, {F}, {V}'],
}

/**
 * The families the second review found (23 Nov), as frames of their own: several passwords at once, the credentials like
 * a password, a PIN with its article, a value in the next sentence or in brackets (held); a judgment, a device named in
 * a question, a change said with whom or when (hers). {P} several labels, {O} another credential, {V}/{W} values.
 */
const SEVERAL: Record<Lang, string[]> = { es: ['mis contraseñas', 'las contraseñas del trabajo', 'los PINs', 'las claves de las taquillas'], en: ['my passwords', 'the wifi passwords', 'our PINs'] }
const LIKE: Record<Lang, string[]> = {
  es: ['el CVV de la tarjeta', 'el PUK de la SIM', 'el código de la alarma', 'el código del garaje', 'la pass del wifi', 'mi número secreto', 'la combinación del candado'],
  en: ['my card CVC', 'the door code', 'the gate code', 'the wifi key', 'the lock combination', 'the client secret'],
}
const REVIEWED_HELD: Record<Lang, string[]> = {
  es: ['{P} son {V} y {W}', '{P}: {V}, {W}', '{O} es {V}', '{O}: {V}', '{O} es el {N}', 'Te paso {L}. Es {V}.', '{L} {lo} cambié ayer. Ahora es {V}', '{L} ({V}) no funciona',
    '{V}. Esa es {L}.', 'le puse de contraseña {V}'],
  en: ['{P} are {V} and {W}', '{P}: {V}, {W}', '{O} is {V}', 'Here is {L}. It is {V}.', 'I changed {L} yesterday. Now it is {V}', '{L} ({V}) does not work',
    '{V}. That is {L}.', 'make {L} {V}'],
}
const JUDGED: Record<Lang, string[]> = { es: ['horrible', 'pésima', 'imposible de recordar', 'kilométrica', 'demasiado floja', 'un engorro'], en: ['terrible', 'awful', 'impossible to remember', 'way too long', 'so annoying', 'outdated'] }
const REVIEWED_HERS: Record<Lang, string[]> = {
  es: ['{L} es {J}', '¿cuál es {L} de la red {D}?', '{L} del portátil {D} no la recuerdo', 'le cambié {L} a la cuenta de Cuadernia', 'cambié {L} por seguridad',
    'mi usuario es {U} y no recuerdo {L}'],
  en: ['{L} is {J}', 'what is {L} for network {D}?', 'I have a {D} and {L} prompt never ends', 'I changed {L} as a precaution', 'I changed {L} to protect the account',
    'my username is {U} and I forgot {L}'],
}
const NAMED = ['Vodafone-5G-3F2A', 'MacBookPro2019', 'Pixel8a', 'WLAN_7F3C', 'OLED55C3']
const USERS = ['ana_2024', 'leo_1990', 'marta88']

const PREFIX: Record<Lang, string[]> = { es: ['', '', 'Oye, ', 'Faro, ', 'Hola Faro! '], en: ['', '', 'Hey, ', 'Faro, ', 'By the way, '] }
const SUFFIX = ['', '', '.', '!', ' 🙂', '\n']

export function buildSentences(seed: number, count: number): Built[] {
  const r = random(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const out: Built[] = []
  const labelOf = (lang: Lang, fem?: boolean, bare = false) => pick(LABELS.filter((l) => l.lang === lang && (bare || !l.bare) && (fem === undefined || l.fem === fem)))
  const longAside = (lang: Lang) => {
    const pieces: string[] = []
    for (let n = 1 + Math.floor(r() * 5); n > 0; n--) pieces.push(pick(PIECES[lang]))
    return (lang === 'es' ? ', que ' : ', which ') + pieces.join(' ') + ','
  }
  const finish = (lang: Lang, text: string) => {
    let s = pick(PREFIX[lang]) + text
    if (r() < 0.5) s = s.replace(/^[¿¡]?\p{L}/u, (c) => c.toUpperCase())
    return /[?.!]$/u.test(s) ? s : s + pick(SUFFIX)
  }
  const fill = (template: string, label: Label, more: Record<string, string> = {}) => {
    let s = template.replace('{L}', label.text).replace('{lo}', label.fem ? 'la' : 'lo')
    for (const [k, v] of Object.entries(more)) s = s.replace(`{${k}}`, v)
    return s
  }
  while (out.length < count) {
    const lang: Lang = r() < 0.55 ? 'es' : 'en'
    const roll = r()
    if (r() < 0.12) {
      // The second review's families: a value in its frame, or her words about one.
      const plainWords = VALUES.plain.slice(0, 13).filter((v) => v !== 'hola')
      const value = pick([...plainWords, ...VALUES.key]), other = pick(plainWords)
      const fields = { V: value, W: other, N: pick(['7391', '0482', '915273']), P: pick(SEVERAL[lang]), O: pick(LIKE[lang]), J: pick(JUDGED[lang]), D: pick(NAMED), U: pick(USERS) }
      if (roll < 0.5) {
        const frame = pick(REVIEWED_HELD[lang])
        const label = /\{L\}/u.test(frame) ? labelOf(lang) : LABELS[0]!
        // A plain word after «make» or before «Esa es» is the value only in its own small frame, not after an aside.
        out.push({ text: finish(lang, fill(frame, label, fields).replace(/^./u, (c) => (frame.startsWith('{V}') ? c.toUpperCase() : c))), held: true, family: 'second review: value' })
      } else {
        const frame = pick(REVIEWED_HERS[lang])
        const label = lang === 'es' && frame.includes('{J}') ? labelOf('es', true) : labelOf(lang)
        const gate = GATE_PARTS.has(frame) || (frame.includes('{J}') && GATE_PARTS.has(fields.J))
        out.push({ text: finish(lang, fill(frame, label, fields)), held: false, family: 'second review: hers', ...(gate ? { gate } : {}) })
      }
      continue
    }
    if (roll < 0.4) {
      const frame = pick(FRAMES.filter((f) => f.lang === lang))
      const label = lang === 'es' && r() < 0.12 ? LABELS.find((l) => l.bare)! : labelOf(lang)
      const kind = pick(frame.kinds)
      let aside = frame.aside ? (r() < 0.25 ? longAside(lang) : pick(ASIDES[lang])) : ''
      // Before a «:» an aside ends without its comma («mi contraseña, por cierto: perro»).
      if (frame.text.includes('{A}:')) aside = aside.replace(/,$/u, '')
      const value = pick(VALUES[kind])
      const text = finish(lang, fill(frame.text, label, { A: aside, V: value }))
      // D3: a bare «la clave» is the crux before a plain word or phrase, unless a verb puts it to use or hands it over, or
      // an aside says whose it is or who gave it («la clave, que me dio Leo ayer, es…»).
      const crux = label.bare && !frame.verb && (kind === 'plain' || kind === 'phrase') && (aside === '' || aside === ', por cierto' || aside === ', por cierto,')
      // So is a phrase that opens with a verb and its object after «to» («I changed my password to let me in»): it reads as
      // a purpose, as «to protect the account» does.
      const ambiguous = (lang === 'es' && / a \{V\}/u.test(frame.text) && /^(?:el|la|los|las|todos|todas|mi|the|all) /u.test(value))
        || (lang === 'en' && / to \{V\}/u.test(frame.text) && /^let me /u.test(value))
      out.push({ text, held: !crux, family: crux ? 'bare clave, plain value' : `value after its frame (${kind})`, pin: /PIN/u.test(label.text), ...(ambiguous ? { ambiguous } : {}) })
    } else if (roll < 0.5) {
      const label = labelOf(lang)
      const filler: string[] = []
      for (let n = Math.floor(r() * 6); n > 0; n--) filler.push(pick(PIECES[lang]))
      const text = finish(lang, fill(pick(ANYWHERE[lang]), label, { V: pick(VALUES.key), F: filler.join(' ') || pick(PIECES[lang]) }))
      out.push({ text, held: true, family: 'key look away from its label', pin: /PIN/u.test(label.text) })
    } else if (roll < 0.6) {
      const device = r() < 0.6 ? pick(DEVICES[lang]) : ''
      const frame = pick(QUESTIONS[lang])
      const gate = !!device && frame.includes('{D}')
      out.push({ text: finish(lang, fill(frame, labelOf(lang), { D: device })), held: false, family: device ? 'question, device named' : 'question', ...(gate ? { gate } : {}) })
    } else if (roll < 0.72) {
      const device = r() < 0.7 ? pick(DEVICES[lang]) : ''
      const frame = pick(COMPLAINTS[lang])
      const gate = (!!device && frame.includes('{D}')) || GATE_PARTS.has(frame)
      out.push({ text: finish(lang, fill(frame, labelOf(lang), { D: device })), held: false, family: device ? 'complaint, device named' : 'complaint', ...(gate ? { gate } : {}) })
    } else if (roll < 0.82) {
      const label = lang === 'es' ? labelOf('es', true) : labelOf('en')
      const frame = pick(DESCRIPTIONS[lang])
      out.push({ text: finish(lang, fill(frame, label)), held: false, family: 'description', ...(GATE_PARTS.has(frame) ? { gate: true } : {}) })
    } else if (roll < 0.88) {
      out.push({ text: finish('es', pick(CRUX).replace('{C}', pick(CRUX_OF))), held: false, family: 'clave as the crux' })
    } else if (roll < 0.94) {
      out.push({ text: finish(lang, fill(pick(KEEP_NOTHING[lang]), labelOf(lang))), held: false, family: 'keep order with no value' })
    } else {
      const frame = pick(CHANGE_NOTHING[lang])
      out.push({ text: finish(lang, fill(frame, labelOf(lang))), held: false, family: 'change with no value', ...(GATE_PARTS.has(frame) ? { gate: true } : {}) })
    }
  }
  return out
}
