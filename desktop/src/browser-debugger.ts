import type { WebContents, WebFrameMain } from 'electron'

const leases = new WeakMap<WebContents, { users: number; owned: boolean }>()
type Context = { id: number; uniqueId?: string; name: string; auxData?: { frameId?: string; isDefault?: boolean; type?: string } }
type Target = { sessionId: string; parentSession: string; frameId: string }
type DebugState = { contexts: Map<string, Map<number, Context>>; targets: Map<string, Target>; autoAttach: Map<string, Promise<void>>; generation: number }
const states = new WeakMap<WebContents, DebugState>()

function stateFor(wc: WebContents): DebugState {
  let state = states.get(wc)
  if (state) return state
  state = { contexts: new Map(), targets: new Map(), autoAttach: new Map(), generation: 0 }; states.set(wc, state)
  const s = state
  const dropSession = (sessionId: string) => {
    for (const child of [...s.targets.values()]) if (child.parentSession === sessionId) dropSession(child.sessionId)
    s.targets.delete(sessionId); s.contexts.delete(sessionId); s.autoAttach.delete(sessionId)
  }
  wc.debugger.on('message', (_event, method, params, rawSession) => {
    const sessionId = rawSession || ''
    if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe' && typeof params.sessionId === 'string' && typeof params.targetInfo.targetId === 'string') {
      // Only descendants attached through this WebContents' own flattened session are considered.
      if (sessionId && !s.targets.has(sessionId)) return
      s.targets.set(params.sessionId, { sessionId: params.sessionId, parentSession: sessionId, frameId: params.targetInfo.targetId })
    } else if (method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') dropSession(params.sessionId)
    else if (!sessionId || s.targets.has(sessionId)) {
      if (method === 'Runtime.executionContextCreated') {
        const context = params?.context
        if (context?.id) { const map = s.contexts.get(sessionId) ?? new Map(); map.set(context.id, context); s.contexts.set(sessionId, map) }
      } else if (method === 'Runtime.executionContextDestroyed') s.contexts.get(sessionId)?.delete(params.executionContextId)
      else if (method === 'Runtime.executionContextsCleared') s.contexts.delete(sessionId)
    }
  })
  wc.debugger.on('detach', () => { s.generation++; s.contexts.clear(); s.targets.clear(); s.autoAttach.clear() })
  return s
}

/** Our concurrent capture/input helpers share attachment; an existing debugger is never detached. */
export function acquireBrowserDebugger(wc: WebContents): () => void {
  let lease = leases.get(wc)
  if (!lease) {
    const owned = !wc.debugger.isAttached()
    if (owned) wc.debugger.attach('1.3')
    lease = { users: 0, owned }; leases.set(wc, lease)
  }
  lease.users++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--lease!.users) return
    leases.delete(wc)
    if (lease!.owned && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
  }
}

/** Native hit-testing chooses the frame; only our isolated preload's opaque identity is read. */
export async function pointerFrame(wc: WebContents, point: { x: number; y: number }): Promise<{ frame: WebFrameMain; documentId?: string }> {
  if (wc.mainFrame.framesInSubtree.length === 1) return { frame: wc.mainFrame }
  return hitFrame(wc, point, false)
}

export interface NativePointerTarget {
  frame: WebFrameMain
  documentId: string
  backendNodeId: number
  contextId: number
  /** The CDP session that owns this exact Node/context. Empty is the root WebContents session. */
  sessionId?: string
  /** CSS coordinates in the selected frame; derived only from native iframe geometry. */
  framePoint: { x: number; y: number }
  /** Native input is addressed to the CDP session's root, which may contain same-process child frames. */
  sessionPoint: { x: number; y: number }
}
type TargetStamp = { wc: WebContents; generation: number; context: Context; target: NativePointerTarget }
const targetStamps = new WeakMap<object, TargetStamp>()

export interface NativeFocusedTarget {
  frame: WebFrameMain
  documentId: string
  contextId: number
  /** Opaque CDP handle for the exact focused Node; no attributes, values or page text are read. */
  objectId: string
  sessionId?: string
}
type FocusStamp = { wc: WebContents; generation: number; context: Context; target: NativeFocusedTarget; disposed?: boolean }
const focusStamps = new WeakMap<object, FocusStamp>()

