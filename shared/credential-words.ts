/*
 * The words that say nothing of a credential's value, in closed classes, for the reading of her words (vault-chat.ts):
 * the verbs that act on a password, a PIN or a code without giving it, written out in all their forms; the words of
 * time; and the few words that describe a password. Each class is small and is what it is by what its words mean, not
 * by a sentence of a test. Words are in their plain form: lower case, no accents, «’» as «'».
 *
 * Shared by the server and the apps: no imports, and every lookup is a set's.
 */

const words = (list: string) => list.split(/\s+/u).filter(Boolean)

/*
 * Spanish verbs, by their infinitive: `cambiar`, or `pedir:pid` with the other stems its forms take (a changed vowel, a
 * changed letter before «e», an irregular past), `>stem` for a future of its own, and `|forms` that no stem gives.
 * Every stem of two letters or more takes every ending of its conjugation: a few made-up forms come with it («pedamos»
 * beside «pidamos»), which nobody writes, so they name nothing else. A verb of a shorter stem (dar, ser, ver, ir) has its
 * forms written out, so that «de», «en» or «a» stay the words they are.
 */
const ES_VERBS = [
  // Telling it, asking for it, giving it, sending it.
  'decir:dig,dic,dij,>dir|dicho dicha dichos dichas di', 'dar|doy das da damos dais dan di diste dio dimos disteis dieron de des demos deis den diera dieras dieran dando dado dada dados dadas',
  'pasar', 'mandar', 'enviar', 'compartir', 'pedir:pid', 'preguntar', 'solicitar', 'exigir:exij', 'requerir:requier,requir', 'confirmar', 'dictar', 'avisar',
  'indicar:indiqu', 'mencionar', 'renombrar',
  'prestar', 'dejar', 'recordar:recuerd',
  // Keeping it, noting it, finding it, losing it.
  'guardar', 'apuntar', 'anotar', 'almacenar', 'registrar', 'anadir', 'agregar:agregu', 'quitar', 'borrar', 'eliminar', 'copiar', 'pegar:pegu',
  'buscar:busqu', 'encontrar:encuentr', 'perder:pierd', 'recuperar', 'restaurar', 'repetir:repit', 'duplicar:dupliqu', 'tener:tien,teng,tuv,>tendr|ten',
  // What it holds, as a form asks for it.
  'llevar', 'contener:contien,contuv,>contendr', 'incluir:incluy',
  // Using it, typing it, entering with it.
  'usar', 'reusar', 'utilizar:utilic', 'reutilizar:reutilic', 'poner:pong,pus,>pondr|puesto puesta puestos puestas pon', 'meter', 'escribir|escrito escrita escritos escritas', 'teclear',
  'introducir:introduzc,introduj', 'entrar', 'acceder', 'iniciar', 'probar:prueb', 'intentar', 'rellenar', 'marcar:marqu',
  // Changing it, making one.
  'cambiar', 'sustituir:sustituy', 'reemplazar:reemplac', 'actualizar:actualic', 'restablecer:restablezc', 'resetear', 'configurar', 'modificar:modifiqu', 'renovar:renuev', 'generar', 'crear',
  'elegir:elig,elij', 'escoger:escoj', 'inventar', 'hacer:hag,hic,hiz,>har|hecho hecha hechos hechas haz', 'quedar', 'convertir:conviert,convirt',
  // Knowing it, remembering it, forgetting it, getting it wrong.
  'saber:se,sep,sup,>sabr', 'conocer:conozc', 'acordar:acuerd', 'olvidar', 'equivocar:equivoqu',
  // Seeing it, showing it, receiving it.
  'ver|veo ves ve vemos veis ven vi viste vio vimos visteis vieron veia veias veiamos veian vea veas veamos vean viera vieras vieran viendo visto vista vistos vistas vere veras vera veremos veran veria verias verian', 'mirar', 'mostrar:muestr', 'ensenar', 'aparecer:aparezc', 'salir:salg,>saldr|sal', 'llegar:llegu', 'recibir',
  // Whether it works, its life.
  'funcionar', 'ir|voy vas va vamos vais van fui fuiste fue fuimos fueron iba ibas ibamos iban vaya vayas vayamos vayan ve id yendo ido', 'servir:sirv',
  'valer:valg,>valdr', 'fallar', 'aceptar', 'rechazar:rechac', 'caducar:caduqu', 'expirar', 'vencer:venz', 'bloquear', 'desbloquear', 'activar',
  'desactivar', 'verificar:verifiqu', 'comprobar:comprueb', 'revisar', 'validar', 'cerrar:cierr', 'abrir|abierto abierta',
  // What can happen to it.
  'filtrar', 'robar', 'hackear', 'comprometer', 'exponer:expong,expus,>expondr|expuesto expuesta', 'revocar:revoqu', 'cifrar', 'encriptar', 'proteger:protej', 'ocultar',
  // Asking for help with it, wanting, needing.
  'ayudar', 'querer:quier,quis,>querr', 'necesitar', 'poder:pued,pud,>podr',
  // The verbs that carry a sentence.
  'ser|soy eres es somos sois son era eras eramos erais eran fui fuiste fue fuimos fuisteis fueron sere seras sera seremos sereis seran seria serias seriamos serian sea seas seamos seais sean fuera fueras fueramos fueran se sed siendo sido',
  'estar:estuv|estoy estas esta estamos estais estan este estes esten', 'haber:hub,>habr|he has ha hemos habeis han hay haya hayas hayamos hayan',
  'deber', 'soler:suel', 'seguir:sig,sigu', 'volver:vuelv|vuelto vuelta', 'acabar',
]

