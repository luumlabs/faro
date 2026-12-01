// FaroSecurePlugin.swift — Capacitor plugin "FaroSecure".
//
// Keep `@objc(FaroSecurePlugin)` the first `@objc(...)` in this file: `npx cap sync`
// finds plugin classes by that pattern and lists them in capacitor.config.json
// (`packageClassList`), which is how the bridge registers them at launch.
//
// JS API (ui/src/api/platform.ts):
//   createKey({ pending? })     -> { publicKey, secureEnclave }   (pending: beside the current key)
//   commitKey({ publicKey })    -> { committed }    (the pending key becomes the approval key)
//   discardKey()                                    (drops the pending key)
//   publicKey()                 -> { publicKey | null, secureEnclave }
//   sign({ message, reason, lang? }) -> { signature }   (Face ID; the sentence shown is SigningReason's)
//   authenticate({ reason })    -> { ok }
//   setItem({ key, value }) / getItem({ key }) -> { value | null } / removeItem({ key })
//   deviceName()                -> { name, simulator }
// Rejections carry `code`: NO_KEY, USER_CANCEL, AUTH_FAILED, BIOMETRY_UNAVAILABLE,
// SIGN_FAILED, KEYCHAIN_ERROR, CRYPTO_ERROR, INVALID_ARGUMENT.

import Capacitor
import FaroSecureCore
import Foundation
import UIKit

@objc(FaroSecurePlugin)
public class FaroSecurePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FaroSecurePlugin"
    public let jsName = "FaroSecure"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "createKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "commitKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "publicKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sign", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setItem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getItem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeItem", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deviceName", returnType: CAPPluginReturnPromise),
    ]

    private let keys = ApprovalKeyManager.platformDefault()
    private let items = SecureItems()

    @objc func createKey(_ call: CAPPluginCall) {
        do {
            let key = try keys.createKey(pending: call.getBool("pending") ?? false)
            call.resolve(["publicKey": key.publicKey, "secureEnclave": key.secureEnclave])
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func commitKey(_ call: CAPPluginCall) {
        guard let publicKey = call.getString("publicKey"), !publicKey.isEmpty else {
            Self.reject(call, FaroSecureError.invalidArgument("publicKey es obligatorio"))
            return
        }
        do {
            call.resolve(["committed": try keys.commitPendingKey(publicKey: publicKey)])
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func discardKey(_ call: CAPPluginCall) {
        do {
            try keys.discardPendingKey()
            call.resolve()
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func publicKey(_ call: CAPPluginCall) {
        do {
            if let key = try keys.publicKey() {
                call.resolve(["publicKey": key.publicKey, "secureEnclave": key.secureEnclave])
            } else {
                call.resolve(["publicKey": NSNull(), "secureEnclave": keys.usesSecureEnclave])
            }
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func sign(_ call: CAPPluginCall) {
        guard let message = call.getString("message") else {
            Self.reject(call, FaroSecureError.invalidArgument("message es obligatorio"))
            return
        }
        // What is being signed is said by this app, from the message itself; the page's sentence is only the detail
        // (SigningReason.swift). A message of a kind Faro does not sign is refused before any prompt.
        let said = (call.getString("reason") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let spanish = (call.getString("lang") ?? Locale.preferredLanguages.first ?? "es").lowercased().hasPrefix("es")
        let reason: String
        do {
            reason = try SigningReason.sentence(for: message, said: said, spanish: spanish)
        } catch {
            Self.reject(call, error)
            return
        }

        let pending = PendingCall(call)
        let keys = self.keys
        Task {
            do {
                let signature = try await keys.sign(message: message, reason: reason)
                pending.resolve(["signature": signature.base64EncodedString()])
            } catch {
                pending.reject(error)
            }
        }
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        var reason = (call.getString("reason") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if reason.isEmpty { reason = "Confirma que eres tú" }
        let pending = PendingCall(call)
        Task {
            do {
                let ok = try await DeviceOwnerAuth.authenticate(reason: reason)
                pending.resolve(["ok": ok])
            } catch {
                pending.reject(error)
            }
        }
    }

    @objc func setItem(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), !key.isEmpty, let value = call.getString("value") else {
            Self.reject(call, FaroSecureError.invalidArgument("key y value son obligatorios"))
            return
        }
        do {
            try items.set(key, value)
            call.resolve()
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func getItem(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), !key.isEmpty else {
            Self.reject(call, FaroSecureError.invalidArgument("key es obligatorio"))
            return
        }
        do {
            if let value = try items.get(key) {
                call.resolve(["value": value])
            } else {
                call.resolve(["value": NSNull()])
            }
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func removeItem(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), !key.isEmpty else {
            Self.reject(call, FaroSecureError.invalidArgument("key es obligatorio"))
            return
        }
        do {
            try items.remove(key)
            call.resolve()
        } catch {
            Self.reject(call, error)
        }
    }

    @objc func deviceName(_ call: CAPPluginCall) {
        let pending = PendingCall(call)
        Task { @MainActor in
            // Since iOS 16 this is the generic model name ("iPhone") unless the app has the
            // com.apple.developer.device-information.user-assigned-device-name entitlement.
            #if targetEnvironment(simulator)
            let simulator = true
            #else
            let simulator = false
            #endif
            pending.resolve(["name": UIDevice.current.name, "simulator": simulator])
        }
    }

    fileprivate static func reject(_ call: CAPPluginCall, _ error: Error) {
        if let e = error as? FaroSecureError {
            call.reject(e.errorDescription ?? "\(e)", e.code, e)
        } else {
            call.reject(error.localizedDescription, "CRYPTO_ERROR", error)
        }
    }
}

/// CAPPluginCall is not Sendable; resolving/rejecting it from any thread is safe
/// (Capacitor hops to the WebView itself), so carry it across tasks.
private struct PendingCall: @unchecked Sendable {
    let call: CAPPluginCall

    init(_ call: CAPPluginCall) {
        self.call = call
    }

    func resolve(_ data: [String: Any]) {
        call.resolve(data)
    }

    func reject(_ error: Error) {
        FaroSecurePlugin.reject(call, error)
    }
}
