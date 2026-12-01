import { createHmac, randomBytes } from 'node:crypto'
import { siteOf } from './provenance.ts'

/*
 * One-time codes that reached her own channels (Mensajes, her mail, WhatsApp, Telegram) and that Faro read there with
 * its own tools (tools/apple.ts, a mail connector, a window of those apps through tools/computer.ts, their pages in a
 * browser), kept for the conversation that read them, each with who sent it. In «Automático» such a code may go,
 * whole, into a code's field of the place that sent it (tools/browser.ts, tools/computer.ts): a mail's, the site of
 * its sender's address; an SMS's, a site or an app the message itself names. Anywhere else it is not typed, nor
 * passed on (masked-secrets.ts, whole-mac.ts): a page that asks for «the code you just got» is how another site's
 * sign-in is finished somewhere else.
 *
 * What a web page or someone else's document shows is never kept here: a code read there is the page's to give, not
 * hers. A code whose message is about money (confirming a payment or a transfer) is kept as nobody's to ask for: that
 * one stays hers to type, and leaves through nothing either. Only keyed digests, only in memory: typed for fifteen
 * minutes, kept from leaving for a day.
 */

const KEY = randomBytes(32)
const digest = (s: string) => createHmac('sha256', KEY).update(s).digest('base64')
/**
 * A quick keyed hash beside each code's digest (FNV-1a from a random start): a long text is looked through for her
 * codes at every run of digits, and a digest at each made one full of numbers slow to judge. The digest is computed
 * only for a form whose quick hash a kept code has. In memory only, as the digests are.
 */
const QUICK_START = randomBytes(4).readUInt32LE(0)
const quickOf = (s: string, from = 0, to = s.length) => {
  let h = QUICK_START
  for (let i = from; i < to; i++) h = Math.imul(h ^ s.charCodeAt(i), 16_777_619)
  return h >>> 0
}

/** How long a code read in her channels may still be typed. */
export const HER_CODE_MS = 15 * 60_000
/** How long it is kept: too old to be typed, it still leaves through nothing. */
export const HER_CODE_KEPT_MS = 24 * 3_600_000
/** A conversation keeps this many codes. */
const KEPT = 400

const START = String.raw`(?<![\p{L}\p{N}])`
const END = String.raw`(?![\p{L}\p{N}])`
/** Four to eight digits in a run. */
const DIGITS = new RegExp(`${START}\\d{4,8}${END}`, 'gu')
/** Six or eight digits in two groups a space or a hyphen apart («123 456», «1234-5678»). */
const GROUPED = new RegExp(`${START}(?:\\d{3}[ -]\\d{3}|\\d{4}[ -]\\d{4})${END}`, 'gu')
/** Capitals and digits, in one group or in two with a hyphen («X7K9Q2», «AB12-CD34»). */
const MIXED = new RegExp(`${START}[A-Z0-9]{2,8}(?:-[A-Z0-9]{2,8})?${END}`, 'gu')
/** Words that say a code is being given (es/en): no run of digits or capitals is a code without one beside it. */
const CODE_WORD_SRC = String.raw`(?:c[oó]digos?|codes?|verificaci[oó]n|verification|otp|pin|passcode|clave|token|contrase[ñn]a (?:de un solo uso|temporal)|one[- ]time password)`
const CODE_WORD = new RegExp(`${START}${CODE_WORD_SRC}${END}`, 'iu')
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * A sentence that gives a code without calling it one, around the code itself, with what it is for after it or before
 * it: «Usa 482913 para iniciar sesión», «Use 482913 to sign in», «Escribe 482913 para continuar», «Para entrar usa
 * 482913».
 */