const ES_ENDINGS: Record<string, string> = {
  ar: 'o as a amos ais an e aste o asteis aron aba abas abamos abais aban es emos eis en ara aras aramos arais aran ad ar ando ado ada ados adas',
  er: 'o es e emos eis en i iste io imos isteis ieron ia ias iamos iais ian a as amos ais an iera ieras ieramos ierais ieran ed er iendo ido ida idos idas',
  ir: 'o es e imos is en i iste io isteis ieron ia ias iamos iais ian a as amos ais an iera ieras ieramos ierais ieran id ir iendo ido ida idos idas',
}
const ES_FUTURE = words('e as a emos eis an ia ias iamos iais ian')

/** English verbs: `change`, or `choose:chose,chosen` with the forms no ending gives. */
const EN_VERBS = [
  'ask tell:told say:said give:gave,given send:sent share pass request require need want confirm remind let lend:lent notify warn mention rename',
  'keep:kept save store note write:wrote,written copy paste add remove delete find:found lose:lost look search have:had,has get:got,gotten recover restore retrieve',
  'use reuse enter type input put log sign access try fill click tap press hit',
  'change replace swap reset set update renew rotate generate create make:made choose:chose,chosen pick invent switch turn do:did,done,does',
  'know:knew,known remember recall forget:forgot,forgotten guess',
  'see:saw,seen show:shown receive arrive appear',
  'work fail accept reject expire lock unlock block enable disable verify check validate stop break:broke,broken repeat duplicate contain include hash salt',
  'leak steal:stole,stolen hack compromise expose revoke encrypt protect hide:hid,hidden',
  'help go:went,gone be:am,is,are,was,were,been,being',
]

/** Every form of each verb, by its infinitive or base. */
const FORMS = new Map<string, string[]>()
for (const spec of ES_VERBS) {
  const [head = '', listed = ''] = spec.split('|')
  const [infinitive = '', extra = ''] = head.split(':')
  const stems = [infinitive.slice(0, -2)]
  const futures = [infinitive]
  for (const s of extra.split(',').filter(Boolean)) (s.startsWith('>') ? futures : stems).push(s.replace(/^>/u, ''))
  const out = new Set<string>(words(listed))
  for (const stem of stems.filter((x) => x.length >= 2)) for (const e of words(ES_ENDINGS[infinitive.slice(-2)] ?? '')) out.add(stem + e)
  for (const f of futures) for (const e of ES_FUTURE) out.add(f + e)
  FORMS.set(infinitive, [...out])
}
const EN_BASES = new Set<string>()
for (const spec of EN_VERBS.flatMap(words)) {
  const [base = '', irregular = ''] = spec.split(':')
  const stem = base.replace(/e$/u, '')
  const last = base.at(-1) ?? ''
  EN_BASES.add(base)
  FORMS.set(base, [base, `${base}s`, `${base}es`, `${base}d`, `${base}ed`, `${stem}ing`, `${base}ing`, `${base}${last}ed`, `${base}${last}ing`,
    base.replace(/y$/u, 'ies'), base.replace(/y$/u, 'ied'), ...irregular.split(',').filter(Boolean)])
}
const formsOf = (lemmas: string) => new Set(words(lemmas).flatMap((l) => FORMS.get(l) ?? []))

