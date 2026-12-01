/**
 * Opaque authority for a captured document/viewport, separate from a human control lease. `frameId` names one picture
 * of that view: the desktop gives each frame its own, and her input carries the one she was looking at, so a tap can
 * be put on the content she saw if the page scrolled since (desktop/src/live-frame.ts FrameBook).
 */
export type LiveViewScope = { viewId?: unknown; viewportId?: unknown; controlId?: unknown; frameId?: unknown; private?: unknown; surfaceId?: unknown }

export function liveViewToken(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) ? value : undefined
}

export function liveViewScope(value: LiveViewScope) {
  const viewId = liveViewToken(value.viewId), viewportId = liveViewToken(value.viewportId), controlId = liveViewToken(value.controlId), frameId = liveViewToken(value.frameId)
  return { ...(viewId ? { viewId } : {}), ...(viewportId ? { viewportId } : {}), ...(controlId ? { controlId } : {}), ...(frameId ? { frameId } : {}) }
}
