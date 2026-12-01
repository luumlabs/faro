// ApprovalKey.swift — the P-256 key a phone uses to approve payments/passwords.
//
// Device: Secure Enclave key (CryptoKit) with access control
//   [.privateKeyUsage, .biometryCurrentSet] — every signature needs Face ID, and the
//   key dies if the enrolled faces change. Its `dataRepresentation` (an opaque blob
//   only this device's Secure Enclave can use) is kept in the Keychain.
// Simulator: no Secure Enclave, so a software P256 key (`rawRepresentation`, 32 bytes)
//   is kept in the same Keychain item and `secureEnclave: false` is reported.
//
// Wire format (what the server's `crypto.verify('sha256', msg, spkiKey, derSig)` expects):
//   publicKey = base64(SubjectPublicKeyInfo DER)   (publicKey.derRepresentation, 91 bytes)
//   signature = base64(ECDSA-Sig-Value DER)         (signature.derRepresentation, ~70-72 bytes)
//   over SHA-256 of the UTF-8 bytes of the message.
//
// Re-pairing (docs/jueces/20-auditoria-seguridad.md): the new key is created as *pending*,
// next to the current one, and becomes the approval key only once the Mac has accepted
// it (`commitPendingKey`). A pairing that fails (the Mac asleep, an expired code) never
// breaks the Face ID approvals of the pairing that still works.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

public struct ApprovalPublicKey: Equatable, Sendable {
    /// base64 of the SPKI DER encoding.
    public let publicKey: String
    public let secureEnclave: Bool
}

public final class ApprovalKeyManager: Sendable {
    public static let service = "faro.secure"
    public static let account = "approvalKey"
    /// A key made for a pairing the Mac has not accepted yet.
    public static let pendingAccount = "approvalKey.pending"

    public enum Backend: Sendable, Equatable {
        /// Secure Enclave key. `requireBiometry: false` (no Face ID constraint) exists only for tests.
        case secureEnclave(requireBiometry: Bool)
        case software
    }

    /// How a software key is protected before signing.
    public enum SoftwareAuth: Sendable, Equatable {
        /// Device owner authentication (Face ID, falling back to the passcode) is required.
        case required
        /// Authenticate when the device can (Simulator with enrolled Face ID); otherwise sign anyway.
        case bestEffort
        /// Never prompt (unit tests).
        case none
    }

    public let backend: Backend
    public let softwareAuth: SoftwareAuth
    private let store: any SecretStore

    public init(store: any SecretStore = KeychainSecretStore(), backend: Backend, softwareAuth: SoftwareAuth) {
        self.store = store
        self.backend = backend
        self.softwareAuth = softwareAuth
    }

    /// Secure Enclave + Face ID on devices; software key on the Simulator.
    public static func platformDefault(store: any SecretStore = KeychainSecretStore()) -> ApprovalKeyManager {
        #if targetEnvironment(simulator)
        return ApprovalKeyManager(store: store, backend: .software, softwareAuth: .bestEffort)
        #else
        if SecureEnclave.isAvailable {
            return ApprovalKeyManager(store: store, backend: .secureEnclave(requireBiometry: true), softwareAuth: .required)
        }
        return ApprovalKeyManager(store: store, backend: .software, softwareAuth: .required)
        #endif
    }

    public var usesSecureEnclave: Bool {
        if case .secureEnclave = backend { return true }
        return false
    }

    // MARK: - Key lifecycle