const ES_FORMS = new Set(ES_VERBS.flatMap((spec) => FORMS.get(spec.split(/[:|]/u)[0]!) ?? []))
/** English forms: those of each base, and the contractions and modals of the verbs that carry a sentence. */
const EN_FORMS = new Set([...[...EN_BASES].flatMap((b) => FORMS.get(b)!), ...words(`i'm you're we're they're it's that's what's where's there's here's
  who's how's let's i've you've we've they've i'll you'll he'll she'll it'll we'll they'll i'd you'd he'd she'd we'd they'd isn't aren't wasn't weren't
  don't doesn't didn't can't won't wouldn't shouldn't couldn't haven't hasn't hadn't mustn't will would shall should can could may might must ought
  gonna wanna`)])

/** Verbs that put a password to use, keep it or hand it over: the words right after their label may be its value. */
const USE = formsOf('entrar usar utilizar teclear probar intentar guardar agregar anadir apuntar anotar pasar mandar enviar poner meter acceder escribir introducir use enter type try put input write save store add keep send give log sign')
/** Verbs that change it: after them «a», «por», «to» or «as» may bring its new value. */
const CHANGE = formsOf('cambiar sustituir reemplazar actualizar restablecer resetear configurar modificar poner quedar dejar convertir set reset change replace swap update switch turn make')
/** Verbs of becoming: after them «en» brings the value («quedó en 0007»), not a place. */
const BECOMES = formsOf('quedar convertir')
const SET = formsOf('set')

/** The pronouns Spanish joins to a verb («cámbiala», «pídesela», «dímelo»), up to two. */
const CLITIC = /(?:me|te|se|le|les|lo|la|los|las|nos|os)$/u
/** Orders of two letters with their pronouns («dime», «dale», «dámelo»): a stem shorter than three letters takes none, so «vela» is a word. */
const SHORT_ORDERS = new Set(words('dime dimelo dimela dimelos dimelas dile dilo dila dale dales dame damelo damela dalo dala daselo dasela vete'))

/** The form without the pronouns Spanish joins to it, when what is left is a form of `set` («cámbiala» → «cambia»). */
function bareForm(w: string, set: Set<string>): string | null {
  if (set.has(w)) return w
  let v = w
  for (let n = 0; n < 2; n++) {
    const m = CLITIC.exec(v)
    if (!m || m.index < 3) return null
    v = v.slice(0, m.index)
    if (set.has(v)) return v
  }
  return null
}

/**
 * A form of a verb that acts on a credential without giving its value (asking for it, telling it, keeping it, using
 * it, changing it, knowing or forgetting it, seeing it, whether it works or expires, what can happen to it, helping with
 * it) or of a verb that carries a sentence, with the pronouns Spanish joins to it.
 */
export const actsOn = (w: string): boolean => EN_FORMS.has(w) || SHORT_ORDERS.has(w) || bareForm(w, ES_FORMS) !== null
/** A form of a verb that puts it to use, keeps it or hands it over («entra», «pásamela», «type»). */
export const usesIt = (w: string): boolean => bareForm(w, USE) !== null
/** A form of a verb that changes it («cambié», «cámbiala», «set», «made»). */
export const changesIt = (w: string): boolean => bareForm(w, CHANGE) !== null
/** A form of «quedar» or «convertir». */
export const becomes = (w: string): boolean => BECOMES.has(w)
/** A form of «set», whose «as» brings a value. */
export const setsIt = (w: string): boolean => SET.has(w)

