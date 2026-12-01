/*
 * Which of her devices Faro's iOS app is running on, by the name she calls it. The app is the same on an iPhone and
 * on an iPad, and what it says about itself («Conecta este iPad con tu Mac») names the one in her hands: every
 * message gets it as `{device}` (i18n/index.ts). Pure and without imports, so it is tested in node
 * (ui/test/dispositivo.test.ts).
 */

export type DeviceName = 'iPhone' | 'iPad' | 'Android'

export interface DeviceEnv {
  /** Faro's iOS app (`platform === 'mobile'`), not the Mac app nor a browser tab. */
  native: boolean
  /** `navigator.userAgent`. */
  userAgent: string
  /** `navigator.maxTouchPoints`. */
  maxTouchPoints: number
}

/**
 * An iPad's web view says «iPad», or «Macintosh» when it asks for desktop pages: only there does a Macintosh have a
 * touch screen. Outside the iOS app (the Mac, a browser) nothing says «este {device}», and it is «iPhone».
 */
export function deviceName(env: DeviceEnv): DeviceName {
  if (!env.native) return 'iPhone'
  if (/\bAndroid\b/i.test(env.userAgent)) return 'Android'
  return /\biPad\b/.test(env.userAgent) || (/\bMacintosh\b/.test(env.userAgent) && env.maxTouchPoints > 1) ? 'iPad' : 'iPhone'
}

/**
 * How the in-app Safari comes up: a sheet on a phone-width window of an iPhone, the whole screen on anything else.
 * «popover» on an iPad is a real popover and, with no size, an empty box, and an iPad stays that wide in a Split View
 * half or a narrow Stage Manager window, so there the device decides, not the width (the shell's own breakpoint:
 * shell.css).
 */
export const externalStyle = (width: number, device: DeviceName): 'popover' | 'fullscreen' =>
  device === 'iPhone' && width <= 720 ? 'popover' : 'fullscreen'
