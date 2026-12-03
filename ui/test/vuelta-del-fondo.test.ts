import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/*
 * Reported: on the iPhone, leaving Faro in the background and coming back, it seemed stuck and did not catch up
 * with what was going on until the app was closed completely and opened again.
 *
 * Two waits were behind it:
 *   - the socket to the Mac looked open after a suspension, so it was asked (a ping) and given four seconds to
 *     answer before being replaced; the tunnel had moved to a fresh port meanwhile, so it never could;
 *   - the private network's node inside the app had lost its sockets and only found out when it next looked at the
 *     clock (every 15 s, and only after a long sleep): until then every request through it hung.
 * Now the app replaces its socket at once when it was away long enough to have been suspended, and the node is told
 * to bind its sockets again and look for its paths anew as soon as the app comes back.
 *
 * Reported again the day after, on iOS and iPadOS: after a long while away it still sat there:
 *   - on iOS the node never notices a sleep by itself (netmon's look at the clock is off on mobile), and the rebind
 *     it was told to do left its relay connection alone: the first packets went into a dead one, and WireGuard waits
 *     five seconds to try its handshake again. After a long sleep the relay is dialed again first, and the node looks
 *     at the network anew; a sleep is seen by the node's own beat too, so the notices' background refresh gets it;
 *   - a socket that neither opened nor failed had no limit: it is given up after seven seconds for a fresh one;
 *   - nothing is sent down the old socket on the way back (it would only wake the tunnel on a path not mended yet);
 *   - how long coming back took is told to the Mac, whose log is the only place to see it afterwards.
 *
 * What an independent review of that added (the same day), from reading wireguard-go: Go's clock stops while the
 * iPhone sleeps, so after twenty minutes locked the node still takes its session keys for fresh when the Mac threw
 * them away long ago. The first packets go out under a dead key and a new handshake only comes fifteen seconds
 * later. After a long sleep every peer it had a session with is marked to handshake again, and pinged so that it
 * happens before the app dials. And: the node looks at its interfaces on every beat (one that saw them down would
 * stay paused), nothing is dialed while it is being told, a socket given up for slow that makes it is kept, the
 * reloads on «ready» are tried again, and a read has a limit.
 */

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('back from a suspension the socket is replaced at once; otherwise it is confirmed quickly on resume or within two seconds on keep-alive', () => {
  const client = read('src/api/client.ts')
  // …whatever it has: a socket that says it is open, or an attempt begun before it slept; coalescing parallel wake hooks.
  const wake = client.slice(client.indexOf('  wake(suspended = false'), client.indexOf('    const ws = this.ws', client.indexOf('  wake(suspended = false')))
  assert.match(wake, /if \(this\.closed\) return/)
  assert.match(wake, /if \(this\.offlinePath\(\)\) \{[\s\S]*?return this\.connect\(true\)/)
  assert.match(wake, /if \(this\.consumeFreeze\(\) \|\| suspended\) \{\s+if \(fromBackground && justConnecting\) return[\s\S]*?this\.retry = 0\s+this\.resume = \{ at: Date\.now\(\), away, tries: 0, suspended: true \}\s+return this\.connect\(\)/)
  // Offline by the path's word, nothing is tried; only a native «offline» gone stale gets its one try (enlace-congestionado.test.ts).
  assert.match(client, /if \(this\.offlinePath\(\)\) \{\n      if \(this\.probing\(\)\) return\n      if \(!this\.staleNativeOffline\(\)\) return this\.noteOffline\(\)/)
  assert.match(client, /this\.received !== received\) return\n      this\.retry = 0\n      this\.connect\(\)\n    \}, 2000\)/)
  assert.doesNotMatch(client, /\}, 4000\)/)
})

