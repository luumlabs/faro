/** Presentation only: included in live frames, never moves the person's system pointer or intercepts input. */
export function paintBrowserCursor(x: number, y: number, pressed = true, remote = false) {
  let marker = document.getElementById('__faro_cursor')
  if (!marker) {
    marker = document.createElement('div')
    marker.id = '__faro_cursor'
    marker.setAttribute('aria-hidden', 'true')
    marker.setAttribute('role', 'presentation')
    marker.style.cssText = 'position:fixed;left:0;top:0;width:28px;height:34px;z-index:2147483647;pointer-events:none!important;user-select:none;transition:transform 100ms ease-out;contain:strict'
    const root = marker.attachShadow({ mode: 'closed' })
    root.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="34" viewBox="0 0 28 34" style="overflow:visible;filter:drop-shadow(0 1px 2px #0008)"><path d="M3 2L3 25L9 19L14 30L19 28L14 17L23 17Z" fill="#1684ff" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg>'
    document.documentElement.append(marker)
  }
  marker.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`
  // The chat draws a full-size cursor from numeric metadata. Avoid baking a second scaled cursor into its image.
  marker.style.opacity = remote ? '0' : '1'
  marker.style.filter = pressed ? 'drop-shadow(0 0 5px #1684ff)' : ''
}
