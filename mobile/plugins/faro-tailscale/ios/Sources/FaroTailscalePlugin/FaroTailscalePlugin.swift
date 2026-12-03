// FaroTailscalePlugin.swift — Capacitor plugin "FaroTailscale".
//
// Embeds a Tailscale node in the iOS app (TailscaleKit / libtailscale, no
// Tailscale VPN app needed) and exposes loopback forwarders so the WebView
// can reach the Faro Mac server over the tailnet at http://127.0.0.1:<port>.
//
// JS API: see definitions.ts. Register from your CAPBridgeViewController
// subclass: bridge?.registerPluginInstance(FaroTailscalePlugin())

import Foundation
import Capacitor
import UIKit

@objc(FaroTailscalePlugin)
public class FaroTailscalePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FaroTailscalePlugin"
    public let jsName = "FaroTailscale"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "connect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "logout", returnType: CAPPluginReturnPromise),
    ]

    private let relay: EventRelay
    private let controller: TailnetController
    private var foregroundObservers: [NSObjectProtocol] = []

    public override init() {
        let relay = EventRelay()
        self.relay = relay
        // The app's one node (TailnetController.shared): a background refresh may already have started it.
        self.controller = TailnetController.shared
        TailnetEvents.shared.set { event in relay.deliver(event) }
        super.init()
        relay.plugin = self
    }

    deinit {
        for o in foregroundObservers {
            NotificationCenter.default.removeObserver(o)
        }
    }

    public override func load() {
        let controller = self.controller
        // The app (or its scene) is coming back or going away: prepare the wake barrier
        // and notify JS synchronously on the main thread at 0 ms before the actor runs.
        for name in [UIApplication.didEnterBackgroundNotification, UIScene.didEnterBackgroundNotification] {
            foregroundObservers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
                controller.noteDidEnterBackground()
                Task { await controller.applicationDidEnterBackground() }
            })
        }
        for name in [UIApplication.willEnterForegroundNotification, UIScene.willEnterForegroundNotification] {
            foregroundObservers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
                let prep = controller.prepareWillEnterForeground()
                if prep.handled {
                    Task { await controller.finishWillEnterForeground(suspended: prep.suspended, online: prep.online, cycle: prep.cycle) }
                }
            })
        }
    }

    /// start({ hostname?: string = "faro-iphone", authKey?: string, controlURL?: string, verbose?: boolean })
    @objc func start(_ call: CAPPluginCall) {
        var hostname = (call.getString("hostname") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if hostname.isEmpty { hostname = "faro-iphone" }
        let authKey = call.getString("authKey").flatMap { $0.isEmpty ? nil : $0 }
        let controlURL = call.getString("controlURL").flatMap { $0.isEmpty ? nil : $0 }
        let verbose = call.getBool("verbose") ?? false
        let opts = StartOptions(hostname: hostname, authKey: authKey, controlURL: controlURL, verbose: verbose)

        let pending = PendingCall(call)
        let controller = self.controller
        Task {
            do {
                let snap = try await controller.start(opts)
                pending.resolve(snap.jsObject)
            } catch {
                pending.reject(error)
            }
        }
    }

    /// connect({ host: string, port?: number = 80 }) -> { localPort, url, secret }
    /// Call it before every request: the port and secret change after the app
    /// may have been suspended. Every connection must send `secret` as the
    /// `_ft` query parameter of its first request line.
    @objc func connect(_ call: CAPPluginCall) {
        let host = (call.getString("host") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !host.isEmpty else {
            call.reject("host is required", FaroTailscaleError.invalidArgument("").code)
            return
        }
        let port = call.getInt("port") ?? 80
        guard (1...65535).contains(port) else {
            call.reject("port must be 1-65535", FaroTailscaleError.invalidArgument("").code)
            return
        }

        let reset = call.getBool("reset") ?? false
        let checkTunnel = call.getBool("checkTunnel") ?? false
        let replacePort = call.getInt("replacePort").flatMap { UInt16(exactly: $0) }
        let pending = PendingCall(call)
        let controller = self.controller
        Task {
            do {
                let ep = try await controller.connect(host: host, port: UInt16(port), reset: reset, checkTunnel: checkTunnel, replacePort: replacePort)
                pending.resolve([
                    "localPort": Int(ep.port),
                    "url": "http://127.0.0.1:\(ep.port)",
                    "secret": ep.secret,
                ])
            } catch {
                pending.reject(error)
            }
        }
    }

    /// status() -> current state (+ active forwarders)
    @objc func status(_ call: CAPPluginCall) {
        let pending = PendingCall(call)
        let controller = self.controller
        Task {
            let snap = await controller.current
            let fwds = await controller.forwarderInfo
            var result = snap.jsObject
            result["forwarders"] = fwds.map {
                [
                    "host": $0.host,
                    "port": Int($0.port),
                    "localPort": Int($0.localPort),
                    "activeConnections": $0.activeConnections,
                ] as [String: Any]
            }
            pending.resolve(result)
        }
    }

    /// logout() — signs this node out of the tailnet, stops it and deletes its
    /// state (the phone was removed from Faro).
    @objc func logout(_ call: CAPPluginCall) {
        let pending = PendingCall(call)
        let controller = self.controller
        Task {
            await controller.logout()
            pending.resolve([:])
        }
    }

    /// stop() — closes all forwarders and shuts the node down.
    @objc func stop(_ call: CAPPluginCall) {
        let pending = PendingCall(call)
        let controller = self.controller
        Task {
            await controller.stop()
            pending.resolve([:])
        }
    }
}

/// Delivers controller events to JS listeners on the main thread (synchronously when already on main).
private final class EventRelay: @unchecked Sendable {
    weak var plugin: CAPPlugin?

    func deliver(_ event: ControllerEvent) {
        if Thread.isMainThread {
            deliverOnMain(event)
        } else {
            DispatchQueue.main.async { [self] in deliverOnMain(event) }
        }
    }

    private func deliverOnMain(_ event: ControllerEvent) {
        guard let plugin = self.plugin else { return }
        switch event {
        case .status(let snap):
            plugin.notifyListeners("status", data: snap.jsObject)
        case .forwarderClosed(let host, let port, let localPort, let message):
            plugin.notifyListeners("forwarderClosed", data: [
                "host": host,
                "port": Int(port),
                "localPort": Int(localPort),
                "message": message,
            ])
        case .networkChanged(let online, let changed):
            plugin.notifyListeners("networkChanged", data: [
                "online": online,
                "changed": changed,
            ])
        case .foreground(let suspended, let online, let awayMs, let returnedAt):
            plugin.notifyListeners("foreground", data: [
                "suspended": suspended,
                "awayMs": awayMs,
                "returnedAt": returnedAt,
                "online": online,
            ])
        }
    }
}

/// CAPPluginCall is not Sendable; resolving/rejecting it from any thread is
/// safe (Capacitor hops to the WebView itself), so carry it across tasks.
private struct PendingCall: @unchecked Sendable {
    let call: CAPPluginCall

    init(_ call: CAPPluginCall) {
        self.call = call
    }

    func resolve(_ data: [String: Any]) {
        call.resolve(data)
    }

    func reject(_ error: Error) {
        if let e = error as? FaroTailscaleError {
            call.reject(e.errorDescription ?? "\(e)", e.code, e)
        } else {
            call.reject(describeTailscaleError(error), "TAILSCALE_ERROR", error)
        }
    }
}