const PURPOSE = `(?:iniciar sesi[oó]n|entrar|acceder|verificar|confirmar|aprobar|autorizar|continuar|completar|desbloquear|sign in|log in|verify|confirm|approve|authori[sz]e|continue|complete|unlock)`
const GIVEN = [
  `(?:usa|utiliza|introduce|ingresa|escribe|use|enter|type)\\s+[*_«"'\`“‘\\[(]*`,
  `[*_»"'\`”’\\])]*\\s+(?:para|to)\\s+${PURPOSE}`,
]
const GIVEN_AFTER_PURPOSE = `(?:para|to)\\s+${PURPOSE}[^.!?\\n]{0,40}?\\s(?:usa|utiliza|introduce|ingresa|escribe|use|enter|type)\\s+[*_«"'\`“‘\\[(]*`
/** A verb that gives the code right after it: «usa 482913 para…», «Use 482913 as your code». */
const GIVE_VERB = /(?<![\p{L}\p{N}])(?:usa|utiliza|introduce|ingresa|escribe|pon|use|enter|type|set)\s+[*_«"'`“‘\[(]*$/iu
/** Whether what a message says around `code` (digits, capitals, a space or a hyphen) gives it as one. */
const givesCode = (said: string, code: string) => CODE_WORD.test(said) || new RegExp(`${START}${GIVEN[0]}${escapeRegex(code)}${GIVEN[1]}${END}|${START}${GIVEN_AFTER_PURPOSE}${escapeRegex(code)}${END}`, 'iu').test(said)
/** A code that is something else's (a postcode, a discount, a parcel, a booking): typed as any other text. */
const OTHER_CODE = new RegExp(
  `${START}(?:c[oó]digos? (?:de |del |de la )?(?:postal|descuento|promoci[oó]n|promocional|promo|cup[oó]n|reserva|seguimiento|pedido|cliente|referencia|invitaci[oó]n|barras)|` +
    `(?:zip|postal|post|promo|promotional|discount|coupon|voucher|tracking|booking|reservation|order|reference|referral|invite|area|country) codes?)${END}`,
  'iu',
)
const CURRENCY = 'eur|usd|pen|mxn|gbp|ars|cop|clp'
/**
 * Words about money (es/en), an amount with its currency (before it or after it), or a word that is about money only
 * beside a figure («Total: 1,299.00», «envío de 500», «recarga de 20»; never «un total de 3 intentos», «in order to»,
 * «recarga la página»): what a code beside them confirms is a payment or a transfer. An amount is read from where its
 * figure begins, never again from each of its digits: a run of digits anyone can send is read once.
 */
const MONEY = new RegExp(
  `${START}(?:compras?|pagos?|pagar|transferencias?|transferir|cargos?|importe|montos?|retiros?|retirar|dep[oó]sitos?|bizum|yapeos?|yapear|operaci[oó]n|operaciones|transacci[oó]n|transacciones|firmar|firmas?|donar|donaci[oó]n|donaciones|` +
    `beneficiari[oa]s?|dinero|iban|n[uú]mero de cuenta|cobros?|cobrar|recibos?|domiciliaci[oó]n(?:es)?|suscripci[oó]n(?:es)?|reembolsos?|` +
    `purchases?|payments?|pay|transfers?|transactions?|withdrawals?|charges?|subscriptions?|checkout|refunds?|apple pay|google pay|3-?d ?secure|payees?|money|zelle|venmo|wire|account number)${END}|` +
    String.raw`(?:[€$£]|S\/\.?)\s?\d|` +
    `${START}(?:${CURRENCY})\\s?\\d|` +
    String.raw`(?<![\d.,])[.,]*\d[\d.,]*\s?(?:€|` + CURRENCY + String.raw`|euros?|d[oó]lares|dollars?|soles|pesos)` +
    `${END}|` +
    `${START}(?:(?:amount|total)\\s*[:=]\\s*|amount of\\s+|(?:env[ií]os?|[oó]rden(?:es)?|orders?|recargas?) (?:de|por|of|for)\\s+)\\d`,
  'iu',
)

/** Whether a text (an SMS, what a page shows) is about money: a code typed there confirms it, and that is hers to do. */
export const saysMoney = (text: unknown): boolean => MONEY.test(String(text ?? ''))

/** Space within a line. */
const SPACE = '[ \\t\\u00a0]*'
const HSPACE = '[ \\t\\u00a0]+'
const YEAR = '(?:19|20)\\d{2}'
const MONTH = '(?:0?[1-9]|1[0-2])'
const DAY = '(?:0?[1-9]|[12]\\d|3[01])'
const MONTH_NAME =
  '(?:ene(?:ro)?|jan(?:uary)?|feb(?:rero|ruary)?|mar(?:zo|ch)?|abr(?:il)?|apr(?:il)?|mayo?|jun(?:io|e)?|jul(?:io|y)?|ago(?:sto)?|aug(?:ust)?|' +
  'sep(?:t(?:iembre|ember)?)?|set(?:iembre)?|oct(?:ubre|ober)?|nov(?:iembre|ember)?|dic(?:iembre)?|dec(?:ember)?)'
const MONTH_NO_BARE_SET =
  '(?:ene(?:ro)?|jan(?:uary)?|feb(?:rero|ruary)?|mar(?:zo|ch)?|abr(?:il)?|apr(?:il)?|mayo?|jun(?:io|e)?|jul(?:io|y)?|ago(?:sto)?|aug(?:ust)?|' +
  'sep(?:t(?:iembre|ember)?)?|setiembre|oct(?:ubre|ober)?|nov(?:iembre|ember)?|dic(?:iembre)?|dec(?:ember)?)'
const MONTH_EN =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
/** A zone after a time: «-05:00», «+0100», «UTC+0000», «GMT-0500». Only real UTC offset minutes (00, 30, 45). */
const ZONE_FOUR = String.raw`[+-](?:0\d|1[0-4]):?(?:00|30|45)`
const ZONE = String.raw`[+-](?:0\d|1[0-4])(?::?(?:00|30|45))?`
const TZ_ZONE = String.raw`(?:UTC|GMT)[+-](?:0?\d|1[0-4])(?::?(?:00|30|45))?`
const AMPM = String.raw`[ \t]+(?:AM|PM|a\.?m\.?|p\.?m\.?)`
/** A time of day, with its seconds, meridiem, and zone or not: «08:39», «08:39 AM -0500», «08:39:00.000Z», «13:39:00 UTC+0000». */
const TIME =
  String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?:` +
  String.raw`:[0-5]\d(?:[.,]\d{1,9})?(?:(?:${AMPM})? ?(?:Z|${TZ_ZONE}|${ZONE})(?![\p{L}\p{N}]))?` +
  '|' +
  String.raw`(?:(?:${AMPM})? ?(?:Z|${TZ_ZONE}|${ZONE_FOUR})|${AMPM}(?![\p{L}\p{N}])|${ZONE})(?![\p{L}\p{N}])` +
  ')?'
/**
 * Dates with their year whole and times of day, as anyone writes them: «2026-03-12T08:39:00-05:00», «12/03/2026»,
 * «03/12/2026», «12.03.2026», «20260312T0839», «12 de marzo de 2026», «Mar 12, 2026», «08:39». A year of two digits
 * is not one of them: «26-03-12» is as much a code in three pieces; nor is a bare month name before a PIN («Hola
 * Julio, 2048», «Hi April, 2048», «Hi June, 1987»), English «set» («Step 2 set 2048», «Set 2, 2048»), or an
 * alphanumeric code starting with a year or offset («2026AB», «UTC+05A9B2»).
 */
const WHEN = [
  new RegExp(String.raw`(?<!\p{N})${YEAR}([-/.])${MONTH}\1${DAY}(?:[T \t\u00a0]${TIME})?(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<!\p{N})(?:${DAY}([-/.])${MONTH}\1|${MONTH}([-/.])${DAY}\2)${YEAR}(?:[T \t\u00a0,]+${TIME})?(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<!\p{N})${YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])(?:[0-5]\d){0,2}(?:Z|${ZONE})?(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<!\p{N})\d{1,2}º?(?:${HSPACE}de${HSPACE}(?:set\.?(?![\p{L}\p{N}])|${MONTH_NO_BARE_SET})|[-/.](?:set\.?(?![\p{L}\p{N}])|${MONTH_NO_BARE_SET})|${HSPACE}${MONTH_NO_BARE_SET})(?![\p{L}\p{N}])\.?(?:${HSPACE}(?:del?${HSPACE})?|[-/.])${YEAR}(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<!\p{N})\d{1,2}(?:st|nd|rd|th)?${HSPACE}(?:of${HSPACE})?${MONTH_EN}(?![\p{L}\p{N}])\.?(?:${HSPACE}|${SPACE},${HSPACE})${YEAR}(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<!\p{L})${MONTH_NO_BARE_SET}(?!\p{L})\.?(?:${HSPACE}(?:de${HSPACE})?|${SPACE},${HSPACE}|[-/])\d{1,2}(?:st|nd|rd|th|º)?(?:${HSPACE}(?:del?${HSPACE})?|${SPACE},${HSPACE}|[-/.])${YEAR}(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<!\p{L})${MONTH_NAME}(?!\p{L})\.?${HSPACE}del?${HSPACE}${YEAR}(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?<![\p{N}:])${TIME}(?![\p{L}\p{N}:])`, 'giu'),
]
/**
 * What an id is of, when the number follows it: an order, a booking, a shipment, a flight, a customer, an operation, or
 * a place in a building or a vehicle («pedido 55120934», «order #5512», «operación: 55120934», «Habitación 1203»).
 */
const ID_OF =
  '(?:pedido|orden|order|reserva|booking|env[ií]o|shipment|vuelo|flight|cliente|customer|seguimiento|tracking|operaci[oó]n|operation|transacci[oó]n|transaction|' +
  'habitaci[oó]n|room|sala|hall|planta|floor|piso|puerta|gate|asiento|seat|and[eé]n|platform|lote|batch|oficina|office|tienda|store|shop|sucursal|branch|' +
  'mesa|table|turno|punto|locker|taquilla)'
/** What is only ever followed by an id, with a colon or not (never «Apple ID: 482913»). */
const ID = String.raw`(?:ref(?:erencia|erence)?|(?<!apple${HSPACE})id|ticket|factura|invoice|expediente|localizador)`
/** How a number is called one: «nº», «no.», «nro.», «número», «number», «#». */
const NUMBER_MARK = '(?:n[º°]|n\\.\\s?º|no\\.|nro\\.?|n[uú]m(?:ero)?\\.?|number|#)'
/** A phone's digits, in groups or not, with its area in matched brackets or not (never crossing an unmatched «)»). */
const PHONE = String.raw`(?:\(\+?\d{1,4}\)|\+?\d{1,12})(?:[ .-](?:\(\d{1,4}\)|\d{1,8}))*`
/**
 * What a message about a code shows that is never one: when it was sent, a year of its copyright, a decimal amount
 * with its currency on the same line, or the end of a card (never unlabelled Markdown «**4829**» or «XX4829»). International
 * phones live in BESIDE_A_CODE so a flattened SMS never blanks an OTP right after one.
 */
const NEVER_A_CODE = [
  ...WHEN,
  new RegExp(String.raw`(?:©|\(c\)|(?<!\p{L})copyright(?!\p{L}))(?:${HSPACE}(?!(?:c[oó]digos?|codes?|pin|otp|clave|token|es|is|usa|use|enter|introduce|ingresa)(?!\p{L}))[\p{L}&'-]{2,20}){0,3}${SPACE}${YEAR}(?:${SPACE}[-–]${SPACE}${YEAR})?(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(String.raw`(?:(?:[€$£]|S\/\.?)${SPACE}|(?<!\p{L})(?:${CURRENCY})(?!\p{L})${HSPACE})\d+(?:[.,]\d{3})*[.,]\d{2}(?![\p{L}\p{N}]|[.,]\d|${HSPACE}(?:min(?:utos?|s)?|seg(?:undos?|s)?|horas?|hrs?|secs?|seconds?|hours?)(?!\p{L}))`, 'giu'),
  new RegExp(String.raw`(?<![\p{N}.,])\d+(?:[.,]\d{3})*[.,]\d{2}(?:${SPACE}[€$£](?!\d)|${HSPACE}(?:${CURRENCY}|euros?|d[oó]lares|dollars?|soles|pesos)(?!\p{L}|${HSPACE}\d))`, 'giu'),
  // The end of a card or an account: the word for its end, «en», «in» or a colon or nothing, a mask or not, its four
  // digits («Tarjeta acabada 4821», «Card ending: 4821», «terminada en ****4821»).
  new RegExp(String.raw`(?<!\p{L})(?:(?:terminad[ao]|acabad[ao]|finalizad[ao]|termina|acaba|ending|ends?)(?!\p{L})(?:${SPACE}(?:en|in|with)(?!\p{L}))?(?:${SPACE}[:=])?${SPACE}(?:[*•xX-]+${SPACE}?)?(?:\d{4}(?:\*{1,4})?)|(?:tarjeta|card|visa|mastercard|amex)(?!\p{L})${SPACE}(?:n[º°]\.?${SPACE})?[*•xX-]+${SPACE}?\d{4}(?:\*{1,4})?|(?:cuenta|account)(?!\p{L})${SPACE}(?:n[º°]\.?${SPACE})?(?:[*•xX]{3,}|[*•xX]+[- ])${SPACE}?\d{4})(?![\p{L}\p{N}]|[ -]\d+\*|\*{1,4})`, 'giu'),
  new RegExp(String.raw`(?:(?<!•)•{2,}[ \t\u00a0-]*|(?<!\*)\*{3,}[ \t\u00a0-]*|(?<![\p{L}\p{N}])(?:x{4,}[ \t\u00a0-]*|X{4,}[ \t\u00a0-]+))\d{4}(?![\p{L}\p{N}]|\*|[ -]\d+\*)`, 'gu'),
]
/**
 * An id's label and only what joins it to its number: a number's mark, its verb, an article, a colon or a hash
 * («pedido nº», «Ref.», «order #», «Tu número de pedido es el», «Your order number is:»). Every run of space in it
 * follows a word or a sign: a label before a long run of spaces is read once, never once for each way of cutting it.
 */
const ID_LEAD = String.raw`(?<!\p{L})(?:${ID_OF}(?!\p{L})\.?(?:${SPACE}${NUMBER_MARK})?|(?:${ID}|${NUMBER_MARK}${SPACE}(?:de${SPACE})?${ID_OF}|n[º°]|n\.\s?º|nro)(?!\p{L})\.?)${SPACE}(?:(?:es|is|era|was)(?!\p{L})${SPACE})?(?:(?:el|la|the)(?!\p{L})${SPACE})?(?:[:=]${SPACE})?(?:#${SPACE})?`
/** An id's own letters and digits, read from its first digit once (never from every digit of a long run in turn). */
const ID_TOKEN = String.raw`[A-Za-z-]*\d[A-Za-z0-9-]*(?![\p{L}\p{N}])`
const BESIDE_ID_SINGLE = new RegExp(ID_LEAD + ID_TOKEN, 'giu')
/** An id/order/flight number after its label («pedido 55120934», «Order ORD-4829», «vuelo IB3456», «Ref. 7731»). */
const BESIDE_ID = new RegExp(String.raw`${ID_LEAD}(?:\d{2,4}(?:${HSPACE}\d{2,4}){1,3}(?![\p{L}\p{N}])|${ID_TOKEN})`, 'giu')
const BESIDE_INTL_PHONE =
  /(?<![\p{L}\p{N}])\+(?:\d{7,15}|\d{1,3}[ .-](?:\(\d{1,4}\)[ .-])?(?:\d{1,3}[ .-])?\d{6,10}|\d{1,2}(?:[ .-]\(0\))?(?:[ .-]\d{1,3})?[ .-]\d{4,5}[ .-]\d{4}(?![\p{L}\p{N}])|\d{1,3}(?:[ .-]\(\d{1,4}\)|[ .-]\d{1,3}){1,2}[ .-]\d{2,4}(?:[ .-]\d{2})?(?![\p{L}\p{N}])|\d{1,3}[ .-]\d{3,4}[ .-]\d{4})(?![\p{L}\p{N}])/gu
const BESIDE_PAREN_PHONE = new RegExp(String.raw`(?<!\p{N})\(\+?\d{1,4}\)${SPACE}\d+(?:[ .-]\d+)*(?![\p{L}\p{N}])`, 'gu')
const BESIDE_CHAIN = /(?<![\p{L}\p{N}])\d+([ .-])\d+(?:\1\d+)+(?![\p{L}\p{N}])/gu
/**
 * An amount before its currency («1500 EUR», «25 €»): the figure (its first group) from its first digit, read from
 * where its run of digits and separators begins, so a long run of digits is read once, not once from each digit.
 */
const BESIDE_MONEY_AMT_BEFORE = new RegExp(
  String.raw`(?<![\d.,])[.,]*(\d(?:[\d.,]*\d)?${SPACE}(?:[€$£]|${CURRENCY}|euros?|d[oó]lares|dollars?|soles|pesos)(?!\p{L}))`,
  'giu',
)
/** An amount after its currency, never after «en EUR» («pagar en EUR 482913»: that figure is a code). */
const BESIDE_MONEY_PREFIX = new RegExp(
  String.raw`(?:(?:[€$£]|S\/\.?)${SPACE}|(?<!\p{L})(?:${CURRENCY})(?<!(?:^|[^\p{L}])(?:en|in)${HSPACE}(?:${CURRENCY}))(?!\p{L})${HSPACE})\d(?:[\d.,]*\d)?(?![\p{L}\p{N}])`,
  'giu',
)
const BESIDE_US_ZIP = new RegExp(
  String.raw`(?<!\p{L})(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)${HSPACE}\d{5}(?:-\d{4})?(?![\p{L}\p{N}])`,
  'gu',
)
const AMBIGUOUS_US_ZIP = /^(?:AL|CO|DE|HI|ID|IN|LA|MA|ME|MI|OH|OK|OR|PA)\b/

const PHONE_WORD = '(?:tel[eé]fono|phone|m[oó]vil|celular)'
/**
 * A phone after its word («llama al 900 123 456», «Tel: 91 123 45 67»), never «verifica tu teléfono»: what is before
 * that word is looked at only where the word is, not at every place of a reading.
 */
const BESIDE_PHONE_LABELED = new RegExp(
  String.raw`(?<!\p{L})(?:ll[aá]m\p{L}*|call(?:ing)?|tel[fé]?|tlf|whatsapp|${PHONE_WORD}(?<!(?:verify|verific\p{L}*|confirma\p{L}*)${HSPACE}(?:(?:your|tu|mi|el|su|his|her)${SPACE})?${PHONE_WORD}))(?!\p{L})\.?(?:${HSPACE}(?:al|a|el|at|on|us)(?!\p{L}))*${SPACE}(?:[:=]${SPACE})?${PHONE}`,
  'giu',
)
const BESIDE_MONEY_SUBSET = [BESIDE_MONEY_AMT_BEFORE, BESIDE_MONEY_PREFIX]

const PROTOCOL = /(?<![\p{L}\p{N}])(?:PSD2|3DS2|EMV3DS|FIDO2|OAUTH2|TLS1[23]?|HTTP[23]|SHA256|SHA512|AES256|UTF8|ISO8601|WIN10|WIN11|IPV[46])(?![\p{L}\p{N}])/gu
const BESIDE_A_CODE = [
  BESIDE_ID,
  BESIDE_PHONE_LABELED,
  BESIDE_INTL_PHONE,
  BESIDE_PAREN_PHONE,
  BESIDE_MONEY_AMT_BEFORE,
  BESIDE_CHAIN,
  new RegExp(String.raw`(?<!\p{N})${YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?![\p{L}\p{N}])`, 'gu'),
  new RegExp(String.raw`(?<![\p{L}\p{N}]|\p{N}[ -])${YEAR}(?![\p{L}\p{N}]|[ -]\p{N})`, 'gu'),
  new RegExp(String.raw`(?<!\p{L})(?:(?:hasta|desde|antes de)${HSPACE})?(?:a las?|las|at|until|before|by)${SPACE}(?:[01]?\d|2[0-3])[.h]?[0-5]\d(?![\p{L}\p{N}])|(?<!\p{N})(?:[01]?\d|2[0-3])[.h]?[0-5]\d${SPACE}(?:h|hs|hrs?|horas?|hours?)(?!\p{L})`, 'giu'),
  // How long it lasts: «expira en 1800 segundos», «valid for 1800 seconds».
  new RegExp(String.raw`(?<![\p{L}\p{N}])\d{1,6}${HSPACE}(?:segundos?|seconds?|secs?|minutos?|minutes?|mins?|horas?|hours?|hrs?|d[ií]as?|days?)(?!\p{L})`, 'giu'),
  BESIDE_MONEY_PREFIX,
  new RegExp(String.raw`(?<![\p{L}\p{N}.,])\d(?:[\d.,]*\d)?(?:${SPACE}[€$£](?!\d)|${HSPACE}(?:${CURRENCY}|euros?|d[oó]lares|dollars?|soles|pesos)(?!\p{L}|${HSPACE}\d))`, 'giu'),
  new RegExp(String.raw`(?<!\p{L})(?:importe|monto|total|subtotal|amount)(?!\p{L})${SPACE}[:=]${SPACE}\d(?:[\d.,]*\d)?(?![\p{L}\p{N}])`, 'giu'),
  new RegExp(
    String.raw`(?<!\p{L})(?:env[ií]a|manda|escribe|responde|reply|text|send|write)(?!\p{L})(?:${HSPACE}(?:["'«“]?(?:no|stop|baja|ayuda|help|info|cancelar|cancel|s[ií]|yes|alta|salir|quit|unsubscribe)["'»”]?|(?:un${HSPACE})?(?:sms|mensaje|texto|msg)))?${HSPACE}(?:al|a|to)(?!\p{L})${SPACE}(?:[:=]${SPACE})?\d{4,6}(?![\p{L}\p{N}])`,
    'giu',
  ),
  new RegExp(String.raw`(?<![\p{N}.,])\d+(?:[.,]\d{3})*[.,]\d{2}(?![\p{L}\p{N}]|[.,]\d|${HSPACE}(?:min(?:utos?|s)?|seg(?:undos?|s)?|horas?|hrs?|secs?|seconds?|hours?)(?!\p{L}))`, 'gu'),
  new RegExp(String.raw`(?<!\p{L})${TZ_ZONE}(?![\p{L}\p{N}])`, 'giu'),
  /https?:\/\/[^\s<>)"'\]]+/gi,
  PROTOCOL,
  new RegExp(String.raw`(?<!\p{L})(?:suite|ste\.?|apt\.?|p\.?\s?o\.?${HSPACE}box|box|c\.?p\.?)(?!\p{L})${HSPACE}(?:#${SPACE})?\d{3,6}(?![\p{L}\p{N}])`, 'giu'),
  BESIDE_US_ZIP,
  // A postcode beside its place: five digits after a place's name and its comma («Desde Madrid, 28001»), after a name
  // inside a sentence (a word before it: «Desde Madrid 28001», never «Glovo 57310: tu código»), or after a street's comma
  // or a preposition of place before the name («C/ Inventada 5, 28013 Madrid», «Envío a 28013 Madrid»); never after a
  // word that names a code. What stands around them is looked at only where five digits are, and a code its own words
  // give is a code all the same (directlyIntroduced).
  /\d{5}(?:(?<=(?<![\p{L}\p{N}])\p{Lu}\p{Ll}{2,},[ \t\u00a0]*\d{5})|(?<=\p{L}[ \t\u00a0]+\p{Lu}\p{Ll}{2,}[ \t\u00a0]+\d{5})|(?<=(?:,|(?<!\p{L})(?:a|en|to|in))[ \t\u00a0]*\d{5})(?=[ \t\u00a0]+\p{Lu}\p{Ll}{2,}))(?<!(?i:c[oó]digo|code|clave|token|pin|otp|passcode),?[ \t\u00a0]*\d{5})(?![\p{L}\p{N}])/gu,
]
/** How far a code's line is read on either side of it: a longer line is many messages flattened into one. */
const LINE_READ = 400

/**
 * The line around `from`–`to`, read at most LINE_READ characters on either side, so a reading that is one long line is
 * not read whole again for each number in it. `whole`: it starts where the line does.
 */
function lineAround(text: string, from: number, to: number): { start: number; end: number; whole: boolean } {
  let start = from
  while (start > 0 && from - start < LINE_READ && text.charCodeAt(start - 1) !== 10) start--
  const ahead = text.slice(to, to + LINE_READ).indexOf('\n')
  return { start, end: ahead < 0 ? Math.min(text.length, to + LINE_READ) : to + ahead, whole: start === 0 || text.charCodeAt(start - 1) === 10 }
}

function applySpans(text: string, spans: [number, number][]): string {
  if (!spans.length) return text
  spans.sort((a, b) => a[0] - b[0])
  let out = ''
  let pos = 0
  for (const [start, end] of spans) {
    if (end <= pos) continue
    const from = Math.max(start, pos)
    if (from > pos) out += text.slice(pos, from)
    out += ' '.repeat(end - from)
    pos = end
  }
  return pos < text.length ? out + text.slice(pos) : out
}

/**
 * A text with the union of what these patterns find left blank, applying bounded ID/phone/suffix-money patterns before
 * prefixes/chains. `depth` 0 is a reading itself; deeper, the stretch directlyIntroduced reads before a code, which
 * starts at `offset` of the reading. `codes`: where in the reading an amount's figure is a code its clause introduces
 * («Tu código: 482913 USD 1500»), found once at depth 0 and left as it is deeper.
 */
function blank(text: string, patterns: RegExp[], depth = 0, offset = 0, codes?: Set<number>): string {
  let base = text
  const spans: [number, number][] = []
  for (const re of patterns) {
    if (re === BESIDE_ID || re === BESIDE_PHONE_LABELED || re === BESIDE_INTL_PHONE || re === BESIDE_PAREN_PHONE || re === BESIDE_MONEY_AMT_BEFORE) {
      const preSpans: [number, number][] = []
      for (const m of base.matchAll(re)) {
        if (!m[0].length) continue
        let end = m.index! + m[0].length
        // An amount before its currency starts at its first digit, whatever separators its run begins with.
        const start = re === BESIDE_MONEY_AMT_BEFORE ? end - m[1]!.length : m.index!
        // In the reading itself only: inside the stretch directlyIntroduced reads before a code, an id is blanked whole.
        if (re === BESIDE_ID && depth === 0) {
          const before = base.slice(Math.max(0, m.index! - 120), m.index!)
          const clauseAt = Math.max(before.lastIndexOf('.'), before.lastIndexOf('!'), before.lastIndexOf('?'), before.lastIndexOf('\n'), before.lastIndexOf(';')) + 1
          if (/^n(?:[º°]|\.\s?º|ro\.?)(?![\p{L}\p{N}])/iu.test(m[0]) && CODE_WORD.test(before.slice(clauseAt))) continue
          // What follows the id in its clause, read no further than a clause goes: a long line is read once, not once per id.
          const restText = base.slice(end, end + 200)
          const clauseEnd = restText.search(/[.!?\n;·•]/)
          const rawClause = clauseEnd < 0 ? restText : restText.slice(0, clauseEnd)
          const restClause = blank(rawClause, [...NEVER_A_CODE, ...BESIDE_A_CODE.filter((p) => p !== BESIDE_ID)], depth + 1)
          const hasPredicateOrLaterCode =
            /^[ \t]*(?:[:=]|(?:es|is|ser[aá]|will be)(?![\p{L}\p{N}]))/iu.test(restClause) ||
            candidates(restClause).length > 0
          if (CODE_WORD.test(before.slice(clauseAt)) && !hasPredicateOrLaterCode) {
            BESIDE_ID_SINGLE.lastIndex = 0
            const single = BESIDE_ID_SINGLE.exec(m[0])
            if (single && single.index === 0) end = m.index! + single[0].length
          }
        }
        if (re === BESIDE_MONEY_AMT_BEFORE) {
          if (depth > 0) {
            if (codes?.has(offset + start)) continue
          } else {
            const num = /^\d[\d.,]*/.exec(m[1]!)?.[0]
            if (num && directlyIntroduced(base, start, start + num.length, num, 1)) {
              codes?.add(start)
              continue
            }
          }
        }
        preSpans.push([start, end])
      }
      base = applySpans(base, preSpans)
      continue
    }
    if (re === BESIDE_CHAIN) {
      base = applySpans(base, spans.splice(0))
    }
    for (const m of base.matchAll(re)) {
      if (!m[0].length) continue
      if (re === BESIDE_US_ZIP && AMBIGUOUS_US_ZIP.test(m[0])) {
        const { start, end } = lineAround(base, m.index!, m.index! + m[0].length)
        const line = base.slice(start, end)
        if (!/\p{Ll}/u.test(line) && !/,[ \t]*$/.test(base.slice(Math.max(0, m.index! - 4), m.index!))) continue
      }
      spans.push([m.index!, m.index! + m[0].length])
    }
  }
  return applySpans(base, spans)
}

/** Non-code introducers right before a value («llama al teléfono: 01 1234567», «Ref: 7731», «factura #55120934», «Importe: 1500»). */
const NOT_DIRECT = new RegExp(
  `${START}(?:ll[aá]m\\p{L}*|call(?:ing)?|soporte|support|ayuda|help)${END}|` +
    `${START}${ID}(?!\\p{L})\\.?${SPACE}(?:[:=#]|${NUMBER_MARK}${SPACE}[:=]?)?[ \\t\\u00a0*_«"'\`“‘#\\[(]*$|` +
    `${START}${NUMBER_MARK}${SPACE}(?:de${SPACE})?${ID_OF}(?!\\p{L})${SPACE}[:=]?[ \\t\\u00a0*_«"'\`“‘#\\[(]*$|` +
    `${START}${ID_OF}(?!\\p{L})${SPACE}(?:[:=#]|${NUMBER_MARK}${SPACE}[:=]?)[ \\t\\u00a0*_«"'\`“‘#\\[(]*$|` +
    `${START}(?:importe|monto|total|subtotal|amount)(?!\\p{L})${SPACE}[:=][ \\t\\u00a0*_«"'\`“‘#\\[(]*$`,
  'iu',
)
/** Clause ending with «operación»/«pedido» — an id when «es»/«is» follows the number or a colon/hash introduces it. */
const ENDS_WITH_ID_OF = new RegExp(`${START}${ID_OF}(?!\\p{L})${SPACE}[:=]?[ \\t\\u00a0*_«"'\`“‘#\\[(]*$`, 'iu')
/**
 * What may stand between a word that names a code and the verb or the colon that gives it: any words of its sentence,
 * an aside between commas or semicolons too («Tu código, válido 10 min., es 2048», «Tu código; válido 10 minutos; es
 * 2048»), never another figure of four digits or more, nor where the sentence ends (a stop before a capital, «!», «?»,
 * a new line, «·»).
 */
const CODE_TO_LINK = String.raw`(?:(?!\d{4})(?:[^\n.!?·•(:=]|\.(?![ \t\u00a0]*(?:(?-i:\p{Lu})|$))))`
/**
 * A code its own sentence gives: a word that names it, what may stand between (CODE_TO_LINK, one parenthesis), and its
 * verb or its colon right before it, an article between them or not («Tu PIN es (1987)», «Tu código es el 2048», «Your
 * verification code (valid 10 min) is 2048», «Código de ACME, no lo compartas: 2026», «PIN was set to 2048»).
 */
const DIRECT_LINK = new RegExp(
  `${START}${CODE_WORD_SRC}${END}${CODE_TO_LINK}{0,160}(?:\\([^()\\n]{1,45}\\)${CODE_TO_LINK}{0,25})?(?:(?:${HSPACE}(?:es|is|ser[aá]|will be|(?:(?:was|has been|is)${HSPACE})?set${HSPACE}to|fue${HSPACE}fijad[oa]${HSPACE}(?:en|a))(?:${SPACE}[:=])?(?:${HSPACE}(?:el|la|the)(?!\\p{L}))?|${SPACE}[:=])|${HSPACE}(?:n[º°]|n\\.\\s?º|nro\\.?|no\\.|#)(?:${SPACE}[:=])?)[ \\t\\u00a0*_«"'\`“‘#\\[(]*$`,
  'iu',
)
/** Nouns that name a code itself (not bare «verificación» as in «verificación 3DS2»). */
const CODE_NOUN_SRC = String.raw`(?:c[oó]digos?|codes?|otp|pin|passcode|clave|token|contrase[ñn]a (?:de un solo uso|temporal)|one[- ]time password)`
/** Who sends a code, by its name right after the code's word: words that begin with a capital («NUBE», «Correos Rápidos»). */
const SENDER_NAME = String.raw`(?-i:\p{Lu})[\p{L}\p{N}&'-]*`
/**
 * Bare code word right before the candidate, with what kind of code it is («de verificación», «de recogida», «temporal»)
 * or who sends it between them or not («PIN 1987», «Tu código de verificación (2048): úsalo...», «Código de
 * confirmación 20261117», «Código ACME 1990»). Not both: «Tu código de acceso ACME 2026» is how a mail's subject is
 * written, and its year is no code.
 */
const DIRECT_BARE = new RegExp(
  `${START}${CODE_NOUN_SRC}${END}(?:${HSPACE}(?:de${HSPACE}(?:verificaci[oó]n|confirmaci[oó]n|autorizaci[oó]n|autenticaci[oó]n|validaci[oó]n|acceso|seguridad|un${HSPACE}solo${HSPACE}uso|respaldo|recuperaci[oó]n|inicio${HSPACE}de${HSPACE}sesi[oó]n|(?-i:\\p{Ll}{3,}))|din[aá]mic[oa]|temporal|[uú]nico)|${HSPACE}(?:de${HSPACE})?${SENDER_NAME}(?:${HSPACE}${SENDER_NAME}){0,2})?(?:${SPACE}\\([^()\\n]{1,45}\\))?,?[ \\t\\u00a0*_«"'\`“‘#\\[(]+$`,
  'iu',
)
/**
 * Code before the word that names it, the first such word («1987 es tu PIN», «2048, tu código de verificación», «2048:
 * tu código», «2048 (tu código de verificación)», «482913 - tu código»).
 */
const DIRECT_AFTER = new RegExp(
  `^[ \\t\\u00a0*_»"'\`”’\\])]*?(?:${HSPACE}(?:(?:es|is)${HSPACE}(?:tu|el|su|your|the|a)|[-–—]${HSPACE}(?:tu|el|su|este|your|the|this))|${SPACE}[,:]${SPACE}(?:tu|el|su|este|your|the|this)|${HSPACE}\\(${SPACE}(?:tu|el|su|este|your|the|this))${HSPACE}[^\\n\\d.!?;,·•(:=]{0,30}?${START}${CODE_WORD_SRC}${END}`,
  'iu',
)
/**
 * What gives another code right after the words that name the one before them («2026: tu código de acceso es 482913»,
 * «2026 - your verification code is 482913»): those words go on only with what kind of code it is, another word for a
 * code, or who sends it, never with another sentence of theirs («2048 es tu PIN y tu código es 991204»).
 */
const GIVES_ANOTHER = new RegExp(
  `^(?:${HSPACE}(?:de${HSPACE}\\p{L}+|${CODE_WORD_SRC}${END}|(?-i:\\p{Lu})[\\p{L}\\p{N}&'-]*)){0,2}${SPACE}(?:\\)${SPACE})?(?:[:=]|(?:es|is|ser[aá]|will be)(?![\\p{L}\\p{N}]))${SPACE}(.+)$`,
  'iu',
)
/** A disclaimer, expiry or footer warning line: mentions «código» without introducing one. */
const DISCLAIMER_LINE = new RegExp(
  `${START}(?:si no (?:fuiste|solicitaste|pediste|reconoces|has solicitado)|if you (?:did not|didn't|do not|don't)|recibiste este|has recibido este|you received this|(?:no|nunca|do not|don't|never)${HSPACE}(?:compart\\p{L}*|share|env[ií]\\p{L}*|revel\\p{L}*)|(?:este|this)${HSPACE}${CODE_WORD_SRC}[^\\n]{0,30}(?:caduca|expira|expires|v[aá]lid[oa]|valid))`,
  'iu',
)
const NOT_SENDER_WORD = String.raw`(?:soporte|support|ayuda|help|aviso|nota|note|asunto|subject|tu c[oó]digo|your (?:verification )?code|c[oó]digo|code|importe|monto|total|subtotal|amount|pedido|order|operaci[oó]n|transacci[oó]n|ref(?:erencia|erence)?|atenci[oó]n(?: al cliente)?|tel[eé]fono|phone|fecha|date|v[aá]lid[oa]|valid|validez|validity|caducidad|expiraci[oó]n|expiration|vigencia|expira|caduca|expires?|tarjeta|card|ip|direcci[oó]n(?: ip)?|motivo|reason|actividad|activity|acceso|access|enlace|link|recordatorio|reminder|consejo|sugerencia|tip|recomendaci[oó]n|advertencia|precauci[oó]n|pista|hint|hola|hello|hi|dear|estimad[oa]|gracias|thanks|thank you|saludos|un saludo|regards|atentamente|cordialmente|sincerely|best|equipo|el equipo|team|the team|importante|important|seguridad|security|instrucciones|instructions|detalles|details|resumen|summary|informaci[oó]n|information|si no|if you|recibiste|has recibido|you received|este c[oó]digo|this code|no responder|ubicaci[oó]n|location|dispositivo|device|comercio|merchant|tienda|store|navegador|browser|cuenta|account|usuario|user|pa[ií]s|country|ciudad|city|hora|time|m[eé]todo|method|estado|status|concepto|descripci[oó]n|description|solicitud|request|sesi[oó]n|session|plataforma|platform|aplicaci[oó]n|app|servicio|service|remitente|sender|destinatario|recipient|origen|origin)`
const NOT_SENDER_RE = new RegExp(`^[ \\t]*${NOT_SENDER_WORD}(?![\\p{L}\\p{N}])`, 'iu')
const FOOTER_LINK_RE = /(?:privacy|privacidad|terms|t[eé]rminos|condiciones|legal|cookies|unsubscribe|darse de baja|contact(?:o)?|pol[ií]tica)/iu
/** Line-start markers of a different message in a window/inbox dump («OTRO: …», «AT&T: …», «36000: …», «+34…: …», «a@b.c: …»). */
const NEW_MESSAGE = [
  new RegExp(String.raw`\n[ \t]*(?!${NOT_SENDER_WORD}(?![\p{L}\p{N}]))[\p{L}][\p{L}\p{N} .'&/-]{1,28}:(?![/\\])[ \t]`, 'iu'),
  /\n[ \t]*\+?\d[\d .-]{2,18}:[ \t]/u,
  /\n[ \t]*[^\s@:<>]{1,40}@[a-z0-9.-]+\.[a-z]{2,24}[ \t]*[:\t|·•—–-][ \t]/im,
]
const DASH_OR_PIPE_MSG = new RegExp(
  String.raw`^[ \t]*(?!${NOT_SENDER_WORD}(?![\p{L}\p{N}]))(?:\+?\d[\d .-]{2,18}|[\p{L}][\p{L}\p{N} .'&-]{1,24})(?:[ \t]+[-–—|][ \t]+|\t)`,
  'iu',
)
const STANDALONE_TIME = /^[ \t]*(?:(?:hoy|ayer|today|yesterday)[ \t]+|[\p{L}][\p{L}\p{N} .'-]{1,20}[ \t]*[·•][ \t]*)?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:[ \t]*(?:AM|PM|a\.?m\.?|p\.?m\.?))?[ \t]*$/iu
const STANDALONE_SENDER = /^[ \t]*(?:\+\d[\d .-]{2,18}|(?=\d[\d .-]*[ .-])\d[\d .-]{5,18}|\d{9,18}|[^\s@:<>]{1,40}@[a-z0-9.-]+\.[a-z]{2,24}|[\p{L}][\p{L}'&-]+(?:[ \t]+[\p{L}'&-]+){0,3}(?:[ \t]+\([\p{L}\p{N} .'-]{1,16}\))?)[ \t]*$/u

const CLOSING_LINE_RE = /^[ \t]*(?:equipo|el equipo|team|the team|saludos|un saludo|regards|atentamente|cordialmente|sincerely|best|gracias|thanks|thank you|©|\(c\)|copyright)(?![\p{L}\p{N}])/iu

/** Whether `between` crosses into a different message in a window/inbox dump (never a single email's prose or footer). */
function hasMessageBreak(between: string, tail = ''): boolean {
  if (!between.includes('\n')) return false
  if (NEW_MESSAGE.some((re) => re.test(between))) return true
  const lines = between.split(/\r?\n/).slice(1)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const full = i === lines.length - 1 && tail ? line + tail : line
    const colonMsg = /^[ \t]*([\p{L}][\p{L}\p{N} .'&/-]{1,28}):[ \t]+(.+)$/u.exec(full)
    if (colonMsg && !/^(?:asunto|subject|fecha|date|hora|time|importe|monto|total|tarjeta|card|ip|direcci[oó]n|nota|note|aviso|detalles|details|importante|important|atenci[oó]n|resumen|summary|informaci[oó]n|information|instrucciones|instructions|validez|caducidad|expiraci[oó]n|vigencia|ayuda|soporte|support|help|recordatorio|reminder|consejo|sugerencia|tip|recomendaci[oó]n|advertencia|precauci[oó]n|pista|hint)$/iu.test(colonMsg[1]!.trim())) {
      const rest = colonMsg[2]!
      if (!DISCLAIMER_LINE.test(rest) && CODE_WORD.test(rest) && !/(?:llama|ll[aá]m\p{L}*|call(?:ing)?|v[aá]lid[oa]|valid)/iu.test(rest) && candidates(rest).length > 0) return true
    }
    if (DASH_OR_PIPE_MSG.test(line) && (line.match(/\|/g)?.length ?? 0) < 2 && !FOOTER_LINK_RE.test(line)) return true
    if (STANDALONE_TIME.test(line)) return true
    if (i < lines.length - 1 && STANDALONE_SENDER.test(line) && !NOT_SENDER_RE.test(line) && !DISCLAIMER_LINE.test(line)) {
      const next = lines.slice(i + 1).find((l) => l.trim().length > 0)
      if (next && !DISCLAIMER_LINE.test(next) && !CLOSING_LINE_RE.test(next)) return true
    }
  }
  return false
}

const candidatesTagged = (t: string): { m: RegExpMatchArray; kind: number }[] => [
  ...[...t.matchAll(DIGITS)].map((m) => ({ m, kind: 0 })),
  ...[...t.matchAll(GROUPED)].map((m) => ({ m, kind: 1 })),
  ...[...t.matchAll(MIXED)]
    .filter((m) => {
      const code = m[0].replace('-', '')
      return code.length >= 4 && code.length <= 10 && /\d/.test(code) && /[A-Z]/.test(code)
    })
    .map((m) => ({ m, kind: 2 })),
]
const candidates = (t: string): RegExpMatchArray[] => candidatesTagged(t).map((x) => x.m)
/** The longest a candidate is: two groups of eight capitals and digits and their hyphen. */
const CANDIDATE_MAX = 17

/**
 * Whether `text` introduces the candidate at `from`–`to` directly as the code itself: such a code is sure even when
 * its shape matches BESIDE_A_CODE (a year, an 8-digit date, a 3-group chain, or after «nº»/«ref»/«Apple ID:»/«phone:»).
 */
function directlyIntroduced(text: string, from: number, to: number, code: string, depth = 0, codes?: Set<number>): boolean {
  const { start, end: lineEnd, whole } = lineAround(text, from, to)
  // An introduction is read at most this far back: a code's word, an aside of 160 characters and its verb fit in it, and
  // a word further from its number than that does not introduce it.
  const lineStart = Math.max(start, from - 240)
  const before = text.slice(lineStart, from)
  const after = text.slice(to, lineEnd)
  const line = text.slice(lineStart, lineEnd)
  // Every way below needs a word that names a code, or a verb that gives one, around it, or a whole line with no words
  // (the code alone under «Tu código:»): most numbers of a long reading have neither, and are not read again.
  if (/\p{L}/u.test(before + after) ? !CODE_WORD.test(before) && !CODE_WORD.test(after) && !GIVE_VERB.test(before) : !whole || lineStart !== start) return false
  PROTOCOL.lastIndex = 0
  if (DIRECT_BARE.test(before) && !(before.endsWith('(') && (/^\)[ \t]*[:=][ \t]*(?:\r?\n|$)/m.test(after) || (/^\)/.test(after) && PROTOCOL.test(code))))) return true
  const beforeClean = blank(before, [...NEVER_A_CODE, BESIDE_ID, ...BESIDE_MONEY_SUBSET], depth + 1, lineStart, codes)
  const link = DIRECT_LINK.exec(beforeClean)
  if (link) {
    // What introduces the value is what stands after the last aside («Tu código, llama al: 900…» does not give a code;
    // «Tu código, que no compartes ni con soporte, es 2048» does).
    const matched = before.slice(link.index)
    const lastClause = matched.slice(Math.max(matched.lastIndexOf(','), matched.lastIndexOf(';')) + 1)
    const idBeforePredicate = ENDS_WITH_ID_OF.test(before) && /^\s+(?:es|is|ser[aá]|will be)(?![\p{L}\p{N}])/iu.test(after)
    if (!NOT_DIRECT.test(lastClause) && !idBeforePredicate) return true
  }
  const afterMatch = DIRECT_AFTER.exec(after)
  if (afterMatch) {
    const trailingIntro = /^[ \t]*[:=]/.test(afterMatch[0].trimStart()) || /^[ \t]*[,(]/.test(after)
    const afterSuffix = after.slice(afterMatch[0].length)
    const afterClause = afterSuffix.slice(0, afterSuffix.search(/[.!?\n;]/u) < 0 ? afterSuffix.length : afterSuffix.search(/[.!?\n;]/u))
    const predMatch = GIVES_ANOTHER.exec(afterClause)
    const followedByPredicate = !!predMatch && candidates(predMatch[1]!).length > 0
    if (!followedByPredicate && (!trailingIntro || (!NOT_DIRECT.test(before) && !ENDS_WITH_ID_OF.test(before)))) return true
  }
  const escaped = escapeRegex(code)
  if (new RegExp(`${START}${GIVEN[0]}${escaped}${GIVEN[1]}${END}|${START}${GIVEN_AFTER_PURPOSE}${escaped}${END}`, 'iu').test(line)) return true
  if (
    new RegExp(
      `${START}(?:usa|utiliza|introduce|ingresa|escribe|pon|use|enter|type|set)\\s+[*_«"'\`“‘\\[(]*${escaped}[*_»"'\`”’\\])]*\\s+(?:como|as)\\s+(?:(?:tu|el|su|un|your|the|a)\\s+)?[^\\n\\d.!?;,·•(:=]{0,60}${START}${CODE_WORD_SRC}${END}`,
      'iu',
    ).test(line)
  )
    return true
  if (!/\p{L}/u.test(before + after)) {
    if (!whole || lineStart !== start) return false
    const prev = text.slice(Math.max(0, lineStart - 200), lineStart).trimEnd()
    const prevLine = lastSentence(prev.slice(prev.lastIndexOf('\n') + 1))
    if (CODE_WORD.test(prevLine) && !NOT_DIRECT.test(prevLine) && !DISCLAIMER_LINE.test(prevLine)) {
      const prevClean = blank(prevLine, [...NEVER_A_CODE, ...BESIDE_A_CODE])
      const prevHasCandidate =
        candidates(prevClean).length > 0 ||
        candidates(blank(prevLine, NEVER_A_CODE)).some((m) => directlyIntroduced(prevLine, m.index!, m.index! + m[0].length, m[0]))
      if (!prevHasCandidate) {
        if (/[:=]\s*$|\b(?:es|is|ser[aá]|will be)\s*$/iu.test(prevLine)) return true
        const isYearOrIntlPhone =
          (/^(?:19\d\d|20[0-3]\d)$/.test(code) && !/\b(?:introduce|ingresa|usa|utiliza|escribe|pon|enter|use|type|following|siguiente)\b/iu.test(prevLine)) ||
          /^\s*\+/.test(before)
        if (!isYearOrIntlPhone) return true
      }
    }
  } else if (whole && lineStart === start && !/\p{L}/u.test(before) && introPrevLine(text, lineStart) !== null) {
    return true
  }
  return false
}

/** Where a sentence ends: a stop before a capital, «!», «?» before one, «·» or «•». */
const SENTENCE_END = /[.!?](?=[ \t\u00a0]+\p{Lu})|[·•]/gu

/**
 * The last sentence of a line: what gives a code alone on the line below it («Si no fuiste tú, llama al 900 123 456.
 * Tu código:» gives it; its first sentence does not).
 */
function lastSentence(line: string): string {
  let at = 0
  for (const m of line.matchAll(SENTENCE_END)) at = m.index! + 1
  return line.slice(at)
}

/** If the previous non-empty line is an unfulfilled code introducer («Tu código:\n», «Your code is\n»), return its start offset. */
function introPrevLine(text: string, lineStart: number): number | null {
  const winStart = Math.max(0, lineStart - 200)
  const prev = text.slice(winStart, lineStart).trimEnd()
  const rel = prev.lastIndexOf('\n') + 1
  const prevLine = lastSentence(prev.slice(rel))
  if (!CODE_WORD.test(prevLine) || NOT_DIRECT.test(prevLine) || DISCLAIMER_LINE.test(prevLine)) return null
  if (!/[:=]\s*$|\b(?:es|is|ser[aá]|will be)\s*$/iu.test(prevLine)) return null
  const prevClean = blank(prevLine, [...NEVER_A_CODE, ...BESIDE_A_CODE])
  if (candidates(prevClean).length > 0) return null
  if (candidates(blank(prevLine, NEVER_A_CODE)).some((m) => directlyIntroduced(prevLine, m.index!, m.index! + m[0].length, m[0]))) return null
  return winStart + rel
}

/**
 * Where what a message says around the code at `from`–`to` begins and ends: its own line, or, when the code stands
 * alone on it (a mail's body) or begins a line right after «Tu código:», the lines just before and after too.
 */
function around(text: string, from: number, to: number): [number, number] {
  const { start, end, whole } = lineAround(text, from, to)
  if (/\p{L}/u.test(text.slice(start, from) + text.slice(to, end))) {
    if (whole && !/\p{L}/u.test(text.slice(start, from))) {
      const prevStart = introPrevLine(text, start)
      if (prevStart !== null) return [prevStart, end]
    }
    return [start, end]
  }
  return [Math.max(0, start - 300), Math.min(text.length, end + 120)]
}

/** What is kept of what a code's message says around it, in all: a few windows of it, never the reading again and again. */
const SAID_MAX = 2000

/**
 * Whether the message each place of a text is in speaks of money: an amount it states far before its code, or lines
 * before it (a bank's SMS read in her Messages window, «BANCO / Vas a pagar 89,90 EUR / Código: 482913»), makes that code
 * a payment's all the same. A reading of a window or a page holds many messages: one starts at a line that starts
 * another (a sender with its «:», a sender or a time alone on its line, a row of a list, «Netflix · 10:15»), never at a
 * blank line, which parts a mail's paragraphs. A message is never less than its code's line, as before. Each message is
 * read once, however many codes it holds.
 */
/** A row of a list of messages: who sent it, a dash, a bar or a dot, and what it says («Tienda — Recibo de tu compra», «Netflix · 10:15»). */
const LIST_ROW = /^[ \t]*[\p{L}\p{N}][\p{L}\p{N} .'&@-]{0,30}[ \t]+[-–—|·•][ \t]+\S/u

/**
 * A sender's name alone on its line, as a reading of messages shows it: a number, an address, or words each with its
 * capital («BANCO», «Banco Ejemplo», «+34 600…»), never a line of prose («Por tu seguridad», «For your security», «Muy
 * importante») nor a greeting («Querida Ana»).
 */
const SENDER_LINE = /^[ \t]*(?:\+?\d[\d .-]{2,18}|[^\s@:<>]{1,40}@[a-z0-9.-]+\.[a-z]{2,24}|\p{Lu}[\p{L}\p{N}'&.-]*(?:[ \t]+[\p{Lu}\p{N}(][\p{L}\p{N}'&.)-]*){0,3})[ \t]*$/u
const GREETING = /^[ \t]*(?:querid[oa]s?|dear|hola|hello|hi|estimad[oa]s?)(?![\p{L}\p{N}])/iu
/** A line that begins with a code's own word and its sign («Clave: 482913», «PIN: 4821»): the code's line, not another sender's. */
const CODE_LINE = new RegExp(`^[ \\t]*${CODE_WORD_SRC}${END}`, 'iu')

function moneyByMessage(text: string): (at: number) => boolean {
  // Whether the message a code came in speaks of money is the second door the owner keeps: a message is read whole
  // unless a line plainly starts another one, and a doubt keeps the money with the code.
  const starts: number[] = [0]
  const lines = text.split('\n')
  // A reading that opens with a row («Ejemplo — Tu código…») is a list of messages: each row starts one.
  const list = LIST_ROW.test(lines[0]!) && !FOOTER_LINK_RE.test(lines[0]!)
  for (let n = 1, at = lines[0]!.length + 1; n < lines.length; at += lines[n]!.length + 1, n++) {
    const line = lines[n]!
    if (line.length > 200) continue
    const next = lines.slice(n + 1, n + 4).find((l) => l.trim().length > 0)
    // A sentence that goes on from it in lower case («Por tu seguridad / no compartas…») is prose, not a sender's line.
    const sender = SENDER_LINE.test(line) && STANDALONE_SENDER.test(line) && !NOT_SENDER_RE.test(line) && !GREETING.test(line) && !DISCLAIMER_LINE.test(line)
      && !!next && !CLOSING_LINE_RE.test(next) && !/^[ \t]*\p{Ll}/u.test(next)
    // A time with who sent it («Netflix · 10:15»); a time alone is when, inside the same message.
    const time = STANDALONE_TIME.test(line) && /\p{L}/u.test(line.replace(/\b(?:hoy|ayer|today|yesterday|am|pm|a\.?m\.?|p\.?m\.?)\b/giu, ''))
    // «Sender: text», «Sender - text» with a sender's name before its sign; not a field of the same message («Importe:
    // 89,90», «Comercio - ACME», «Clave: 482913») nor a sentence that runs to a «:» («nunca compartir esta clave: …»).
    const head = /^[ \t]*([^:\n]{1,40}?)[ \t]*(?::|[ \t][-–—|·•])[ \t]/u.exec(line)?.[1] ?? ''
    const named = SENDER_LINE.test(head) && !NOT_SENDER_RE.test(line) && !CODE_LINE.test(line)
    if (sender || time || (named && NEW_MESSAGE.some((re) => re.test(`\n${line}`))) || ((named || list) && LIST_ROW.test(line) && !FOOTER_LINK_RE.test(line))) starts.push(at)
  }
  const read = new Map<number, boolean>()
  return (at) => {
    // The last start at or before `at`, by halves.
    let lo = 0, hi = starts.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid]! <= at) lo = mid + 1; else hi = mid }
    const start = starts[lo - 1] ?? 0
    let money = read.get(start)
    if (money === undefined) read.set(start, (money = saysMoney(text.slice(start, lo < starts.length ? starts[lo] : text.length))))
    return money
  }
}

/** A code a reading shows: what its message says around it, and whether a message it came in speaks of money. */
interface CodeRead {
  said: string
  money: boolean
}

/**
 * The one-time codes a text of hers shows, each as written and without what parts its groups, with what its message
 * says around it. What else the message shows beside its code (when it was sent, an amount, an id) is never one
 * (NEVER_A_CODE, BESIDE_A_CODE).
 */
export function codesIn(text: string): Map<string, string> {
  return new Map([...readCodes(text)].map(([code, { said }]) => [code, said]))
}

/** codesIn, and for each code whether its message is about money: its whole line, or what is kept around it, says so. */
function readCodes(text: string): Map<string, CodeRead> {
  const found = new Map<string, CodeRead>()
  const messageMoney = moneyByMessage(text)
  const loose = blank(text, NEVER_A_CODE)
  const codes = new Set<number>()
  const strictList = candidatesTagged(blank(loose, BESIDE_A_CODE, 0, 0, codes))
  const strict = new Set(strictList.map(({ m }) => `${m.index}:${m[0]}`))
  const strictRanges = strictList.map(({ m }) => [m.index!, m.index! + m[0].length] as const).sort((a, b) => a[0] - b[0])
  /** Whether a looser candidate crosses a strict one, or holds one after its start: only those that start near it can. */
  const crossesStrict = (from: number, to: number) => {
    let lo = 0, hi = strictRanges.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (strictRanges[mid]![0] < from - CANDIDATE_MAX) lo = mid + 1; else hi = mid }
    for (let i = lo; i < strictRanges.length && strictRanges[i]![0] < to; i++) {
      const [sf, st] = strictRanges[i]!
      if ((st > from && !(from >= sf && to <= st) && !(sf >= from && st <= to)) || (sf > from && st <= to)) return true
    }
    return false
  }
  const seen = new Set<string>(strict)
  const all = [...strictList]
  for (const entry of candidatesTagged(loose)) {
    const { m } = entry
    const from = m.index!
    const to = from + m[0].length
    const key = `${from}:${m[0]}`
    if (seen.has(key)) continue
    if (crossesStrict(from, to)) continue
    seen.add(key)
    all.push(entry)
  }
  all.sort((a, b) => a.kind - b.kind || a.m.index! - b.m.index!)
  const sure: { m: RegExpMatchArray; direct: boolean }[] = []
  const beside: RegExpMatchArray[] = []
  for (const { m } of all) {
    const from = m.index!
    const to = from + m[0].length
    const direct = directlyIntroduced(text, from, to, m[0], 0, codes)
    if (strict.has(`${from}:${m[0]}`) || direct) sure.push({ m, direct })
    else beside.push(m)
  }
  /**
   * Where the codes its message gives are, in order once the sure ones are read. What stands beside one in the same
   * message (an id, a phone, a year, a footer's line) is not another: the nearest given code on either side is at most
   * 2,500 characters away and nothing between them starts another message (hasMessageBreak). A code its own clause
   * introduces is never beside one (directlyIntroduced), so a second message's code in a dump is kept. Not only the
   * number's own line is looked at: the next bubble of a window and the next line of a mail («Detalles: código válido
   * para tu pedido 55120934») read alike, and only what its own sentence gives as a code tells them apart.
   */
  const given: [number, number][] = []
  const suppressed = (from: number, to: number) => {
    // The first given code that starts after `from`, by halves: each candidate looks at its neighbours only.
    let lo = 0, hi = given.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (given[mid]![0] <= from) lo = mid + 1; else hi = mid }
    const near = given.slice(Math.max(0, lo - 2), lo + 2)
    if (near.some(([a, b]) => from >= a && to <= b)) return false
    const beside = (g: [number, number] | undefined) => {
      if (!g || (g[1] > from && g[0] < to)) return false
      const gap = g[1] <= from ? from - g[1] : g[0] - to
      if (gap > 2500) return false
      const tailAt = g[1] <= from ? from : g[0]
      return !hasMessageBreak(g[1] <= from ? text.slice(g[1], from) : text.slice(to, g[0]), text.slice(tailAt, lineAround(text, tailAt, tailAt).end))
    }
    return beside(near.filter(([, b]) => b <= from).at(-1)) || beside(near.find(([a]) => a >= to))
  }
  /** The windows each code was read in, once each and SAID_MAX characters in all: a long line that repeats a number keeps a few of them. */
  const windows = new Map<string, Set<number>>()
  const keep = (m: RegExpMatchArray, isBeside: boolean, isDirect: boolean) => {
    const from = m.index!
    const to = from + m[0].length
    const [start, end] = around(text, from, to)
    const said = text.slice(start, end)
    if (!givesCode(said, m[0]) || OTHER_CODE.test(said)) return
    if (isBeside && suppressed(from, to)) return
    const before = text.slice(lineAround(text, from, to).start, from)
    if (isDirect || (!isBeside && /^\d[\d -]*\d$/.test(m[0]) && !DISCLAIMER_LINE.test(before) && !NOT_DIRECT.test(before))) given.push([from, to])
    const money = messageMoney(from)
    for (const form of [m[0], m[0].replace(/[ -]/g, '')]) {
      const read = windows.get(form) ?? new Set<number>()
      windows.set(form, read)
      const kept = found.get(form) ?? { said: '', money: false }
      found.set(form, kept)
      kept.money ||= money
      if (read.has(start) || kept.said.length >= SAID_MAX) continue
      read.add(start)
      kept.said = `${kept.said}\n${said}`.slice(0, SAID_MAX)
    }
  }
  for (const { m, direct } of sure) keep(m, false, direct)
  given.sort((a, b) => a[0] - b[0])
  for (const m of beside) keep(m, true, false)
  // A code alone on its line is said around it, in the lines just before and after (a mail's body).
  for (const kept of found.values()) kept.money ||= saysMoney(kept.said)
  return found
}

