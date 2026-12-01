/**
 * Whether a key press in the composer sends the message. On the Mac, Return sends and Shift+Return writes a new
 * line. On the phone and the iPad the return key of the on-screen keyboard writes a new line (the button sends), but
 * Cmd+Return or Ctrl+Return (a hardware keyboard, such as the iPad's Magic Keyboard) sends, as on the Mac.
 */
export function sendsOnKey(e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean }, mobileLayout: boolean): boolean {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return false
  return !mobileLayout || e.metaKey || e.ctrlKey
}
