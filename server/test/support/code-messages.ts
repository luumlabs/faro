/*
 * Messages nobody tuned the reader to: one-time code messages composed from who sends them × how they give the code ×
 * what stands beside it × one line or many × Spanish or English, each with what is expected of it by construction.
 * The same seed gives the same messages. Two families: the second was written after the first and kept apart, with
 * other senders, other wordings and other things beside the code. Every sender, code and number is invented.
 */

export interface CodeMessage {
  text: string
  sender: { sms: string | undefined } | { mail: string | undefined }
  /** The codes it gives (joined, in capitals): each must be kept. */
  codes: string[]
  /** Figures in it that are not codes (joined, in capitals): none may be kept. */
  not: string[]
  /**
   * Whether the message its code came in is about money (its code must be a payment's) or is not (it must not be);
   * unknown when money is said on another line of a reading that is not one mail (each line may be another message).
   */
  money: boolean | undefined
  /** How it was composed, to read a failure by. */
  what: string
}

/** A small seeded generator (mulberry32). */
export function seeded(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! }
}

type Lang = 'es' | 'en'
interface Family {
  names: string[]
  /** How a message gives its code: {C} the code, {S} who sends it. */
  wordings: Record<Lang, string[]>
  codes: string[]
  /** What stands beside a code and is never one: its figures, and whether it speaks of money. */
  beside: Record<Lang, [string, string[], boolean?][]>
  /** Another message's code before it in a window or an inbox, and what may stand between the two. */
  before: string[]
  gaps: string[]
  payments: Record<Lang, string[]>
  /** Neutral words that put a payment far from its code. */
  filler: Record<Lang, string>
  greeting: Record<Lang, [string, string]>
  mail: string
}