/** The native focus and original isolated context must still belong to this acquisition. */
export function isNativeFocusedTargetCurrent(wc: WebContents, target: NativeFocusedTarget, requireFocus = true): boolean {
  const stamp = focusStamps.get(target), state = states.get(wc)
  if (!stamp || stamp.disposed || stamp.wc !== wc || !state || stamp.generation !== state.generation || wc.isDestroyed() || !wc.debugger.isAttached()) return false
  const original = stamp.target, sessionId = original.sessionId || '', context = state.contexts.get(sessionId)?.get(original.contextId)
  if (target.frame !== original.frame || target.sessionId !== original.sessionId || target.contextId !== original.contextId || target.documentId !== original.documentId || target.objectId !== original.objectId) return false
  if (!context || (stamp.context.uniqueId ? context.uniqueId !== stamp.context.uniqueId : context !== stamp.context) || (sessionId && !state.targets.has(sessionId))) return false
  try { return !original.frame.detached && wc.mainFrame.framesInSubtree.includes(original.frame) && (!requireFocus || wc.focusedFrame === original.frame) }
  catch { return false }
}

/** Last renderer check returns only whether the exact opaque Node still owns focus in its original document. */
export async function checkNativeFocusedTarget(wc: WebContents, target: NativeFocusedTarget, text = false): Promise<boolean> {
  if (!isNativeFocusedTargetCurrent(wc, target)) return false
  const result = await wc.debugger.sendCommand('Runtime.callFunctionOn', {
    objectId: target.objectId,
    functionDeclaration: "function(expected, text) { const i = globalThis[Symbol.for('faro.remotePointer.identity')]; let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; const editable = this.isContentEditable || ((this.tagName === 'TEXTAREA' || (this.tagName === 'INPUT' && !['checkbox','radio','button','submit','reset','image','file','range','color','hidden'].includes(this.type))) && !this.disabled && !this.readOnly); return !!(this.isConnected && this.ownerDocument === document && i?.documentId === expected && this === e && !['BODY','HTML','IFRAME','FRAME'].includes(this.tagName) && (!text || editable)) }",
    arguments: [{ value: target.documentId }, { value: text }], returnByValue: true, silent: true,
  }, target.sessionId)
  return isNativeFocusedTargetCurrent(wc, target) && result.result?.value === true
}

export function releaseNativeFocusedTarget(wc: WebContents, target: NativeFocusedTarget): void {
  const stamp = focusStamps.get(target)
  if (!stamp || stamp.disposed || stamp.wc !== wc) return
  const alive = isNativeFocusedTargetCurrent(wc, target, false)
  stamp.disposed = true
  if (!alive) return
  try { void wc.debugger.sendCommand('Runtime.releaseObject', { objectId: stamp.target.objectId }, stamp.target.sessionId).catch(() => undefined) } catch {}
}

