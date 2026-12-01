# FaroTailscale (Capacitor plugin, iOS)

> **Note.** This folder is the reference copy of the plugin's Swift sources. The Faro app does not need the manual
> wiring described below: it builds the plugin from `mobile/plugins/faro-tailscale`, a Swift package that
> Capacitor adds by itself on `npx cap sync ios`, with `TailscaleKit.xcframework` built by
> `native/ios/build-tailscalekit.sh`. The steps below are for a Capacitor project that does not use that package.

Embeds a Tailscale node in the Faro iPhone app with **TailscaleKit** (Tailscale's
official `libtailscale` Swift wrapper). The Tailscale VPN app is **not** needed.
The plugin then exposes **loopback forwarders**: the WebView talks plain
HTTP/WebSocket to `http://127.0.0.1:<localPort>`, and each TCP connection is
piped through the tailnet to the Faro Mac (the `faro-tsnet` sidecar, port 80).

```
WKWebView ──http/ws──▶ 127.0.0.1:<localPort> (NWListener)
                         │  one TCP conn ⇄ one tailnet conn (tailscale_dial)
                         ▼
                 tailnet (WireGuard, userspace) ──▶ faro-mac:80 (faro-tsnet) ──▶ Faro server
```

| File | Purpose |
|---|---|
| `FaroTailscalePlugin.swift` | Capacitor glue (`CAPPlugin` + `CAPBridgedPlugin`, jsName `FaroTailscale`) |
| `TailnetController.swift` | Owns the `TailscaleNode`, state tracking, dialing |
| `LoopbackForwarder.swift` | `NWListener` on 127.0.0.1 + bidirectional piping (Foundation/Network only) |
| `definitions.ts` | TypeScript interface + `registerPlugin<FaroTailscalePlugin>('FaroTailscale')` |
| `../Frameworks/TailscaleKit.xcframework` | iOS device arm64 + iOS Simulator arm64, built by `../build-tailscalekit.sh` |

## Requirements

* **iOS deployment target ≥ 18.1** — that is TailscaleKit's minimum (set by the
  official Xcode project). With a lower target, `import TailscaleKit` fails to compile.
* **Simulator: arm64 only** (Apple Silicon Macs). The xcframework has no x86_64
  simulator slice. Normal Run builds only the active arch, which is fine; for
  generic/CI simulator builds add `EXCLUDED_ARCHS[sdk=iphonesimulator*] = x86_64`
  to the App target.
* Capacitor 7 or 8 with Swift Package Manager (verified against
  capacitor-swift-pm 7.6.10 and 8.6.0, in both Swift 5 and Swift 6 language modes).

## Wiring it into the Capacitor iOS app (`mobile/ios/App`)

### 1. Add TailscaleKit.xcframework — Embed & Sign

1. Open `App.xcworkspace` (or `App.xcodeproj`) in Xcode and select the **App** target.
2. General → **Frameworks, Libraries, and Embedded Content** → `+` → *Add Other…* →
   *Add Files…* → choose `native/ios/Frameworks/TailscaleKit.xcframework`
   (leave "Copy items if needed" **off** to keep referencing the repo copy).
3. Set its Embed column to **Embed & Sign**. (The framework is unsigned; Xcode
   signs it with your team when embedding. It is a dynamic framework, so it must be embedded.)

Xcode adds it to *Link Binary With Libraries* and *Embed Frameworks*
(Code Sign On Copy) and sets the framework search path automatically.

### 2. Add the plugin sources to the App target

Drag `FaroTailscalePlugin.swift`, `TailnetController.swift` and
`LoopbackForwarder.swift` into the App group (target membership: **App**).
Do not add `README.md` / `definitions.ts` to the target. The App target
already depends on Capacitor through SPM (`CapApp-SPM`), so `import Capacitor`
resolves; `import TailscaleKit` resolves via step 1.

### 3. Register the plugin instance

Local (non-npm) plugins must be registered by hand. Create
`App/MainViewController.swift`:

```swift
import UIKit
import Capacitor

class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(FaroTailscalePlugin())
    }
}
```

Then in `Main.storyboard` select the *Bridge View Controller* scene and set
Identity inspector → **Custom Class** to `MainViewController` (Module: `App`,
"Inherit Module From Target" checked).

### 4. Info.plist

```xml
<!-- Lets the WebView/URLSession load http://127.0.0.1:<port> (no TLS on loopback). -->
<key>NSAppTransportSecurity</key>
<dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
</dict>

<!-- Recommended: lets Tailscale talk peer-to-peer to the Mac on the same Wi-Fi
     (direct LAN UDP triggers iOS's Local Network prompt). If denied, traffic
     still works via NAT traversal/DERP relays, just slower. -->
<key>NSLocalNetworkUsageDescription</key>
<string>Faro connects directly to your Mac on this network for faster, private access.</string>
```

No entitlements or Network Extension are needed (TailscaleKit runs entirely in
userspace inside the app process). TailscaleKit uses WireGuard encryption, so
answer App Store export-compliance questions accordingly.

## Using it from the web side

Copy `definitions.ts` into the UI (or import it from here), then:

```ts
import { FaroTailscale } from './definitions';
import { Browser } from '@capacitor/browser'; // or window.open

await FaroTailscale.addListener('status', async (s) => {
  if (s.state === 'needsLogin' && s.authURL) await Browser.open({ url: s.authURL });
  if (s.state === 'running') console.log('on tailnet as', s.dnsName, s.ips);
});

const st = await FaroTailscale.start({ hostname: 'faro-iphone' }); // resolves on running / needsLogin
// …wait for a 'status' event with state === 'running' (or st.state === 'running'), then:

const { url } = await FaroTailscale.connect({ host: 'faro-mac.tail1234.ts.net', port: 80 });
await fetch(`${url}/api/health`);
const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws`);
```

* `host` is the Mac's MagicDNS name or tailnet IP — the `faro-tsnet` sidecar
  reports both in its `running` event (`dnsName`, `ips`). Prefer the full
  MagicDNS name or the 100.x address.
* `connect()` returns `{localPort, url, secret}`. Every connection must send
  `secret` as the `_ft` query parameter of its **first request line**
  (`GET /api/state?_ft=<secret> HTTP/1.1`; the UI adds it to every URL, so CORS
  preflights and WebSocket upgrades carry it too). Anything else is closed
  without dialing: other apps on the phone can reach 127.0.0.1 but cannot use
  the tunnel. Call `connect()` before **every** request and never cache the
  port (see below). Connections opened while the node is not `running` are
  closed immediately (the dial is never left blocking while waiting for login).
* Caps: 16 connections may wait for their first request line (the oldest is
  dropped first), 80 in all; 10 s to identify, 5 min idle.
* Every request reaching the Faro server carries `X-Faro-Tailnet-User`,
  `X-Faro-Tailnet-Node`, `X-Faro-Tailnet-Addr` and `X-Faro-Via: tailscale`
  (set by the Mac sidecar). The WebView's origin is `capacitor://localhost`,
  so the Faro server must allow that origin for CORS (REST) and accept it as
  the `Origin` of WebSocket upgrades.
* `stop()` closes all forwarders and the node. The node identity persists in
  `Application Support/FaroTailscale` (excluded from iCloud/iTunes backup so the
  node key is never cloned to another device). `logout()` resets the node's
  auth (best effort), stops it and deletes that directory (the phone was
  removed from Faro).
* Rejections carry `code`: `NOT_STARTED`, `TIMEOUT`, `TAILSCALE_ERROR`,
  `STOPPED`, `INVALID_ARGUMENT`.

### Events

| Event | Payload |
|---|---|
| `status` | `{state:"starting"}` · `{state:"needsLogin", authURL}` · `{state:"needsMachineAuth", message}` · `{state:"running", ips, dnsName, hostname}` (re-sent when IPs change) · `{state:"error", message}` · `{state:"stopped"}` |
| `forwarderClosed` | `{host, port, localPort, message}` — no listening port could be bound after several tries; call `connect()` again later |

### Background / foreground

iOS suspends the app in the background; tailnet connections and open
WebSockets drop and Tailscale reconnects on resume. iOS can also reclaim the
loopback listening socket of a suspended app **and give the port to another
app**, so a port is never bound twice: after a possible suspension (the
app/scene `willEnterForeground` notifications, or a gap in the forwarder's
1 s heartbeat, which also catches background wake-ups) the next `connect()`
binds a fresh ephemeral port with a fresh secret. The old listener keeps
accepting for 3 s (requests already handed its port), then closes. No
`allowLocalEndpointReuse`. Reconnect WebSockets on `visibilitychange`/`resume`.

## Implementation notes (TailscaleKit API used)

* `Configuration(hostName:path:authKey:controlURL:ephemeral:)` with
  `controlURL: kDefaultControlURL`, `ephemeral: false`; `path` = Application Support/FaroTailscale.
* `TailscaleNode(config:logger:)` (starts the node), `up()` (awaited in a task;
  returns once Running, throws on backend errors such as a bad auth key),
  `statusJSON()` (polled every 1 s, 5 s once running — ipnstate.Status JSON:
  `BackendState`, `AuthURL`, `TailscaleIPs`, `Self.DNSName`), `close()`, and the
  `tailscale` handle.
* `LocalAPIClient(localNode:logger:).startLoginInteractive()` — only if the
  node sits in NeedsLogin without an auth URL for 8 s (e.g. after key expiry).
* `tailscale_dial(handle, "tcp", "host:port", &fd)` / `tailscale_errmsg` — the C
  functions exported by TailscaleKit.framework. TailscaleKit's
  `OutgoingConnection` actor only exposes `send()`, so the raw fd (an AF_UNIX
  socketpair that libtailscale pipes to the tailnet TCP connection, with
  half-close support) is used for the bidirectional pipe.
* `LogSink` implementation: Go logs are discarded unless `start({verbose:true})`.

## Verification harness

`native/ios/_verify/verify.sh` (not part of the app) runs a macOS runtime test
of `LoopbackForwarder.swift` (echo/half-close/8 MiB/100 concurrent
connections/dial failure; no dial without the secret, auth deadline, pending
cap, idle timeout, fresh port after `markStale()` and after a real
SIGSTOP/SIGCONT suspension) and compiles + links these sources against
`TailscaleKit.xcframework` and Capacitor with `xcodebuild` for the iOS
Simulator (Swift 6 and Swift 5 modes) and iOS device SDKs.
`FARO_CAPACITOR=7 ./verify.sh` checks Capacitor 7.

Rebuild the framework with `native/ios/build-tailscalekit.sh` (uses the Go
toolchain in `<root>/.toolchain`).