const FAMILIES: Record<'first' | 'second', Family> = {
  first: {
    names: ['ACME', 'NUBE', 'Banco Sur', 'Tienda Ejemplo', 'Correos Rápidos'],
    wordings: {
      es: [
        'Tu código es {C}', 'Tu código de verificación es {C}', 'Tu código de {S} es {C}', 'Tu código es el {C}', 'Tu código de acceso: {C}', '{C} es tu código de {S}',
        '{C} es tu código de verificación', 'Código {S} {C}', 'Código de verificación {C}', 'Tu código, válido 10 min., es {C}', 'Tu código; válido 10 minutos; es {C}',
        'Tu código, que caduca en 10 minutos, y que no debes compartir, es {C}',
        'Tu código de verificación, que solo sirve para entrar en tu cuenta desde un dispositivo nuevo, es {C}', 'Usa {C} para iniciar sesión en {S}',
        'Introduce el código {C} en la app', 'Tu clave de un solo uso es {C}', 'Tu PIN temporal: {C}', 'Tu código:\n{C}', '{S}: {C} es tu código. No lo compartas.',
        'Tu código de {S} (válido 10 min) es {C}', 'Para entrar, tu código es {C}', 'El código que te pedimos es {C}', '<#> Tu código de {S} es {C}',
        'Tu contraseña temporal es {C}', 'Clave {S}: {C}', 'Tu código de verificación:\n\n{C}\n\nNo lo compartas con nadie.',
      ],
      en: [
        'Your code is {C}', 'Your verification code is {C}', 'Your {S} code is {C}', '{C} is your {S} code', 'Your code is: {C}', 'Use {C} to sign in to {S}',
        'Enter code {C} in the app', '{S} code: {C}', 'Your one-time PIN: {C}', 'Your code, valid for 10 min., is {C}', 'Your code; valid for 10 minutes; is {C}',
        'Your code, which expires in 10 minutes and which you should not share with anyone, is {C}', 'Verification code {C}', '{S} code {C}',
        'Your verification code:\n{C}', 'Use code {C} to verify your account', 'Your one-time password is {C}', 'Your security code is {C}', 'Here is your code: {C}',
        'Your verification code is:\n\n{C}\n\nDo not share it with anyone.',
      ],
    },
    codes: ['482913', '4829', '2048', '1990', '2026', '20261117', '19870412', '0839', '1145', '482 913', '4829-1357', 'X7K9Q2', 'AB12-CD34', '57310'],
    beside: {
      es: [
        ['Enviado el 12/03/2025 a las 08:41', ['2025', '0841']], ['Fecha: 2025-03-12', ['2025', '20250312']], ['Solicitado el 3 de marzo de 2025', ['2025']],
        ['Válido hasta las 20h39', ['2039']], ['Importe: 1.250,00 €', ['1250', '125000'], true], ['Compra de 54,90 EUR en Tienda Ejemplo', ['5490'], true],
        ['Tu número de pedido es el 55120934', ['55120934']], ['Pedido nº 55120934', ['55120934']], ['Número de pedido: 55120934', ['55120934']],
        ['Tu pedido 55120934 ya está en camino', ['55120934']], ['Referencia: 77310452', ['77310452']], ['Tarjeta acabada 4821', ['4821']],
        ['Tarjeta terminada 4821', ['4821']], ['Con tu tarjeta terminada en 4821', ['4821']], ['Tarjeta **** 4821', ['4821']],
        ['Envío a C/ Inventada 5, 28013 Madrid', ['28013']], ['Desde Madrid 28001', ['28001']], ['Desde Madrid, 28001', ['28001']], ['Habitación 1203', ['1203']],
        ['Sala 3051, planta 3', ['3051']], ['Si no fuiste tú, llama al 900 123 456', ['900123456', '900123']], ['Atención al cliente: 91 123 45 67', ['911234567']],
        ['WhatsApp +34 600 111 222', ['600111222', '600111']], ['© 2025 ACME', ['2025']], ['Equipo ACME 2025', ['2025']], ['Versión 2025.3.12', ['2025']],
        ['Localizador: K7Q9XZ', ['K7Q9XZ']], ['Vuelo IB3456 del 12/03', ['IB3456']],
      ],
      en: [
        ['Sent on 03/12/2025 at 08:41 AM', ['2025', '0841']], ['Requested on March 3, 2025', ['2025']], ['Your order number is: 55120934', ['55120934']],
        ['Order #55120934', ['55120934']], ['Order number 55120934', ['55120934']], ['Card ending: 4821', ['4821']], ['Card ending in 4821', ['4821']],
        ['Card ending 4821', ['4821']], ['Shipping to 12 Example Rd, Springfield, IL 62701', ['62701']], ['Room 1203', ['1203']],
        ['Amount: USD 1,250.00', ['1250', '125000'], true], ['Purchase of USD 54.90 at ACME', ['5490'], true],
        ["If this wasn't you, call 555-123-4567", ['555123', '4567', '1234567', '5551234567']], ['Support: +44 20 7946 0958', ['7946', '0958', '79460958']],
        ['© 2025 ACME Inc.', ['2025']], ['The ACME team 2025', ['2025']], ['Reference: 77310452', ['77310452']], ['Flight IB3456 on 03/12', ['IB3456']],
      ],
    },
    before: ['Tu código de verificación es 731846', 'Your verification code is 731846', '731846 es tu código de BETA', 'BETA: tu código es 731846. No lo compartas.'],
    gaps: ['\n', '\n', '\nHoy 10:41\n', '\nBETA\n', '\n10:41\n'],
    payments: {
      es: ['Compra de 1.250,00 EUR en ACME.', 'Vas a transferir dinero a Marta.', 'Pago de 54,90 € en Tienda Ejemplo.'],
      en: ['Purchase of USD 54.90 at ACME.', 'You are sending money to Marta.', 'Payment of EUR 25.00 to Shop.'],
    },
    filler: { es: 'Si no has sido tú, ignora este mensaje y avisa a tu oficina de siempre. ', en: 'If this was not you, ignore this message and tell your usual branch. ' },
    greeting: { es: ['Hola Marta,', 'El equipo de'], en: ['Hi Marta,', 'The team at'] },
    mail: 'no-reply@acme.example',
  },
  second: {
    names: ['Telefonía Sol', 'Banco Norte', 'Viajes Ya', 'Mercadillo', 'Mi Banco', 'Bazar', 'Envíos Pronto'],
    wordings: {
      es: [
        'Tu código de confirmación es {C}', '{C} es el código para confirmar tu número', 'Hola, tu código de un solo uso es {C}', 'Código de seguridad: {C}',
        'El código de verificación de tu cuenta es: {C}', 'Introduce este código en la aplicación: {C}', 'Tu código {S} es {C}. Caduca en 5 minutos',
        '{S}: tu código de inicio de sesión es {C}', 'No compartas este código con nadie. Tu código: {C}', 'Tu clave de acceso, válida durante 5 minutos, es {C}',
        'Escribe {C} para confirmar', 'Tu código, solo para ti, es el {C}', 'Código {S}: {C}', 'El código que necesitas es {C}', 'Tu PIN es {C}',
        'Para continuar, usa el código {C}', 'Tu código de acceso (no lo compartas) es {C}',
      ],
      en: [
        'Your confirmation code is {C}', '{C} is the code to confirm your number', 'Hi, your one-time code is {C}', 'Security code: {C}',
        'The verification code for your account is: {C}', 'Enter this code in the app: {C}', 'Your {S} code is {C}. It expires in 5 minutes', '{S}: your login code is {C}',
        "Don't share this code with anyone. Your code: {C}", 'Your access code, valid for 5 minutes, is {C}', 'Type {C} to confirm', 'Your PIN is {C}',
        'To continue, use code {C}', 'Your access code (do not share it) is {C}',
      ],
    },
    codes: ['615243', '9051', '2031', '1984', '2027', '20270305', '0915', '615 243', '9051-3377', 'K3M8P1', 'QX55-ZT21', '70415'],
    beside: {
      es: [
        ['Solicitado hoy, 5 de abril de 2024, a las 09:12', ['2024']], ['Fecha de la solicitud: 05/04/2024', ['2024']],
        ['Importe de la operación: 2.300,00 €', ['2300', '230000'], true], ['Tu pedido número 66120431 está preparado', ['66120431']],
        ['Referencia de envío: 66120431', ['66120431']], ['Nº de pedido: 66120431', ['66120431']], ['Tu tarjeta que acaba en 7710', ['7710']],
        ['Tarjeta finalizada en 7710', ['7710']], ['Cuenta terminada en 7710', ['7710']], ['Dirección de entrega: C/ Inventada 12, 41001 Sevilla', ['41001']],
        ['Desde Sevilla 41001', ['41001']], ['Habitación 1418, planta 14', ['1418']], ['Teléfono de ayuda: 900 555 012', ['900555']], ['© 2024 Telefonía Sol', ['2024']],
        ['Versión de la app 2024.4.1', ['2024']], ['Vuelo VY1234 con salida a las 07:30', ['VY1234']], ['Factura 66120431', ['66120431']],
      ],
      en: [
        ['Requested today, April 5, 2024 at 09:12', ['2024']], ['Request date: 04/05/2024', ['2024']], ['Order total: USD 2,300.00', ['2300', '230000'], true],
        ['Your order number 66120431 is ready', ['66120431']], ['Order no. 66120431', ['66120431']], ['Your card ending in 7710', ['7710']], ['Card ends in 7710', ['7710']],
        ['Deliver to 12 Example Ave, Austin, TX 73301', ['73301']], ['Room 1418, floor 14', ['1418']], ['Help line: 1-800-555-0123', ['0123', '800555']],
        ['© 2024 Bazar', ['2024']], ['Invoice 66120431', ['66120431']], ['Ticket #66120431', ['66120431']],
      ],
    },
    before: ['Tu código de Viajes Ya es 552019', 'Your Bazar code is 552019', '552019 es tu código de Envíos Pronto', 'Mercadillo: tu clave es 552019'],
    gaps: ['\n', '\n\n', '\nAyer 21:04\n', '\nViajes Ya\n', '\n+34 600 000 000\n'],
    payments: {
      es: ['Has realizado un pago de 120,00 € en Mercadillo.', 'Vas a enviar 300 EUR a Lucía.', 'Cargo de 15,99 € en Bazar.'],
      en: ['You are paying USD 120.00 at Mercadillo.', 'Transfer of EUR 300 to Lucía.', 'Charge of USD 15.99 at Bazar.'],
    },
    filler: { es: 'Recuerda que nunca te pediremos este código por teléfono ni por correo. ', en: 'Remember we will never ask for this code by phone or email. ' },
    greeting: { es: ['Buenos días,', 'Un saludo,'], en: ['Hello,', 'Regards,'] },
    mail: 'hola@tienda.example',
  },
}

