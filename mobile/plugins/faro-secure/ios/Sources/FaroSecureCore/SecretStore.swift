// SecretStore.swift — small-secret storage for FaroSecure.
//
// Production uses the iOS Keychain (generic passwords, WhenUnlockedThisDeviceOnly).
// Tests use InMemorySecretStore so they run on macOS without Keychain entitlements.

import Foundation
import Security

public protocol SecretStore: Sendable {
    func read(service: String, account: String) throws -> Data?
    /// Replaces any existing value.
    func write(_ data: Data, service: String, account: String) throws
    /// No error if the item does not exist.
    func delete(service: String, account: String) throws
}

/// Keychain generic passwords, accessible only while the device is unlocked and never
/// migrated to another device (not in backups restored elsewhere, not in iCloud Keychain).
public struct KeychainSecretStore: SecretStore {
    public init() {}

    private func baseQuery(service: String, account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            // iOS always uses the data-protection keychain; on macOS this opts into it too.
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    public func read(service: String, account: String) throws -> Data? {
        var query = baseQuery(service: service, account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            return result as? Data
        case errSecItemNotFound:
            return nil
        default:
            throw FaroSecureError.keychain(status)
        }
    }

    public func write(_ data: Data, service: String, account: String) throws {
        let query = baseQuery(service: service, account: account)
        let changes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        // An interrupted or locked write must leave the previous value readable.
        var status = SecItemUpdate(query as CFDictionary, changes as CFDictionary)
        if status == errSecItemNotFound {
            let item = query.merging(changes) { _, value in value }
            status = SecItemAdd(item as CFDictionary, nil)
            if status == errSecDuplicateItem {
                status = SecItemUpdate(query as CFDictionary, changes as CFDictionary)
            }
        }
        guard status == errSecSuccess else { throw FaroSecureError.keychain(status) }
    }

    public func delete(service: String, account: String) throws {
        let status = SecItemDelete(baseQuery(service: service, account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw FaroSecureError.keychain(status)
        }
    }
}

/// Process-local store for tests and previews.
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]

    public init() {}

    private func key(_ service: String, _ account: String) -> String { "\(service)\u{0}\(account)" }

    public func read(service: String, account: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return items[key(service, account)]
    }

    public func write(_ data: Data, service: String, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        items[key(service, account)] = data
    }

    public func delete(service: String, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        items[key(service, account)] = nil
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return items.count
    }
}

/// Generic secrets for the web side (`setItem/getItem/removeItem`), e.g. the device token.
public struct SecureItems: Sendable {
    public static let service = "faro.secure.items"
    private let store: any SecretStore

    public init(store: any SecretStore = KeychainSecretStore()) {
        self.store = store
    }

    public func get(_ key: String) throws -> String? {
        guard let data = try store.read(service: Self.service, account: key) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    /// The web client commits the base and bearer together. Older installations used two items.
    public func hasDeviceSession() throws -> Bool {
        struct Base: Decodable { let mode: String; let host: String; let port: Int; let url: String? }
        struct Session: Decodable { let token: String; let pairing: Base }
        if let data = try store.read(service: Self.service, account: "pairedDevice.v1") {
            guard let session = try? JSONDecoder().decode(Session.self, from: data), !session.token.isEmpty else { return false }
            let base = session.pairing
            if base.mode == "direct" {
                let address = base.url ?? "http://\(base.host):\(base.port)"
                guard let url = URLComponents(string: address), let scheme = url.scheme else { return false }
                return ["https", "http"].contains(scheme) && url.host?.isEmpty == false
            }
            return base.mode == "tailscale" && !base.host.isEmpty && (1...65535).contains(base.port)
        }
        guard try get("deviceToken")?.isEmpty == false else { return false }
        return try get("pairing")?.isEmpty == false
    }

    public func set(_ key: String, _ value: String) throws {
        try store.write(Data(value.utf8), service: Self.service, account: key)
    }

    public func remove(_ key: String) throws {
        try store.delete(service: Self.service, account: key)
    }
}
