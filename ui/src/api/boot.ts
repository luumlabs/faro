import { useEffect, useRef, useState } from 'react'
import { FaroClient, type Refusal } from './client.ts'
import { FaroTailscale, forgetRefusedPairing, keychainClosed, platform, resetTailnetPort, resolveConnection, savedPairing } from './platform.ts'
import { api, attachClient, detachClient, hasClient } from './store.ts'

/*
 * Getting to the server, whatever Faro runs in:
 *   the Mac app  — the address and token come from the app itself;
 *   the iPhone   — from its pairing with the Mac, through the private network;
 *   a browser tab while developing — typed once (or in the address) and kept.
 *
 * `phase` is all a screen needs to know: still getting there, there, or what is missing.
 */
export type Phase = 'boot' | 'ready' | 'dev' | 'unpaired' | 'tailnet' | 'failed'

export function useBoot() {
  const [phase, setPhase] = useState<Phase>('boot')
  const [failure, setFailure] = useState('')
  const [tailnet, setTailnet] = useState<{ state?: string; authURL?: string; message?: string } | null>(null)
  const statusSub = useRef<{ remove: () => unknown } | null>(null)
  /** She chose to pair with another Mac: nothing boots the saved pairing behind her back until she pairs or retries. */
  const left = useRef(false)
  /**
   * Which boot is the current one. A later boot, her leaving for another Mac or the screen going away makes an older
   * one stale: its private network can take a minute to answer, and by then nothing it found is what she is looking at.
   */
  const attempt = useRef(0)

  /**
   * Where a window with no usable connection goes. The iPhone pairs. The Mac app never asks for a server or a token
   * (its main process hands them over): it says it could not connect and offers to try again. Only a browser tab
   * while developing gets the form that asks for them.
   */
  const elsewhere = (): Phase => (platform === 'mobile' ? 'unpaired' : platform === 'web' ? 'dev' : 'failed')

  const boot = async () => {
    const mine = ++attempt.current
    const stale = () => mine !== attempt.current
    await Promise.resolve(statusSub.current?.remove()).catch(() => undefined)
    if (stale()) return
    statusSub.current = null
    setPhase('boot')
    try {
      const conn = await resolveConnection()
      if (stale()) return
      if (!conn) return setPhase(elsewhere())
      attachClient(new FaroClient(conn), (reason) => void refused(reason, conn.token))
      setPhase('ready')
    } catch (e: any) {
      if (stale()) return
      if (e?.tailnet) {
        setTailnet(e.tailnet)
        setPhase('tailnet')
        // Removing a listener is not instant either: one still called after she left does not boot the old pairing.
        const update = (s: { state: string; authURL?: string; message?: string }) => {
          if (stale()) return
          setTailnet(s)
          if (s.state === 'running') void boot()
        }
        let events = 0
        const sub = await FaroTailscale.addListener('status', s => { events++; update(s) }).catch(() => null)
        if (!sub) {
          if (!stale()) setPhase('failed')
          return
        }
        // Registered after she left (or a newer boot began): it would boot the old pairing once the node runs.
        if (stale()) return void Promise.resolve(sub.remove()).catch(() => undefined)
        statusSub.current = sub
        // The node may have finished joining before the listener was installed.
        const before = events
        const snapshot = await FaroTailscale.status().catch(() => null)
        if (snapshot && events === before) update(snapshot)
      } else if (platform === 'mobile' && (savedPairing() || keychainClosed(e))) {
        // Paired, but something failed on the way (the private network, the Mac asleep): keep the pairing, offer a retry.
        setFailure(e?.message || '')
        setPhase('failed')
        // Opened with no network, the private network's start gives up after a minute while the node goes on trying:
        // when it comes to run, Faro boots by itself (before, it waited for her to leave the app and come back). Only
        // a change to «running» does: a node that already ran when this boot failed is not booted again and again.
        let last = ''
        let events = 0
        const changed = (s: { state?: string }) => {
          if (stale()) return
          const was = last
          last = s.state ?? ''
          if (last === 'running' && was !== 'running') void boot()
        }
        const sub = await FaroTailscale.addListener('status', (s) => { events++; changed(s) }).catch(() => null)
        if (!sub) return
        if (stale()) return void Promise.resolve(sub.remove()).catch(() => undefined)
        statusSub.current = sub
        const snapshot = await FaroTailscale.status().catch(() => null)
        if (snapshot && !events) last = snapshot.state ?? ''
      } else setPhase(elsewhere())
    }
  }

  /**
   * The Mac refused this device's token and said why. Only «revoked» and «expired» forget the pairing; a token the
   * Mac does not know keeps what is saved, so a mix-up costs nothing.
   */
  const refused = async (reason: Refusal, token: string) => {
    detachClient()
    if (platform !== 'mobile') return setPhase(elsewhere())
    if (reason !== 'unknown' && !(await forgetRefusedPairing(token, reason).catch(() => false))) return void boot()
    setPhase('unpaired')
  }

  const retryOnReturn = useRef(false)
  retryOnReturn.current = phase === 'failed' || phase === 'tailnet'

  // A live phone can lose its private-network sign-in without closing its loopback forwarder. Recover through
  // the existing boot/tailnet screen, after a short transient has had time to settle.
  useEffect(() => {
    if (platform !== 'mobile' || phase !== 'ready') return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const sub = FaroTailscale.addListener('status', (s) => {
      if (/^(needslogin|needsmachineauth|error)$/i.test(s.state ?? '')) {
        if (timer === undefined) timer = setTimeout(() => { if (active && !left.current) void boot() }, 2000)
        return
      }
      clearTimeout(timer)
      timer = undefined
    })
    return () => {
      active = false
      clearTimeout(timer)
      void sub.then((s) => s.remove()).catch(() => undefined)
    }
  }, [phase])

  useEffect(() => {
    void boot()
    if (platform !== 'mobile') return
    // Keychain access and network authorization may recover while JavaScript is suspended.
    const back = () => {
      if (!retryOnReturn.current || left.current) return
      retryOnReturn.current = false
      void boot()
    }
    const visible = () => { if (document.visibilityState === 'visible') back() }
    document.addEventListener('visibilitychange', visible)
    const resumed = import('@capacitor/app').then(({ App }) => App.addListener('appStateChange', ({ isActive }) => isActive && back())).catch(() => undefined)
    // The loopback forwarder can close (network change, app suspended): reconnect through a fresh one.
    const sub = FaroTailscale.addListener('forwarderClosed', () => {
      if (left.current) return
      resetTailnetPort()
      if (hasClient()) api().noteNetworkChanged(true)
      else void boot()
    })
    return () => {
      attempt.current++
      document.removeEventListener('visibilitychange', visible)
      void resumed.then((h) => h?.remove())
      void sub.then((s) => s.remove())
      void Promise.resolve(statusSub.current?.remove()).catch(() => undefined)
    }
  }, [])

  /**
   * To the pairing screen (or the development form), keeping what is saved until a new pairing replaces it. The
   * private network's listener goes too: the node coming back later would boot the old pairing over that screen; and
   * so does a boot still on its way (stale).
   */
  const leave = () => {
    left.current = true
    attempt.current++
    void Promise.resolve(statusSub.current?.remove()).catch(() => undefined)
    statusSub.current = null
    detachClient()
    setPhase(platform === 'mobile' ? 'unpaired' : 'dev')
  }

  const retry = () => {
    left.current = false
    void boot()
  }

  return { phase, failure, tailnet, retry, leave }
}
