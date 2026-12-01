// TailnetBackground.swift — part of the FaroTailscale Capacitor plugin.
//
// The app's own native code reaches the Mac through the same embedded node as the web view: the notices' background
// refresh (BGAppRefreshTask) runs with no web view at all, so it starts the node itself, waits for it within its
// short budget, and talks through a loopback forwarder like the page does.

import Foundation
import os

public enum FaroTailnet {
    /// Starts the node if it is not running (with the app's hostname), waits for it at most `timeout` seconds, and
    /// returns the loopback forwarder to host:port. Every connection to 127.0.0.1:`port` must send `secret` as the
    /// `_ft` query parameter of its first request line.
    public static func endpoint(hostname: String, host: String, port: UInt16, timeout: TimeInterval) async throws -> (port: UInt16, secret: String) {
        let controller = TailnetController.shared
        let options = StartOptions(hostname: hostname, authKey: nil, controlURL: nil, verbose: false)
        let snap = try await firstOf(seconds: timeout) {
            try await controller.start(options)
        } late: {
            FaroTailscaleError.timeout(await controller.current.state)
        }
        guard snap.state == .running else { throw FaroTailscaleError.tailscale("Tailscale is \(snap.state.rawValue)") }
        // Woken in the background after a sleep: the node hears it before anything is dialed through it.
        await controller.woke(front: false)
        return try await controller.connect(host: host, port: port)
    }

    /// `work`'s result or, once `seconds` have passed, `late()`'s error: whichever comes first, as
    /// TailnetController.bounded does. A task group cannot do it: it waits for every child before it returns, and
    /// start() waits on a continuation that ignores cancellation (up to its own 60 s). With a cold node and no network
    /// the limit was not one, and a background refresh or a lock-screen answer outlived the time iOS gave it. The work
    /// left behind goes on by itself (the node settles for the next caller).
    static func firstOf<T: Sendable>(seconds: TimeInterval, _ work: @escaping @Sendable () async throws -> T, late: @escaping @Sendable () async -> Error) async throws -> T {
        let once = OSAllocatedUnfairLock(initialState: false)
        let first: @Sendable () -> Bool = {
            once.withLock { (done: inout Bool) -> Bool in
                defer { done = true }
                return !done
            }
        }
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<T, Error>) in
            Task.detached {
                do {
                    let value = try await work()
                    if first() { cont.resume(returning: value) }
                } catch {
                    if first() { cont.resume(throwing: error) }
                }
            }
            Task.detached {
                try? await Task.sleep(for: .seconds(seconds))
                let error = await late()
                if first() { cont.resume(throwing: error) }
            }
        }
    }

    /// Whether the node is running now (the forwarders move to fresh ports after a suspension; see connect()).
    public static func running() async -> Bool {
        await TailnetController.shared.current.state == .running
    }
}