    /// Creates a new key, replacing any previous one. The old key is only removed once the
    /// new one exists, so a failure here leaves the previous pairing intact.
    /// `pending`: the new key is kept beside the current one (which keeps signing) until
    /// `commitPendingKey`, or dropped by `discardPendingKey`.
    @discardableResult
    public func createKey(pending: Bool = false) throws -> ApprovalPublicKey {
        let stored: Data
        let publicKey: P256.Signing.PublicKey
        switch backend {
        case .secureEnclave(let requireBiometry):
            if requireBiometry {
                // Creating a .biometryCurrentSet key without enrolled Face ID would give an
                // unusable key; tell the user what to fix instead.
                var laError: NSError?
                if !LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &laError) {
                    throw FaroSecureError.from(laError, fallback: "activa Face ID en Ajustes")
                }
            }
            let access = try Self.accessControl(requireBiometry: requireBiometry)
            do {
                let key = try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: access)
                stored = key.dataRepresentation
                publicKey = key.publicKey
            } catch {
                throw FaroSecureError.crypto("no se pudo crear la llave en el Secure Enclave: \(error.localizedDescription)")
            }
        case .software:
            let key = P256.Signing.PrivateKey(compactRepresentable: false)
            stored = key.rawRepresentation
            publicKey = key.publicKey
        }
        try store.write(stored, service: Self.service, account: pending ? Self.pendingAccount : Self.account)
        return ApprovalPublicKey(publicKey: publicKey.derRepresentation.base64EncodedString(), secureEnclave: usesSecureEnclave)
    }

    /// Makes the pending key the approval key if its public key is `expected` (the one the
    /// Mac registered). True also when the approval key already is that one (a second call,
    /// or the app quit after promoting it). A pending key that does not match is left alone:
    /// it may belong to a pairing still in progress.
    @discardableResult
    public func commitPendingKey(publicKey expected: String) throws -> Bool {
        if let blob = try store.read(service: Self.service, account: Self.pendingAccount),
           try Self.loaded(from: blob, context: nil).publicKey.derRepresentation.base64EncodedString() == expected {
            try store.write(blob, service: Self.service, account: Self.account)
            try store.delete(service: Self.service, account: Self.pendingAccount)
            return true
        }
        return try publicKey()?.publicKey == expected
    }

    /// Drops the pending key (its pairing failed); the approval key is untouched.
    public func discardPendingKey() throws {
        try store.delete(service: Self.service, account: Self.pendingAccount)
    }

    /// The pending key's public half, or nil.
    public func pendingPublicKey() throws -> ApprovalPublicKey? {
        guard let blob = try store.read(service: Self.service, account: Self.pendingAccount) else { return nil }
        let loaded = try Self.loaded(from: blob, context: nil)
        return ApprovalPublicKey(publicKey: loaded.publicKey.derRepresentation.base64EncodedString(), secureEnclave: loaded.isEnclave)
    }

    /// The current key's public half, or nil when there is none.
    public func publicKey() throws -> ApprovalPublicKey? {
        guard let loaded = try load(context: nil) else { return nil }
        return ApprovalPublicKey(publicKey: loaded.publicKey.derRepresentation.base64EncodedString(), secureEnclave: loaded.isEnclave)
    }

    public func deleteKey() throws {
        try store.delete(service: Self.service, account: Self.account)
    }

    // MARK: - Signing

    /// Authenticates (one Face ID prompt) and signs the UTF-8 bytes of `message`
    /// (ECDSA P-256 over SHA-256). Returns the DER-encoded signature.
    public func sign(message: String, reason: String) async throws -> Data {
        guard let blob = try store.read(service: Self.service, account: Self.account) else { throw FaroSecureError.noKey }
        let data = Data(message.utf8)

        if Self.isSoftwareBlob(blob) {
            let key: P256.Signing.PrivateKey
            do {
                key = try P256.Signing.PrivateKey(rawRepresentation: blob)
            } catch {
                throw FaroSecureError.crypto("llave guardada ilegible: \(error.localizedDescription)")
            }
            try await authenticateForSoftwareKey(reason: reason)
            do {
                return try key.signature(for: data).derRepresentation
            } catch {
                throw FaroSecureError.signFailed(error.localizedDescription)
            }
        }

        // Secure Enclave key. Evaluate the key's access control for a signing operation on
        // an LAContext, then hand that context to the key: one prompt, with our reason.
        let context = LAContext()
        context.localizedFallbackTitle = "" // biometry-only key: no "Enter Password" button
        if case .secureEnclave(requireBiometry: true) = backend {
            let access = try Self.accessControl(requireBiometry: true)
            do {
                _ = try await context.evaluateAccessControl(access, operation: .useKeySign, localizedReason: reason)
            } catch {
                throw FaroSecureError.from(authError: error)
            }
        }
        do {
            let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context)
            return try key.signature(for: data).derRepresentation
        } catch {
            if let la = error as? LAError { throw FaroSecureError.from(authError: la) }
            throw FaroSecureError.signFailed(error.localizedDescription)
        }
    }

    // MARK: - Helpers

    /// A P-256 private scalar is exactly 32 bytes; a Secure Enclave `dataRepresentation`
    /// is a much larger opaque blob. That is how a stored item is told apart.
    static func isSoftwareBlob(_ blob: Data) -> Bool { blob.count == 32 }

    private enum Loaded {
        case enclave(SecureEnclave.P256.Signing.PrivateKey)
        case software(P256.Signing.PrivateKey)

        var publicKey: P256.Signing.PublicKey {
            switch self {
            case .enclave(let k): return k.publicKey
            case .software(let k): return k.publicKey
            }
        }

        var isEnclave: Bool {
            if case .enclave = self { return true }
            return false
        }
    }

    private func load(context: LAContext?) throws -> Loaded? {
        guard let blob = try store.read(service: Self.service, account: Self.account) else { return nil }
        return try Self.loaded(from: blob, context: context)
    }

    private static func loaded(from blob: Data, context: LAContext?) throws -> Loaded {
        do {
            if Self.isSoftwareBlob(blob) {
                return .software(try P256.Signing.PrivateKey(rawRepresentation: blob))
            }
            // Reading the public key from the blob needs no authentication.
            return .enclave(try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context))
        } catch {
            throw FaroSecureError.crypto("llave guardada ilegible: \(error.localizedDescription)")
        }
    }

    static func accessControl(requireBiometry: Bool) throws -> SecAccessControl {
        var flags: SecAccessControlCreateFlags = [.privateKeyUsage]
        if requireBiometry { flags.insert(.biometryCurrentSet) }
        var cfError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &cfError
        ) else {
            let message = cfError.map { ($0.takeRetainedValue() as Error).localizedDescription } ?? "SecAccessControlCreateWithFlags"
            throw FaroSecureError.crypto(message)
        }
        return access
    }

    private func authenticateForSoftwareKey(reason: String) async throws {
        switch softwareAuth {
        case .none:
            return
        case .bestEffort, .required:
            let context = LAContext()
            var canError: NSError?
            if !context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canError) {
                if softwareAuth == .bestEffort { return } // Simulator without enrolled Face ID / passcode
                throw FaroSecureError.from(canError, fallback: "sin código ni Face ID")
            }
            do {
                _ = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            } catch {
                throw FaroSecureError.from(authError: error)
            }
        }
    }
}

/// Plain device-owner check (`authenticate({ reason })`).
public enum DeviceOwnerAuth {
    /// true on success, false if the user cancelled or was not recognized.
    /// Throws `.biometryUnavailable` when neither Face ID nor a passcode can be used.
    public static func authenticate(reason: String) async throws -> Bool {
        let context = LAContext()
        var canError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canError) else {
            throw FaroSecureError.from(canError, fallback: "sin código ni Face ID")
        }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch {
            switch FaroSecureError.from(authError: error) {
            case .userCancel, .authFailed: return false
            case let other: throw other
            }
        }
    }
}