/** Resolve the native focused frame through our isolated preload identity, never through an old click point. */
export async function nativeFocusedTarget(wc: WebContents, expectedFrame: WebFrameMain): Promise<NativeFocusedTarget> {
  const state = stateFor(wc), release = acquireBrowserDebugger(wc), generation = state.generation
  let expired = false, timer: ReturnType<typeof setTimeout>
  const current = (sessionId = '') => {
    if (expired || wc.isDestroyed() || state.generation !== generation || wc.focusedFrame !== expectedFrame || expectedFrame.detached || (sessionId && !state.targets.has(sessionId))) throw new Error('native_focus_changed')
  }
  const command = async (method: string, params: Record<string, unknown>, sessionId = '') => {
    current(sessionId)
    const result = await wc.debugger.sendCommand(method, params, sessionId || undefined)
    current(sessionId); return result
  }
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('native_focus_timeout')) }, 1500) })
  const visited = new Set<string>()
  const search = async (sessionId: string, depth: number): Promise<NativeFocusedTarget | undefined> => {
    if (depth >= 8 || visited.size >= 64 || visited.has(sessionId)) throw new Error('native_focus_depth_exceeded')
    visited.add(sessionId)
    await command('Runtime.enable', {}, sessionId)
    for (const context of state.contexts.get(sessionId)?.values() ?? []) {
      if (context.auxData?.isDefault || !(context.name === 'Electron Isolated Context' || context.auxData?.type === 'isolated')) continue
      const selector = context.uniqueId ? { uniqueContextId: context.uniqueId } : { contextId: context.id }
      const identity = (await command('Runtime.evaluate', { ...selector, expression: "globalThis[Symbol.for('faro.remotePointer.identity')]", returnByValue: true, silent: true, timeout: 500 }, sessionId)).result?.value
      if (identity?.frameToken !== expectedFrame.frameToken || typeof identity.documentId !== 'string' || !identity.documentId || identity.documentId.length > 80) continue
      const active = await command('Runtime.evaluate', { ...selector, expression: '(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return e })()', silent: true, timeout: 500 }, sessionId)
      const objectId = active.result?.objectId
      if (typeof objectId !== 'string') throw new Error('native_focus_unavailable')
      const target = { frame: expectedFrame, documentId: identity.documentId, contextId: context.id, objectId, ...(sessionId ? { sessionId } : {}) }
      focusStamps.set(target, { wc, generation, context, target: { ...target } })
      if (!isNativeFocusedTargetCurrent(wc, target)) { releaseNativeFocusedTarget(wc, target); throw new Error('native_focus_changed') }
      return target
    }
    let enabled = state.autoAttach.get(sessionId)
    if (!enabled) {
      if (!leases.get(wc)?.owned) throw new Error('native_focus_debugger_owned_elsewhere')
      enabled = command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, sessionId).then(() => undefined)
      state.autoAttach.set(sessionId, enabled)
      void enabled.catch(() => { if (state.autoAttach.get(sessionId) === enabled) state.autoAttach.delete(sessionId) })
    }
    await enabled; current(sessionId)
    for (const child of [...state.targets.values()].filter(target => target.parentSession === sessionId)) {
      const found = await search(child.sessionId, depth + 1)
      current(sessionId)
      if (found) return found
    }
    return undefined
  }
  try {
    const target = await Promise.race([deadline, search('', 0)])
    if (!target) throw new Error('native_focus_unavailable')
    return target
  } finally { clearTimeout(timer!); release() }
}

/** Liveness only: never reattach, re-find, or query a replacement frame while dispatching/cancelling. */
export function isNativePointerTargetCurrent(wc: WebContents, target: NativePointerTarget): boolean {
  const stamp = targetStamps.get(target), state = states.get(wc)
  if (!stamp || stamp.wc !== wc || !state || stamp.generation !== state.generation || wc.isDestroyed() || !wc.debugger.isAttached()) return false
  const original = stamp.target, sessionId = original.sessionId || '', context = state.contexts.get(sessionId)?.get(original.contextId)
  if (target.frame !== original.frame || target.sessionId !== original.sessionId || target.contextId !== original.contextId || target.documentId !== original.documentId || target.backendNodeId !== original.backendNodeId || target.framePoint.x !== original.framePoint.x || target.framePoint.y !== original.framePoint.y || target.sessionPoint.x !== original.sessionPoint.x || target.sessionPoint.y !== original.sessionPoint.y) return false
  if (!context || (stamp.context.uniqueId ? context.uniqueId !== stamp.context.uniqueId : context !== stamp.context) || (sessionId && !state.targets.has(sessionId))) return false
  try { return !original.frame.detached && wc.mainFrame.framesInSubtree.includes(original.frame) }
  catch { return false }
}

/** Strict variant: no main-frame shortcut, guessed frame, or missing node/document identity. */
export async function pointerTarget(wc: WebContents, point: { x: number; y: number }): Promise<NativePointerTarget> {
  const hit = await hitFrame(wc, point, true)
  if (!hit.documentId || !hit.backendNodeId || !hit.contextId || !hit.framePoint || !hit.sessionPoint) throw new Error('verification_target_unavailable')
  return hit as NativePointerTarget
}