test('a connection that neither opens nor fails is given up quickly on the first try and timed for the log', () => {
  const client = read('src/api/client.ts')
  assert.match(client, /export const CONNECT_MS = 7000/)
  assert.match(client, /export const FIRST_CONNECT_MS = 1500/)
  // A first handshake that stalls after a suspension asks for a fresh forwarder; on a link that is only slow it does not
  // (a reset cuts what moves through it: enlace-congestionado.test.ts).
  assert.match(client, /const connectLimit = this\.retry === 0 \? FIRST_CONNECT_MS : secondWakeDial \? 2500 : CONNECT_MS\n    this\.watchdog = setTimeout\(\(\) => \{\n      if \(attempt !== this\.attempt \|\| this\.closed \|\| this\.status !== 'connecting'\) return\n(?:      \/\/[^\n]*\n)*      if \(platform === 'mobile' && this\.resume\?\.suspended\) this\.resetForwarderNext = true\n      this\.setStatus\('offline'\)\n      this\.scheduleReconnect\(true\)\n    \}, connectLimit\)/)
  // A socket given up for slow that made it after all is kept: the attempt waiting to replace it is called off.
  assert.match(client, /clearTimeout\(this\.watchdog\)\n[^\n]*\n        clearTimeout\(this\.reconnectTimer\)\n        this\.setStatus\('online'\)/)
  // A read has a limit; what is sent may take its time.
  assert.match(read('src/api/read-limit.ts'), /export const GET_MS = 20_000/)
  assert.match(client, /const limit = method === 'GET' \? new AbortController\(\) : undefined\n    const ms = readLimit\(path\)\n    const timer = limit && setTimeout\(\(\) => limit\.abort\(\), ms\)/)
  assert.match(client, /if \(this\.resume\) this\.send\(\{ type: 'resumed', away: this\.resume\.away, ms: Date\.now\(\) - this\.resume\.at, tries: this\.resume\.tries \}\)\n        this\.resume = undefined/)
  assert.match(read('../server/src/api/ws.ts'), /else if \(m\?\.type === 'resumed' && !client\.resumed\) \{\n              client\.resumed = true\n              log\.info\(resumedLine\(client\.who, m\)\)/)
})

test('the private network inside the app tracks real suspension and network changes, probes Disco before breaking DERP, warms WireGuard inline, and bounds dials', () => {
  const controller = read('../mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin/TailnetController.swift')
  assert.match(controller, /func finishWillEnterForeground\(suspended: Bool, online: Bool, cycle: UInt64\) async \{[\s\S]{0,850}for f in forwarders\.values \{ f\.resetConnections\(\) \}[\s\S]{0,160}await woke\(front: true, forceReset: true\)/)
  // Always when suspended or after a path change; wherever it wakes after a long sleep; once…
  assert.match(
    controller,
    /func woke\(front: Bool, forceReset: Bool = false\) async \{\n        let now = ContinuousClock\.now\n        let slept = forceReset \|\| consumeSuspension\(\) \|\| now - lastAlive >= Self\.longSleep\n        lastAlive = now\n        let justTold = lastRebind\.map \{ now - \$0 < \.seconds\(2\) \} \?\? false\n        if node != nil, let handle, front \|\| slept, slept \|\| !justTold \{\n            lastRebind = now\n            let before = waking\n            waking = Task \{\n                await before\?\.value\n                await Self\.bounded\(seconds: 2\) \{\n                    let rc = FaroTsnetWoke\(handle, slept \? 1 : 0\)/,
  )
  // …and whoever comes while it is being told waits for both the 0 ms ForegroundGate barrier and waking: nothing is dialed through a node that has not heard.
  assert.match(controller, /                \}\n            \}\n        \}\n        await waking\?\.value\n    \}/)
  const connect = controller.slice(controller.indexOf('    func connect(host:'), controller.indexOf('    private func recoverSilentPath'))
  assert.match(connect, /let identity = identityRevision\s+let gen = generation\s+guard loggingOut == nil[\s\S]*?await foregroundGate\.waitIfWakePending\(\)\s+await waking\?\.value\s+guard loggingOut == nil, identity == identityRevision, gen == generation \|\| wakeRecovery\?\.key\.identity == identity else \{ throw FaroTailscaleError\.stopped \}/)
  assert.match(connect, /if let active = wakeRecovery, active\.key\.identity == identity \{\s+try await active\.task\.value/)
  assert.match(controller, /static let longSleep: Duration = \.seconds\(30\)/)
  assert.match(controller, /let monitor = NWPathMonitor\(\)/)
  // The beat that sees a sleep; on every beat the node looks at its interfaces; a node that starts now has not slept.
  assert.match(controller, /guard gen == generation, node != nil else \{ return nil \}\n[^\n]*\n        await woke\(front: false\)\n        await refresh\(\)\n        guard gen == generation else \{ return nil \}/)
  assert.match(controller, /if snapshot\.state == \.running, let handle \{\n            Task\.detached \{ _ = FaroTsnetPoll\(handle\) \}\n        \}/)
  assert.match(controller, /let newHandle = await newNode\.tailscale\n        guard gen == generation, node === newNode else \{ throw FaroTailscaleError\.stopped \}\n        handle = newHandle\n[^\n]*\n        lastAlive = ContinuousClock\.now/)
  // The entries have names of their own: a framework that was not rebuilt does not link, instead of running the old one.
  assert.match(controller, /@_silgen_name\("FaroTsnetWoke"\)\nprivate func FaroTsnetWoke\(_ handle: TailscaleHandle, _ slept: Int32\) -> Int32\n@_silgen_name\("FaroTsnetPoll"\)\nprivate func FaroTsnetPoll\(_ handle: TailscaleHandle\) -> Int32\n@_silgen_name\("FaroTsnetDialTimeout"\)/)
  assert.doesNotMatch(controller, /FaroTsnetRebind/)
  // Asked through the framework itself: the node's loopback LocalAPI is one of the sockets a suspension can take
  // (and its credential would go to whoever listens on that port now).
  assert.doesNotMatch(controller, /localapi\/v0\/debug/)
  // The notices' background refresh wakes with no web view: the node hears of the sleep before it is dialed through.
  assert.match(read('../mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin/TailnetBackground.swift'), /await controller\.woke\(front: false\)\n        return try await controller\.connect\(host: host, port: port\)/)
  const added = read('../native/ios/tailscalekit/faro_rebind.go')
  assert.match(added, /\/\/export FaroTsnetWoke\nfunc FaroTsnetWoke\(sd C\.int, slept C\.int\) C\.int \{/)
  assert.match(added, /\/\/export FaroTsnetDialTimeout\nfunc FaroTsnetDialTimeout\(sd C\.int, network, addr \*C\.char, timeoutMs C\.int, connOut \*C\.int\) C\.int \{/)
  assert.match(added, /s\.s\.LocalClient\(\)/)
  // Rebind + restun run first keeping DERP alive; DERP is broken only if Disco fails to answer within 240 ms.
  assert.match(added, /for _, action := range \[\]string\{"rebind", "restun"\} \{/)
  assert.match(added, /_ = lc\.DebugAction\(bctx, "break-derp-conns"\)/)
  // …and the sessions it had are probed via Disco first and warmed inline via warmPeerTSMP so WireGuard's 5 s RekeyTimeout and gvisor SYN RTO are never hit.
  assert.match(added, /if p\.LastHandshake\.IsZero\(\) \{\n\t\t\tcontinue\n\t\t\}/)
  assert.match(added, /lc\.Ping\(dctx, t\.ip, tailcfg\.PingDisco\)/)
  assert.match(added, /eng\.MarkDevicePeerForHandshake\(t\.nodeKey\)/)
  assert.match(added, /warmPeerTSMP\(ctx, lc, t\.ip\)/)
  assert.match(added, /lc\.Ping\(pctx, ip, tailcfg\.PingTSMP\)/)
  // Never the action that closes every TCP connection of the process (the forwarders and the database with them).
  assert.doesNotMatch(added, /break-tcp-conns/)
  assert.match(added, /\/\/export FaroTsnetPoll\nfunc FaroTsnetPoll\(sd C\.int\) C\.int \{/)
  assert.match(added, /sys := s\.s\.Sys\(\)\n\tif sys == nil \{\n\t\treturn 0\n\t\}/)
  assert.match(read('../native/ios/build-tailscalekit.sh'), /cp "\$HERE\/tailscalekit\/faro_rebind\.go" "\$SRC\/faro_rebind\.go"/)
})

test('woken in the background, the wait for the private network keeps its limit, and the time iOS gives is never overrun', () => {
  // A task group waits for every child: with a cold node and no network, start() (which ignores cancellation) held
  // the «19 s» wait for up to 60 s. Now the first of the node and the limit settles it (as TailnetController.bounded).
  const background = read('../mobile/plugins/faro-tailscale/ios/Sources/FaroTailscalePlugin/TailnetBackground.swift')
  assert.doesNotMatch(background, /withThrowingTaskGroup/)
  assert.match(background, /let snap = try await firstOf\(seconds: timeout\) \{\n\s+try await controller\.start\(options\)\n\s+\} late: \{\n\s+FaroTailscaleError\.timeout\(await controller\.current\.state\)\n\s+\}/)
  assert.match(background, /let once = OSAllocatedUnfairLock\(initialState: false\)[\s\S]*Task\.detached \{\n\s+do \{\n\s+let value = try await work\(\)\n\s+if first\(\) \{ cont\.resume\(returning: value\) \}[\s\S]*Task\.detached \{\n\s+try\? await Task\.sleep\(for: \.seconds\(seconds\)\)\n\s+let error = await late\(\)\n\s+if first\(\) \{ cont\.resume\(throwing: error\) \}/)
  const notices = read('../mobile/ios/App/App/FaroNotices.swift')
  // The background refresh is completed when iOS takes its time back, once.
  assert.match(notices, /task\.expirationHandler = \{\n\s+work\.cancel\(\)\n\s+complete\(false\)\n\s+\}/)
  // A lock-screen answer still on its way when the time runs out: she is told now, the tap is completed, the send
  // is cancelled; whichever ends first settles it.
  assert.match(notices, /bg = app\.beginBackgroundTask\(withName: "faro\.answer"\) \{\n\s+work\?\.cancel\(\)\n\s+if first\(\) \{\n\s+UNUserNotificationCenter\.current\(\)\.add\(notSent\(c\.askId, request\)\) \{ _ in \}\n\s+done\(\)\n\s+\}/)
  assert.match(notices, /guard first\(\) else \{ return \}/)
})

test('the native schedule rings at an instant, not at a wall-clock time that moves with the time zone (A193)', () => {
  const notices = read('../mobile/ios/App/App/FaroNotices.swift')
  assert.match(notices, /UNTimeIntervalNotificationTrigger\(timeInterval: max\(1, at\.timeIntervalSinceNow\), repeats: false\)/)
  assert.doesNotMatch(notices, /UNCalendarNotificationTrigger/)
})

test('a private question answered from the notification asks for the phone to be unlocked, natively as in the web view (A081)', () => {
  const shared = read('../mobile/ios/App/Shared/FaroNoticeShared.swift')
  assert.match(shared, /let privateAsk = ask\.replyPolicy == "choice_only"/)
  assert.match(shared, /prefix\(privateAsk \? 4 : 3\)/)
  assert.match(shared, /if privateAsk \{ options\.formUnion\(\[\.authenticationRequired, \.foreground\]\) \}/)
  // The web view's side of the same rule: each option of a private question requires authentication and opens the app.
  assert.match(read('src/api/notices/rules.ts'), /only \? \{ requiresAuthentication: true, foreground: true \} : \{\}/)
})