/** Who sent a message of hers: a mail's From, or an SMS's sender (a number says nothing; the message's own words do). */
export type Sender = { mail: string | null | undefined } | { sms: string | null | undefined }

/** A name as it is compared: lower case, without accents, letters and digits only. */
const plainName = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
/** «GitHub» ↔ github.com: the label of a site that names it, the one before its ending. */
const brandOf = (site: string) => plainName(site.split('.')[0] ?? '')
/** A site written as an address, in small letters as addresses are («github.com», «@github.com #482913»): never two sentences with no space between them. */
const HOST = /(?<![\p{L}\p{N}.-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?![\p{L}\p{N}-])/gu
const WORDS = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu

/** The address a From header gives: the one in angle brackets, never one written inside the display name. */
function mailHost(from: string): string | undefined {
  const t = from.trim()
  const address = /<([^<>\s]+)>\s*$/.exec(t)?.[1] ?? (/^[^\s<>"',;]+$/.test(t) ? t : '')
  return /^[^@\s]+@((?:[a-z0-9-]+\.)+[a-z]{2,24})$/i.exec(address)?.[1]?.toLowerCase()
}

/**
 * The names an SMS gives of who sends it, where a message names someone: the name it is sent under, what stands
 * before its first colon («ACME: …», whole and word by word), and a word with a capital inside a sentence («tu código
 * de GitHub es…»). Not every word of it: a site called like any word of a bank's message would otherwise be the bank.
 * A message all in capitals names nobody by its capitals, and a word that only says «code» names nobody.
 */
function namesIn(message: string, sender: string): string[] {
  const words = (text: string) => (text.match(WORDS) ?? []).flatMap((w) => (w.includes('-') ? [w, ...w.split('-')] : [w]))
  const lead = /^\s*([^:\n]{2,40}):/.exec(message)?.[1] ?? ''
  const inside = /\p{Ll}/u.test(message) ? message.split(/[.!?¡¿:\n]+/).flatMap((sentence) => words(sentence).slice(1).filter((w) => /\p{Lu}/u.test(w))) : []
  return [...words(sender), ...words(lead), lead, ...inside].filter((w) => !CODE_WORD.test(w) && !/^\d+$/.test(w)).map(plainName).filter((w) => w.length >= 3)
}

/**
 * Who may ask for a code, as kept: `d:` a site (a registrable domain), `w:` a name an SMS gives (namesIn), `a:` the
 * name of a mail sender's site (for an app of that name, never for another site).
 */
function sentBy(sender: Sender, said: string): string[] {
  if ('mail' in sender) {
    const host = mailHost(String(sender.mail ?? ''))
    const site = host && siteOf(host)
    return site?.includes('.') ? [`d:${site}`, `a:${brandOf(site)}`] : []
  }
  const sites = [...`${said}\n${sender.sms ?? ''}`.matchAll(HOST)].map((m) => `d:${siteOf(m[1]!)}`)
  return [...sites, ...namesIn(said, String(sender.sms ?? '')).map((w) => `w:${w}`)]
}

interface Kept {
  /** Until when it may be typed (HER_CODE_MS after it was last read). */
  typed: number
  /** Until when it is kept, and leaves through nothing (HER_CODE_KEPT_MS). */
  until: number
  /** Digests of who may ask for it (sentBy). Nobody, when its message is about money. */
  from: Set<string>
  /** Its message is about money: hers to type wherever it is asked for, however it is read again. */
  money: boolean
  /** Digits only, and how many: such a code of six or more is told inside a longer run of digits too. */
  digits: number
  /** Of a code of digits only, digests of how it begins (its first three digits, four… short of all of them): what tells it typed a piece or a key at a time. */
  starts: string[]
  /** The reading that brought it (noteHerCodes). */
  reading: number
  /** Its quick hash (quickOf), as its digest is the map's key. */
  quick: number
}

/** The fewest digits of a code's beginning that are told as part of it. */
const START_MIN = 3
const startDigest = (digits: string) => digest(`start:${digits}`)

/** Conversation → digest of a code read in her channels → until when, and where, it may be typed. */
const codes = new Map<string, Map<string, Kept>>()
let readings = 0

/** The codes a conversation still keeps. */
function live(conversationId: string): Map<string, Kept> | undefined {
  const mine = codes.get(conversationId)
  if (!mine) return undefined
  const now = Date.now()
  for (const [code, kept] of mine) if (kept.until <= now) mine.delete(code)
  return mine.size ? mine : undefined
}

/**
 * A conversation that holds too many codes lets go of the reading that brought the most of them first (a mail made of
 * «codes», read once or again, never pushes out the one her bank sent); among equals, of the oldest.
 */
function trim(mine: Map<string, Kept>) {
  while (mine.size > KEPT) {
    const sizes = new Map<number, number>()
    for (const kept of mine.values()) sizes.set(kept.reading, (sizes.get(kept.reading) ?? 0) + 1)
    const most = Math.max(...sizes.values())
    const reading = Math.min(...[...sizes].filter(([, n]) => n === most).map(([id]) => id))
    let over = mine.size - KEPT
    for (const [code, kept] of mine) {
      if (!over) break
      if (kept.reading === reading && over--) mine.delete(code)
    }
  }
}

/**
 * A reading of her own channels in this conversation: the codes it shows are hers, each with who sent it, to be typed
 * for the next fifteen minutes and kept from leaving for a day. One whose message is about money is nobody's to ask
 * for, in this reading and in any other of it.
 */
export function noteHerCodes(conversationId: string, text: unknown, sender: Sender) {
  const found = readCodes(String(text ?? ''))
  if (!found.size) return
  const mine = live(conversationId) ?? new Map<string, Kept>()
  const reading = ++readings
  const now = Date.now()
  // A mail says what its code is for in another line than the code's: read whole, once, when it is one mail (it has a
  // sender; a page of her mail is many, and its codes are nobody's anyway).
  const mailMoney = 'mail' in sender && !!sender.mail && saysMoney(text)
  for (const [code, { said, money: itsMoney }] of found) {
    const key = digest(code)
    const before = mine.get(key)
    const money = !!before?.money || itsMoney || mailMoney
    // Read again (a subject, then its mail): whoever either reading says sent it.
    const from = new Set(money ? [] : [...(before?.from ?? []), ...sentBy(sender, said).map(digest)])
    const digits = /^\d+$/.test(code) ? code.length : 0
    const starts = Array.from({ length: Math.max(0, digits - START_MIN) }, (_, i) => startDigest(code.slice(0, START_MIN + i)))
    mine.delete(key)
    mine.set(key, { typed: now + HER_CODE_MS, until: now + HER_CODE_KEPT_MS, from, money, digits, starts, reading, quick: quickOf(code) })
  }
  trim(mine)
  codes.delete(conversationId)
  codes.set(conversationId, mine)
  if (codes.size > 500) codes.delete(codes.keys().next().value!)
}

/** The code a typed text is, whole (its groups joined or as written), if this conversation read it in her channels and still keeps it. */
function wholeCode(conversationId: string, text: unknown): Kept | undefined {
  const mine = live(conversationId)
  const typed = String(text ?? '').trim()
  if (!mine || typed.length < 4 || typed.length > 24) return undefined
  return [typed, typed.replace(/[ -]/g, '')].map((form) => mine.get(digest(form))).find(Boolean)
}

/** Whether `text` is, whole, a code read in her channels in this conversation a moment ago: one that may still be typed. */
export function isHerCode(conversationId: string, text: unknown): boolean {
  return (wholeCode(conversationId, text)?.typed ?? 0) > Date.now()
}

/** Whether that code's message was about money: it confirms a payment, wherever it is asked for. */
export function isMoneyCode(conversationId: string, text: unknown): boolean {
  return !!wholeCode(conversationId, text)?.money
}

/** Whether `text` is, whole, a code any of her conversations keeps: a code, though not this conversation's, or no longer, to type. */
export function isCodeOfHers(text: unknown): boolean {
  return [...codes.keys()].some((conversationId) => !!wholeCode(conversationId, text))
}

/** A code of this many digits or more is told wherever it is, glued to other characters too; a shorter one, only by itself. */
const LONG = 6
/** Digits one after another, with at most one space, dot or hyphen between two of them. */
const DIGIT_RUN = /\d(?:[ .\-_]?\d){3,}/g
const WORD_RUN = new RegExp(`${START}[A-Za-z0-9]{2,8}(?:-[A-Za-z0-9]{2,8})?${END}`, 'gu')

/**
 * A code of her channels inside a text, as the text has it: by itself between the ends of words (whatever its case,
 * its digits spaced out or not), or, for one of six digits or more, glued to what is around it. Whichever of her
 * conversations read it: what one agent read reaches another in its answer, and is no more that one's to pass on.
 * Inside a date or a time too: one that holds it cannot be told from her code written as a date, or hidden in its
 * seconds.
 */
export function herCodeIn(text: unknown): string | undefined {
  const read = [...codes.keys()].flatMap((conversationId) => live(conversationId) ?? [])
  if (!read.length) return undefined
  const entries = read.flatMap(mine => [...mine.values()])
  const quick = new Set(entries.map(code => code.quick))
  const numericLengths = new Set(entries.map(code => code.digits))
  const long = [...numericLengths].filter(n => n >= LONG)
  // A negative quick hash needs neither a substring nor a cache entry. Only a positive
  // candidate is materialized and compared against the keyed digests.
  const kept = (value: string, from = 0, to = value.length) => {
    if (!quick.has(quickOf(value, from, to))) return false
    const key = digest(from === 0 && to === value.length ? value : value.slice(from, to))
    return read.some(mine => mine.has(key))
  }
  const t = String(text ?? '')
  const letter = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch)
  for (const m of t.matchAll(DIGIT_RUN)) {
    const run = m[0].replace(/\D/g, '')
    if ((run.length >= LONG || !(letter(t[m.index - 1]) || letter(t[m.index + m[0].length]))) && numericLengths.has(run.length) && kept(run)) return m[0]
    for (const n of long) for (let i = 0; i + n <= run.length; i++) if (kept(run, i, i + n)) return m[0]
  }
  // All long, purely numeric codes were covered, including those inside a larger run.
  if ([...numericLengths].every(n => n >= LONG)) return undefined
  const numericOnly = !numericLengths.has(0)
  for (const m of t.matchAll(WORD_RUN)) {
    if (numericOnly) {
      const digits = m[0].replace('-', '')
      if (digits.length < LONG && numericLengths.has(digits.length) && kept(digits)) return m[0]
      continue
    }
    // A code is four characters or more (wholeCode), with a digit among them.
    if (m[0].length < 4 || !/\d/.test(m[0])) continue
    const upper = m[0].toUpperCase()
    if (kept(m[0]) || (upper !== m[0] && kept(upper)) || (upper.includes('-') && kept(upper.replace('-', '')))) return m[0]
  }
  return undefined
}

/**
 * The digits a text ends in, a space, a dot or a hyphen between them or not: read from where they begin, never again
 * from each digit of a run that does not end the text.
 */
const LAST_DIGITS = /(?<!\d[ .\-_]?)\d(?:[ .\-_]?\d)*\s*$/

/**
 * Whether the digits a text ends in are how a code of her channels begins (three of them or more): the code on its
 * way out a piece or a key at a time, before the piece that would complete it. Whichever conversation read it, while
 * it may still be typed: three digits are too little to be told from any other number for a whole day.
 */
export function herCodeStarts(text: unknown): boolean {
  const digits = LAST_DIGITS.exec(String(text ?? ''))?.[0].replace(/\D/g, '') ?? ''
  if (digits.length < START_MIN) return false
  const ends = new Set(Array.from({ length: Math.min(digits.length, 8) - START_MIN + 1 }, (_, i) => startDigest(digits.slice(-(START_MIN + i)))))
  const now = Date.now()
  return [...codes.keys()].some((conversationId) => [...(live(conversationId)?.values() ?? [])].some((kept) => kept.typed > now && kept.starts.some((start) => ends.has(start))))
}

/**
 * How the code `text` is, whole, tied to the place it would be typed in, while it may be typed: `site`, the page is on
 * the sender's own registrable domain (a mail's, or the address an SMS gives); `name`, the place is only called as an
 * SMS says («GitHub» for github.com, and for any other site of that name: tools/provenance.ts codeHost), or is an app
 * of hers by its names. A code whose sender could not be told, or whose message is about money, is nobody's to ask for.
 */
export function codeIsFrom(conversationId: string, text: unknown, place: { site: string } | { app: (string | null | undefined)[] }): 'site' | 'name' | undefined {
  const code = wholeCode(conversationId, text)
  if (!code?.from.size || code.typed <= Date.now()) return undefined
  const has = (kind: string, name: string) => name.length >= 3 && code.from.has(digest(`${kind}:${name}`))
  if ('site' in place) {
    const site = siteOf(place.site)
    if (!site.includes('.')) return undefined
    return has('d', site) ? 'site' : has('w', brandOf(site)) ? 'name' : undefined
  }
  // An app's name as one word («WhatsApp»), or the last label of its bundle id.
  return place.app.map((name) => plainName(String(name ?? '').split('.').at(-1) ?? '')).some((name) => has('w', name) || has('a', name)) ? 'name' : undefined
}

/** A place a code is asked for: a page's site, or an app of hers by its names (its name, its bundle id). */
export type CodePlace = { site: string } | { app: (string | null | undefined)[] }

/**
 * The code one message of hers gives for `place`, as codeIsFrom would tie it (tools/code-finder.ts reads her Mensajes
 * and her mail for it, and the model never sees it): `site`, the sender is the page's own site; `name`, the message
 * only calls the place as it is called. Never the code of a message about money, never one whose sender cannot be
 * told, and when a message gives several, the longest form of the first that fits (its groups joined).
 */
export function codeFor(text: unknown, sender: Sender, place: CodePlace): { code: string; how: 'site' | 'name' } | undefined {
  const t = String(text ?? '')
  const found = readCodes(t)
  if (!found.size || ('mail' in sender && !!sender.mail && saysMoney(t))) return undefined
  const site = 'site' in place ? siteOf(place.site) : ''
  if ('site' in place && !site.includes('.')) return undefined
  const names = 'app' in place ? place.app.map((name) => plainName(String(name ?? '').split('.').at(-1) ?? '')).filter((n) => n.length >= 3) : []
  for (const [code, { said, money }] of found) {
    if (money) continue
    const from = new Set(sentBy(sender, said))
    const how = 'site' in place ? (from.has(`d:${site}`) ? 'site' : from.has(`w:${brandOf(site)}`) && brandOf(site).length >= 3 ? 'name' : undefined) : names.some((n) => from.has(`w:${n}`) || from.has(`a:${n}`)) ? 'name' : undefined
    if (!how) continue
    // The same code as written and joined: the form without its separators, which every field takes.
    const joined = code.replace(/[ -]/g, '')
    const longest = [...found.keys()].map((c) => c.replace(/[ -]/g, '')).filter((c) => c.startsWith(joined) || joined.startsWith(c)).sort((a, b) => b.length - a.length)[0] ?? joined
    return { code: longest, how }
  }
  return undefined
}

/** Her mail and her messages as web pages, in Faro's browser or in hers. */
const WEB_CHANNELS = new Set(['mail.google.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'mail.proton.me', 'mail.yahoo.com', 'icloud.com', 'app.fastmail.com', 'mail.zoho.com', 'messages.google.com', 'web.whatsapp.com', 'web.telegram.org'])

/**
 * Whether a page is one of her channels: a reading of it is a reading of her mail or her messages, and a code it shows
 * is hers (noteHerCodes). A page does not say who sent what, so such a code has no sender: it is never typed, and never passed on.
 */
export function webChannel(url: unknown): boolean {
  try {
    return WEB_CHANNELS.has(new URL(String(url)).hostname.toLowerCase().replace(/^www\./, ''))
  } catch {
    return false
  }
}

/** Conversation → the place (a site, an app) a code of her channels was just written in, and until when that counts. */
const written = new Map<string, { place: string; until: number }>()

/** A code of her channels was written in `place`: what sends it from there is judged as the code was (codeJustWritten). */
export function noteCodeWritten(conversationId: string, place: string | undefined) {
  if (!place) return
  written.set(conversationId, { place, until: Date.now() + HER_CODE_MS })
  if (written.size > 500) written.delete(written.keys().next().value!)
}

/** Whether a code of her channels was written in `place` a moment ago and nothing has sent it yet: Enter or a button there may be what confirms with it. */
export function codeJustWritten(conversationId: string, place: string | undefined): boolean {
  const w = written.get(conversationId)
  return !!w && w.place === place && w.until > Date.now()
}

/** The step that sends the code just written was looked at and may go: the ones after it are steps like any other. */
export function codeSent(conversationId: string) {
  written.delete(conversationId)
}