/** Reject rotated/scaled/perspective frames rather than infer a different target from page script geometry. */
function childPoint(point: { x: number; y: number }, content: unknown, width: unknown, height: unknown) {
  if (!Array.isArray(content) || content.length !== 8 || !content.every(Number.isFinite) || typeof width !== 'number' || typeof height !== 'number' || !(width > 0 && height > 0)) throw new Error('verification_frame_geometry')
  const q = content as number[], epsilon = 0.51
  if (Math.abs(q[1]! - q[3]!) > 0.01 || Math.abs(q[0]! - q[6]!) > 0.01 || Math.abs(q[2]! - q[4]!) > 0.01 || Math.abs(q[5]! - q[7]!) > 0.01 || Math.abs(q[2]! - q[0]! - width) > epsilon || Math.abs(q[5]! - q[1]! - height) > epsilon) throw new Error('verification_frame_transform_unsupported')
  const x = point.x - q[0]!, y = point.y - q[1]!
  if (!(x >= 0 && y >= 0 && x < width && y < height)) throw new Error('verification_frame_point_outside')
  return { x, y }
}

type HitResult = { frame: WebFrameMain; documentId?: string; backendNodeId?: number; contextId?: number; sessionId?: string; framePoint?: { x: number; y: number }; sessionPoint?: { x: number; y: number } }
async function hitFrame(wc: WebContents, point: { x: number; y: number }, strict: boolean): Promise<HitResult> {
  const state = stateFor(wc), release = acquireBrowserDebugger(wc), generation = state.generation
  let expired = false
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('remote_pointer_hit_timeout')) }, 1500) })
  const current = (sessionId = '') => { if (expired || wc.isDestroyed() || state.generation !== generation || (sessionId && !state.targets.has(sessionId))) throw new Error('remote_pointer_hit_expired') }
  const command = async (method: string, params: Record<string, unknown>, sessionId = '') => {
    current(sessionId)
    const result = await wc.debugger.sendCommand(method, params, sessionId || undefined)
    current(sessionId)
    return result
  }
  const autoAttach = async (sessionId: string) => {
    let enabled = state.autoAttach.get(sessionId)
    if (!enabled) {
      // Do not overwrite an unrelated developer's auto-attachment settings.
      if (!leases.get(wc)?.owned) throw new Error('verification_frame_debugger_owned_elsewhere')
      enabled = command('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, sessionId).then(() => undefined)
      state.autoAttach.set(sessionId, enabled)
      void enabled.catch(() => { if (state.autoAttach.get(sessionId) === enabled) state.autoAttach.delete(sessionId) })
    }
    await enabled; current(sessionId)
  }
  const nativeHit = async (p: { x: number; y: number }, sessionId: string) => {
    // CDP hit-test takes integers. A fractional iframe translation must select the same Node at every enclosing pixel.
    const xs = [...new Set([Math.floor(p.x), Math.ceil(p.x)])], ys = [...new Set([Math.floor(p.y), Math.ceil(p.y)])]
    let selected: { backendNodeId: number; frameId: string } | undefined
    for (const x of xs) for (const y of ys) {
      const hit = await command('DOM.getNodeForLocation', { x, y, includeUserAgentShadowDOM: false, ...(strict ? { ignorePointerEventsNone: true } : {}) }, sessionId)
      if (selected && (selected.backendNodeId !== hit.backendNodeId || selected.frameId !== hit.frameId)) throw new Error('verification_frame_point_ambiguous')
      selected = hit
    }
    return selected!
  }
  try {
    return await Promise.race([deadline, (async () => {
      let sessionId = '', targetFrameId: string | undefined, selectedPoint = { x: point.x, y: point.y }
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('verification_frame_point_invalid')
      for (let depth = 0; depth < 8; depth++) {
        await command('Runtime.enable', {}, sessionId)
        const hit = await nativeHit(selectedPoint, sessionId)
        if (strict) {
          if (!Number.isSafeInteger(hit.backendNodeId) || hit.backendNodeId <= 0 || typeof hit.frameId !== 'string') throw new Error('verification_target_unavailable')
          const described = await command('DOM.describeNode', { backendNodeId: hit.backendNodeId, depth: 0 }, sessionId)
          const node = described.node
          if (!node || typeof node.nodeName !== 'string') throw new Error('verification_target_unavailable')
          if (['IFRAME', 'FRAME'].includes(node.nodeName) && typeof node.frameId === 'string' && node.frameId !== hit.frameId) {
            await autoAttach(sessionId)
            const children = [...state.targets.values()].filter(target => target.parentSession === sessionId && target.frameId === node.frameId)
            if (children.length !== 1) throw new Error('verification_frame_session_unavailable')
            const child = children[0]!, box = await command('DOM.getBoxModel', { backendNodeId: hit.backendNodeId }, sessionId)
            const metrics = await command('Page.getLayoutMetrics', {}, child.sessionId)
            if (!metrics.cssLayoutViewport || (metrics.cssVisualViewport?.scale !== undefined && metrics.cssVisualViewport.scale !== 1)) throw new Error('verification_frame_viewport_unavailable')
            // LayoutViewport.clientWidth excludes scrollbars; iframe content geometry and native innerWidth do not.
            // Read dimensions only from our isolated preload world, never from a page-world substitute.
            await command('Runtime.enable', {}, child.sessionId)
            let viewport: { width: number; height: number } | undefined
            for (const context of state.contexts.get(child.sessionId)?.values() ?? []) {
              if (context.auxData?.frameId !== child.frameId || context.auxData.isDefault || !(context.name === 'Electron Isolated Context' || context.auxData.type === 'isolated')) continue
              const result = await command('Runtime.evaluate', { ...(context.uniqueId ? { uniqueContextId: context.uniqueId } : { contextId: context.id }), expression: "(() => { const i = globalThis[Symbol.for('faro.remotePointer.identity')]; return i && { ...i, width: innerWidth, height: innerHeight } })()", returnByValue: true, silent: true, timeout: 500 }, child.sessionId)
              const value = result.result?.value
              if (typeof value?.documentId === 'string' && wc.mainFrame.framesInSubtree.some(frame => frame.frameToken === value.frameToken && !frame.detached)) { viewport = value; break }
            }
            if (!viewport) throw new Error('verification_frame_viewport_unavailable')
            selectedPoint = childPoint(selectedPoint, box.model?.content, viewport.width, viewport.height)
            sessionId = child.sessionId; targetFrameId = child.frameId
            continue
          }
        }
        for (const context of state.contexts.get(sessionId)?.values() ?? []) {
          // OOPIF Electron preloads are unnamed; the isolated context and opaque native frame identity are mandatory.
          const isolated = context.name === 'Electron Isolated Context' || (strict && context.auxData?.type === 'isolated')
          if (!isolated || context.auxData?.frameId !== hit.frameId || context.auxData?.isDefault) continue
          const result = await command('Runtime.evaluate', {
            ...(context.uniqueId ? { uniqueContextId: context.uniqueId } : { contextId: context.id }),
            expression: strict ? "(() => { const i = globalThis[Symbol.for('faro.remotePointer.identity')]; return i && { ...i, width: innerWidth, height: innerHeight } })()" : "globalThis[Symbol.for('faro.remotePointer.identity')]",
            returnByValue: true, silent: true, timeout: 500,
          }, sessionId)
          const identity = result.result?.value
          if (typeof identity?.frameToken !== 'string' || typeof identity?.documentId !== 'string' || !identity.documentId || identity.documentId.length > 80) continue
          const frame = wc.mainFrame.framesInSubtree.find(f => f.frameToken === identity.frameToken && !f.detached)
          if (!frame) continue
          let framePoint = selectedPoint
          if (strict && frame !== wc.mainFrame && hit.frameId !== targetFrameId) {
            const owner = await command('DOM.getFrameOwner', { frameId: hit.frameId }, sessionId)
            const box = await command('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, sessionId)
            framePoint = childPoint(selectedPoint, box.model?.content, identity.width, identity.height)
          }
          const target = { frame, documentId: identity.documentId, backendNodeId: hit.backendNodeId, contextId: context.id, ...(sessionId ? { sessionId } : {}), ...(strict ? { framePoint, sessionPoint: selectedPoint } : {}) }
          if (strict) targetStamps.set(target, { wc, generation, context, target: { ...target, framePoint: { ...framePoint }, sessionPoint: { ...selectedPoint } } as NativePointerTarget })
          return target
        }
        throw new Error('remote_pointer_frame_unguarded')
      }
      throw new Error('verification_frame_depth_exceeded')
    })()])
  } finally { clearTimeout(timer!); release() }
}