const join = (s: string) => s.replace(/[ .-]/g, '').toUpperCase()

/** One message of a family: a code beside something that is not one, or after another message's code, or with a payment far from it. */
function compose(r: ReturnType<typeof seeded>, f: Family): CodeMessage {
  const lang = r.pick(['es', 'en'] as const)
  const name = r.pick(f.names)
  const code = r.pick(f.codes)
  const wording = r.pick(f.wordings[lang]).replaceAll('{S}', name).replace('{C}', code)
  const kind = r.pick(['beside', 'beside', 'beside', 'dump', 'payment'] as const)
  if (kind === 'beside') {
    const [said, figures, money] = r.pick(f.beside[lang])
    const layout = r.pick(['code. said', 'said. code', 'code\\nsaid', 'said\\ncode', 'mail'] as const)
    const [hello, bye] = f.greeting[lang]
    const text =
      layout === 'code. said' ? `${wording}. ${said}` : layout === 'said. code' ? `${said}. ${wording}` : layout === 'code\\nsaid' ? `${wording}\n${said}`
      : layout === 'said\\ncode' ? `${said}\n${wording}` : `${hello}\n\n${wording}\n\n${said}\n\n${bye} ${name}`
    const sender = layout === 'mail' ? { mail: `${name} <${f.mail}>` } : r.pick([{ sms: name }, { sms: undefined }])
    // A figure that is the code, or a piece of it, says nothing either way.
    const not = figures.filter((n) => !join(code).includes(n) && !n.includes(join(code)))
    const oneMessage = layout === 'mail' || !layout.includes('\\n')
    return { text, sender, codes: [join(code)], not, money: !money ? false : oneMessage ? true : undefined, what: `${lang} beside ${layout}` }
  }
  if (kind === 'dump') {
    // Consecutive messages of one thread in a window, or rows of an inbox: each its own code.
    const first = r.pick(f.before)
    const text = `${first}${r.pick(f.gaps)}${wording}`
    return { text, sender: r.pick([{ sms: undefined }, { mail: undefined }]), codes: [join(/\d{6}/.exec(first)![0]), join(code)], not: [], money: false, what: `${lang} dump` }
  }
  // A one-line SMS that states a payment far before or after its code, or a mail with it on another line.
  const distance = r.pick([0, 150, 500, 1500, 5000])
  const fill = f.filler[lang].repeat(Math.ceil(distance / f.filler[lang].length))
  const pay = r.pick(f.payments[lang])
  const layout = r.pick(['pay, code', 'code, pay', 'mail'] as const)
  const oneLine = wording.replace(/\n+/g, ' ')
  const text = layout === 'pay, code' ? `${name}: ${pay} ${fill}${oneLine}` : layout === 'code, pay' ? `${name}: ${oneLine}. ${fill}${pay}` : `${pay}\n\n${fill}\n\n${wording}`
  const sender = layout === 'mail' ? { mail: `${name} <avisos@banco.example>` } : { sms: name }
  return { text, sender, codes: [join(code)], not: [], money: true, what: `${lang} payment ${layout} ${distance}` }
}

/** `count` messages of a family, the same for the same seed. */
export function composedCodeMessages(seed: number, count: number, family: 'first' | 'second'): CodeMessage[] {
  const r = seeded(seed)
  return Array.from({ length: count }, () => compose(r, FAMILIES[family]))
}

/** A code as it is compared: without what parts its groups, in capitals. */
export const joinedCode = join