/** What was done to it, or is being done: a participle or a gerund of a verb that acts on one («caducada», «guardado», «escrita», «expired», «forgotten», «locked», «working»). */
export const doneTo = (w: string): boolean =>
  (bareForm(w, ES_FORMS) !== null && /(?:ad[ao]s?|id[ao]s?|ando|iendo|(?:puest|escrit|vist|hech|dich|abiert|vuelt|expuest)[ao]s?)$/u.test(w))
  || (EN_FORMS.has(w) && (/(?:ed|en|ing)$/u.test(w) || /^(?:kept|lost|made|found|sent|said|told|shown|known|got|set|put|done|seen|hid)$/u.test(w)))

/** Words of time: when something happened to it, for how long, how often. */
const TIME = new Set(words(`hoy ayer manana anoche anteayer ahora luego despues antes pronto tarde temprano siempre enseguida ya rato ratos momento
  momentos vez veces dia dias semana semanas mes meses ano anos hora horas minuto minutos segundo segundos mediodia medianoche madrugada noche noches
  finde lunes martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre
  diciembre diario semanal mensual anual today tomorrow yesterday tonight now later soon earlier before after always again once twice ago day days
  week weeks month months year years hour hours minute minutes second seconds morning mornings afternoon evening evenings night nights noon midnight
  weekend weekends monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october
  november december time times moment moments while often sometimes usually daily weekly monthly yearly media cuarto half quarter am pm`))
/** The months: a number before or after one is its day. */
const MONTH = new Set(words(`enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre january february march
  april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec`))
/** What a number before it counts in time: «cada 90 días», «in 3 days», «tres veces». */
const TIME_UNIT = new Set(words('vez veces dia dias semana semanas mes meses ano anos hora horas minuto minutos segundo segundos time times day days week weeks month months year years hour hours minute minutes second seconds min mins'))

export const isTimeWord = (w: string): boolean => TIME.has(w)
export const isMonth = (w: string): boolean => MONTH.has(w)
export const isTimeUnit = (w: string): boolean => TIME_UNIT.has(w)

/**
 * What a password is like, said without giving it: its length, its strength, its age, whether it is the same as
 * another, the usual one, right or wrong, hard or easy, what she thinks of it in a word («horrible»), its state as a
 * form shows it («pendiente», «n/a»). Spanish ones in their gender and number.
 */
const DESCRIBE_ES_GENDER = words(`larg cort segur insegur nuev viej antigu mism distint correct incorrect equivocad errone valid invalid buen mal sencill
  complicad complej aleatori unic tipic obvi rar pesim necesari obligatori propi verdader fals vaci complet ciert ocult privad robust desconocid
  list alfanumeric numeric`)
const DESCRIBE_ES = words(`debil fuerte actual anterior diferente igual habitual usual facil dificil simple temporal provisional horrible terrible
  fatal pendiente vigente opcional personal principal original real comun`)
const DESCRIBE_EN = words(`long short safe unsafe secure insecure weak strong new old current previous former same different usual wrong right correct
  incorrect valid invalid good bad hard difficult easy simple complicated complex random temporary unique typical obvious weird strange terrible
  horrible awful pending required optional missing empty blank fine default main personal real original actual okay ok n/a na tbd null nil none
  undefined unset redacted better best worse worst hidden private robust unknown ready alphanumeric numeric`)
const DESCRIBE = new Set([...DESCRIBE_ES_GENDER.flatMap((s) => ['a', 'o', 'as', 'os'].map((e) => s + e)), ...DESCRIBE_ES.flatMap((w) => [w, `${w}s`, `${w}es`]), ...DESCRIBE_EN])

/**
 * A word that describes a password (DESCRIBE), or its degree or manner made on one of them: «larguísima» (larga),
 * «cortita» (corta), «correctamente» (correcta), «longer», «safest», «securely»: an ending counts only on a stem of the
 * class, never alone, so a name with the same ending is still a word.
 */
export function describesIt(w: string): boolean {
  if (DESCRIBE.has(w)) return true
  const m = /^(\p{L}{2,}?)(?:isim[ao]s?|it[ao]s?|mente|ly|er|est|r|st)$/u.exec(w)
  if (!m) return false
  const stem = m[1]!.replace(/qu$/u, 'c').replace(/gu$/u, 'g')
  return [stem, `${stem}a`, `${stem}o`, `${stem}e`, stem.replace(/i$/u, 'y'), stem.replace(/(\p{L})\1$/u, '$1')].some((x) => DESCRIBE.has(x))
}
