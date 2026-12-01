import { visible } from '../components/approval-words.ts'
import { t, type Key } from '../i18n/index.ts'

/*
 * La Mac en «Estado», antes de dibujarla: qué acceso le falta a Faro y la única cosa que lo arregla, qué pasa con
 * la pantalla bloqueada (dicho como es), el paso que toca de la protección para usarla bloqueada, y los pocos
 * ajustes que Faro puede bajar hablando pero solo ella puede volver a subir. Sin React y sin DOM
 * (ui/test/mac-acceso.test.ts).
 */

// ── Acceso a la Mac ──

export type Pane = 'accessibility' | 'screen'

/** Lo que dice la app de la Mac (window.faroDesktop.macAccess): los dos permisos y de quién es la fila que cuenta. */
export interface MacAccess {
  accessibility: boolean
  screenRecording: boolean
  app?: { name: string }
  mismatch?: boolean
  canRepair?: boolean
}

export const missingPanes = (a: Pick<MacAccess, 'accessibility' | 'screenRecording'>): Pane[] => [...(a.accessibility ? [] : (['accessibility'] as Pane[])), ...(a.screenRecording ? [] : (['screen'] as Pane[]))]

export interface PaneTried {
  /** Listas de Ajustes del Sistema que ella ya abrió desde aquí. */
  opened: ReadonlySet<Pane>
  /** La que se está esperando ahora mismo (recién abierta). */
  waiting: Pane | null
  /** Volvió a Faro después de abrirla y, leído de nuevo, sigue faltando. */
  back: boolean
}

export interface PaneLine {
  pane: Pane
  line: string
  detail: string
  /** Lo único que lo arregla: abrir su lista, o quitar la fila vieja de Faro y volver a añadirla. */
  act: 'grant' | 'repair'
}

/**
 * Un permiso que falta, en una línea con su única acción. Si ya abrió esa lista, volvió y sigue faltando, el
 * interruptor está apagado o es de una versión anterior de Faro: desde fuera no se distingue, así que se ofrece
 * «Reparar» donde esta copia puede hacerlo, y si no, los pasos a mano.
 */
export function paneLine(pane: Pane, access: MacAccess, tried: PaneTried): PaneLine {
  const line = t(pane === 'accessibility' ? 'concedido.faltaApps' : 'concedido.faltaPantalla')
  // Mientras espera otra lista que acaba de abrir, de esta no se sabe nada nuevo: no se le ofrece quitar su fila.
  const stale = tried.opened.has(pane) && (tried.back || tried.waiting === null)
  if (stale) return access.canRepair ? { pane, line, detail: t('concedido.repararQue'), act: 'repair' } : { pane, line, detail: t('concedido.quitaYVuelve'), act: 'grant' }
  if (tried.waiting === pane) return { pane, line, detail: t('concedido.esperando'), act: 'grant' }
  // El ayudante responde por otra app que este Faro (en desarrollo): esa fila es la que hay que activar.
  const other = access.mismatch && access.app?.name ? visible(access.app.name).slice(0, 60) : ''
  return { pane, line, detail: other ? t('concedido.permisoDeOtra', { name: other }) : '', act: 'grant' }
}

// ── Con la pantalla bloqueada ──

/** Lo que pasa de verdad con la pantalla bloqueada, según el interruptor y si la protección está lista. */
export function lockedWords(on: boolean, protectionReady: boolean): string {
  if (!on) return t('concedido.bloqueadaNo')
  return t(protectionReady ? 'concedido.bloqueadaSi' : 'concedido.bloqueadaSinProteccion')
}

/** Lo que dice la app de la Mac de la protección (window.faroDesktop.protectedSetup('status')). */
export interface ProtectionSetup {
  supported: boolean
  installed: boolean
  test: 'idle' | 'awaitingUnlock' | 'verified'
}

/** Lo que dice el servidor (GET /api/mac/protected-access): si de verdad funciona. */
export interface ProtectionStatus {
  available?: boolean
  /** Si el control de la Mac pudo comprobar el servicio instalado y este le contestó (los antiguos no lo dicen). */
  brokerReachable?: boolean
  guardianAccessibility?: boolean | null
  guardianInputMonitoring?: boolean | null
}

export const protectionReady = (setup: ProtectionSetup | null | undefined, status: ProtectionStatus | null | undefined) => !!setup?.installed && status?.available === true

export type ProtectionAct = 'install' | 'permissions' | 'test' | 'finish'

export interface ProtectionStep {
  line: string
  /** El paso que toca, si hay uno. */
  act?: ProtectionAct
  /** Hay una prueba a medias que se puede dejar. */
  cancel?: boolean
  /** Está instalada: se puede quitar. */
  remove?: boolean
}

const ACT_WORD: Record<ProtectionAct, Key> = { install: 'concedido.instalar', permissions: 'concedido.darAcceso', test: 'concedido.probar', finish: 'concedido.confirmar' }
export const protectionActWord = (act: ProtectionAct) => t(ACT_WORD[act])

