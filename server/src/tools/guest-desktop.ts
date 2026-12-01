import { GuestDesktop } from '../headless/desktop.ts'
import { say } from '../i18n/index.ts'
import { detectSecret } from '../memory/memory.ts'
import { EFFECT_WEIGHT, effectParams, readEffect, readPurpose, withRetryVerification } from './effects.ts'
import { bool, defineTool, num, obj, str, ToolError } from './types.ts'

const observe = defineTool({
  name: 'guest_desktop_observe', group: 'mac',
  description: 'Observa el escritorio asignado a esta conversación. Devuelve su imagen actual, sesión y frame. Si la persona tiene el control, espera a que te lo devuelva.',
  parameters: obj({}),
  describe: () => ({ tool: 'guest_desktop_observe', category: 'mac', tier: 0, title: say('computer.guestObserve'), details: {} }),
  async run(_, ctx) {
    const { image, mime, session, frame, width, height, platform, canPaste } = await new GuestDesktop().observe('chat:' + ctx.conversationId)
    return { content: JSON.stringify({ session, frame, width, height, platform: platform ?? 'linux', canPaste }), images: [{ mime, data: image }], tainted: true }
  },
})

const act = defineTool<Record<string, unknown>>({
  name: 'guest_desktop_act', group: 'mac',
  description: 'Da un solo paso en el escritorio que acabas de observar. Las coordenadas son píxeles de esa captura. En Linux aislado puedes usar open y resize. En Wayland compartido solo puedes usar el puntero y el teclado en el escritorio de la persona. En macOS, busca apps con cmd+space y usa atajos de Mac. text escribe texto Unicode. En Wayland requiere canPaste y usa el portapapeles. Para pegar en una terminal Linux usa terminal=true. Comprueba el resultado observando otra vez.',
  parameters: obj({
    session: str('Sesión de la observación'), frame: str('Frame de la observación'),
    kind: str('Acción', { enum: ['open', 'text', 'key', 'click', 'scroll', 'resize'] }),
    app: str('Aplicación', { enum: ['editor', 'files', 'terminal'] }), text: str('Texto'), terminal: bool('Pegar en una terminal Wayland con Ctrl+Shift+V'), key: str('Atajo del sistema observado'),
    x: num('Coordenada horizontal'), y: num('Coordenada vertical'), button: str('Botón', { enum: ['left', 'right'] }),
    steps: num('Pasos de rueda. Positivo hacia abajo.'), size: str('Resolución', { enum: ['1024x768','1280x720','1280x800','1920x1080'] }),
    ...effectParams(),
  }, ['session', 'frame', 'kind', 'efecto', 'para_que']),
  describe(args) {
    if (typeof args.text === 'string' && detectSecret(args.text)) throw new ToolError(say('computer.guestPrivate'))
    const effect = readEffect(args.efecto)
    const title = readPurpose(args.para_que, say('computer.guestAct'))
    // Key and pointer events can change files in any app, including the guest terminal.
    return { tool: 'guest_desktop_act', category: 'mac', tier: EFFECT_WEIGHT[effect].tier === 3 ? 3 : 2,
      effect, money: effect === 'pagar', title,
      details: { Paso: [args.kind, args.app, args.key, args.button, args.x, args.y, args.steps, args.size, args.text].filter(v => v !== undefined).join(' ').slice(0, 4200) } }
  },
  async run(args, ctx) {
    ctx.signal.throwIfAborted()
    const { session, frame, efecto, para_que, ...action } = args
    if (typeof action.text === 'string' && detectSecret(action.text)) throw new ToolError(say('computer.guestPrivate'))
    const desktop = new GuestDesktop()
    await desktop.act('chat:' + ctx.conversationId, { session, frame, id: frame, action })
    return { content: say('computer.guestDispatched'), outcome: 'unverified', effect: 'unknown', next: 'observe', tainted: true }
  },
})

export const guestDesktopTools = [observe, withRetryVerification(act)]