/**
 * La protección para usar la Mac bloqueada, en una línea con el paso que toca. Sin instalar solo se menciona si ella
 * quiere usar la Mac bloqueada; instalada se enseña siempre, porque lo que puso con su contraseña de administrador
 * tiene que poder quitarlo. `status` sin llegar no es «lista»: se dice que no se sabe.
 */
export function protectionStep(setup: ProtectionSetup | null | undefined, status: ProtectionStatus | null | undefined, wanted: boolean): ProtectionStep | null {
  if (!setup?.supported) return null
  if (setup.test !== 'idle') return { line: t('concedido.proteccionConfirmar'), act: 'finish', cancel: true }
  if (!setup.installed) return wanted ? { line: t('concedido.proteccionInstalar'), act: 'install' } : null
  if (!status) return { line: t('concedido.proteccionSinSaber'), remove: true }
  if (status.available === true) return { line: t('concedido.proteccionLista'), remove: true }
  // Instalada y sin contestar, Faro no puede usar sus apps ni desbloqueada, y una prueba no pasaría: se quita y se vuelve a instalar.
  if (status.brokerReachable === false) return { line: t('concedido.proteccionNoResponde'), remove: true }
  if (status.guardianAccessibility === false || status.guardianInputMonitoring === false) return { line: t('concedido.proteccionPermisos'), act: 'permissions', remove: true }
  return { line: t('concedido.proteccionProbar'), act: 'test', remove: true }
}

// ── La Mac, vista desde el iPhone ──

/** Lo que lee el servidor de la Mac (GET /api/mac/access). */
export interface RemoteMacAccess {
  available?: boolean
  accessibility?: boolean
  screenRecording?: boolean
}

/**
 * Una línea tenue en el iPhone: lo que le falta a Faro en la Mac (se da allí) y si deja las apps al bloquearse.
 * Vacía cuando no hay nada que decir. `known`: el tablero de estado ya dijo lo del acceso; no se repite.
 */
export function afarWords(access: RemoteMacAccess | null | undefined, whileLocked: unknown, known = false): string {
  const parts: string[] = []
  if (access?.available && !known) {
    const apps = access.accessibility === false
    const screen = access.screenRecording === false
    if (apps || screen) parts.push(t(apps && screen ? 'concedido.macFaltaTodo' : apps ? 'concedido.macFaltaApps' : 'concedido.macFaltaPantalla'), t('concedido.macSeDaAlli'))
  }
  if (whileLocked === 'stop') parts.push(t('concedido.macBloqueadaNo'))
  return parts.join(' ')
}

// ── Lo que Faro puede bajar hablando y solo ella puede volver a subir ──

/*
 * Tres ajustes del registro del servidor (server/src/settings/registry.ts) tienen un sentido que es suyo: pasar la
 * iniciativa a «auto», volver a usar la Mac bloqueada, dejar la pantalla siempre encendida. Faro puede bajarlos en
 * una conversación; subirlos es de ella, aquí. El servidor no ofrece una ruta que devuelva el registro con sus
 * opciones: esta tabla es la única copia en la interfaz, y lo que se muestra después de cambiar es siempre lo que
 * devolvió el servidor.
 */

export const INITIATIVE = ['off', 'observe', 'auto'] as const
export type Initiative = (typeof INITIATIVE)[number]

const INITIATIVE_WORD: Record<Initiative, { label: Key; detail: Key }> = {
  off: { label: 'concedido.iniciativaOff', detail: 'concedido.iniciativaOffQue' },
  observe: { label: 'concedido.iniciativaObserve', detail: 'concedido.iniciativaObserveQue' },
  auto: { label: 'concedido.iniciativaAuto', detail: 'concedido.iniciativaAutoQue' },
}

/** El valor que tiene ahora, o null si el servidor todavía no lo ha dicho (no se afirma nada mientras tanto). */
export function initiativeOf(settings: Record<string, unknown> | null | undefined): Initiative | null {
  const v = settings?.proactivity
  return (INITIATIVE as readonly unknown[]).includes(v) ? (v as Initiative) : null
}

export const initiativeOptions = (): { value: Initiative; label: string }[] => INITIATIVE.map((value) => ({ value, label: t(INITIATIVE_WORD[value].label) }))
export const initiativeDetail = (value: Initiative) => t(INITIATIVE_WORD[value].detail)

/** El interruptor «Usar la Mac con la pantalla bloqueada»: encendido es `background`. Null mientras no se sabe. */
export function whileLockedOf(settings: Record<string, unknown> | null | undefined): boolean | null {
  const v = settings?.macWhileLocked
  return v === 'background' ? true : v === 'stop' ? false : null
}
export const whileLockedPatch = (on: boolean) => ({ macWhileLocked: on ? 'background' : 'stop' })

/**
 * «Dejar la pantalla siempre encendida» solo existe cuando la Mac se queda siempre despierta: en cualquier otro caso
 * el servidor la apaga, y un interruptor que no se queda encendido mentiría. Null: no se enseña.
 */
export function displayAwakeOf(settings: Record<string, unknown> | null | undefined): boolean | null {
  if (settings?.keepAwake !== 'always' || typeof settings.keepDisplayAwake !== 'boolean') return null
  return settings.keepDisplayAwake
}
