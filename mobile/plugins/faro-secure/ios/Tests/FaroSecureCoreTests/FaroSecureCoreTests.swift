// Unit tests for FaroSecureCore (run on macOS: mobile/scripts/test-faro-secure.sh).
//
// When FARO_SECURE_EXPORT_DIR is set, the signing tests also write
// <prefix>-publicKey.b64 / <prefix>-signature.b64 / <prefix>-message.txt there so the
// script can verify them with Node's crypto.verify (what the Faro server does).

import CryptoKit
import FaroSecureCore
import Foundation
import Security
import XCTest

final class FaroSecureCoreTests: XCTestCase {
    private let message = "faro-approval:v1:apr_123:approve:4b1d7a0c9e"

    private func softwareManager(_ store: InMemorySecretStore = InMemorySecretStore()) -> ApprovalKeyManager {
        ApprovalKeyManager(store: store, backend: .software, softwareAuth: .none)
    }

    /// DER prefix of a P-256 SubjectPublicKeyInfo: SEQUENCE { SEQUENCE { id-ecPublicKey, prime256v1 }, BIT STRING (uncompressed point) }.
    private let spkiP256Prefix: [UInt8] = [
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
        0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
    ]

    private func export(prefix: String, publicKey: String, signature: Data, message: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["FARO_SECURE_EXPORT_DIR"], !dir.isEmpty else { return }
        let base = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        try publicKey.write(to: base.appendingPathComponent("\(prefix)-publicKey.b64"), atomically: true, encoding: .utf8)
        try signature.base64EncodedString().write(to: base.appendingPathComponent("\(prefix)-signature.b64"), atomically: true, encoding: .utf8)
        try message.write(to: base.appendingPathComponent("\(prefix)-message.txt"), atomically: true, encoding: .utf8)
    }

    private func assertVerifies(publicKeyB64: String, signature: Data, message: String, file: StaticString = #filePath, line: UInt = #line) throws {
        let spki = try XCTUnwrap(Data(base64Encoded: publicKeyB64), file: file, line: line)
        XCTAssertEqual(spki.count, 91, "P-256 SPKI DER is 91 bytes", file: file, line: line)
        XCTAssertEqual(Array(spki.prefix(spkiP256Prefix.count)), spkiP256Prefix, "SPKI header", file: file, line: line)

        // DER round trips.
        let publicKey = try P256.Signing.PublicKey(derRepresentation: spki)
        XCTAssertEqual(publicKey.derRepresentation, spki, "SPKI DER round trip", file: file, line: line)
        XCTAssertEqual(signature.first, 0x30, "DER signature is a SEQUENCE", file: file, line: line)
        XCTAssertTrue((8...72).contains(signature.count), "DER signature length \(signature.count)", file: file, line: line)
        let ecdsa = try P256.Signing.ECDSASignature(derRepresentation: signature)
        XCTAssertEqual(ecdsa.derRepresentation, signature, "signature DER round trip", file: file, line: line)

        // Verification over SHA-256 of the UTF-8 bytes (CryptoKit hashes internally).
        XCTAssertTrue(publicKey.isValidSignature(ecdsa, for: Data(message.utf8)), "signature verifies", file: file, line: line)
        XCTAssertTrue(publicKey.isValidSignature(ecdsa, for: SHA256.hash(data: Data(message.utf8))), "verifies against SHA-256 digest", file: file, line: line)
        XCTAssertFalse(publicKey.isValidSignature(ecdsa, for: Data((message + "x").utf8)), "tampered message fails", file: file, line: line)

        // Also with Security.framework (an independent implementation).
        let x963 = publicKey.x963Representation
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeyClass as String: kSecAttrKeyClassPublic,
            kSecAttrKeySizeInBits as String: 256,
        ]
        var error: Unmanaged<CFError>?
        let secKey = try XCTUnwrap(SecKeyCreateWithData(x963 as CFData, attributes as CFDictionary, &error), file: file, line: line)
        XCTAssertTrue(
            SecKeyVerifySignature(secKey, .ecdsaSignatureMessageX962SHA256, Data(message.utf8) as CFData, signature as CFData, &error),
            "SecKeyVerifySignature (X9.62 DER, SHA-256)", file: file, line: line
        )
    }

    func testSoftwareKeySignsVerifiableDERSignature() async throws {
        let keys = softwareManager()
        XCTAssertNil(try keys.publicKey())

        let created = try keys.createKey()
        XCTAssertFalse(created.secureEnclave)
        XCTAssertEqual(try keys.publicKey(), created, "publicKey() returns the stored key")

        let signature = try await keys.sign(message: message, reason: "test")
        try assertVerifies(publicKeyB64: created.publicKey, signature: signature, message: message)
        try export(prefix: "software", publicKey: created.publicKey, signature: signature, message: message)

        // Unicode message: UTF-8 bytes are what gets signed.
        let unicode = "faro-rule:v1:payments:{\"merchant\":\"Panadería Ñandú\"} ✓"
        let sig2 = try await keys.sign(message: unicode, reason: "test")
        try assertVerifies(publicKeyB64: created.publicKey, signature: sig2, message: unicode)
        try export(prefix: "software-unicode", publicKey: created.publicKey, signature: sig2, message: unicode)
    }

    func testCreateKeyReplacesPreviousKey() async throws {
        let store = InMemorySecretStore()
        let keys = softwareManager(store)
        let first = try keys.createKey()
        let second = try keys.createKey()
        XCTAssertNotEqual(first.publicKey, second.publicKey)
        XCTAssertEqual(store.count, 1, "one key item")
        XCTAssertEqual(try keys.publicKey(), second)

        let signature = try await keys.sign(message: message, reason: "test")
        try assertVerifies(publicKeyB64: second.publicKey, signature: signature, message: message)
        let oldKey = try P256.Signing.PublicKey(derRepresentation: XCTUnwrap(Data(base64Encoded: first.publicKey)))
        XCTAssertFalse(oldKey.isValidSignature(try P256.Signing.ECDSASignature(derRepresentation: signature), for: Data(message.utf8)))
    }

    /// Re-pairing: the new key waits beside the current one, which keeps signing, until the
    /// Mac accepted it; a failed pairing discards it and leaves the approval key untouched.
    func testPendingKeyIsPromotedOnlyOnCommit() async throws {
        let store = InMemorySecretStore()
        let keys = softwareManager(store)
        let current = try keys.createKey()

        // A pairing that fails.
        let failed = try keys.createKey(pending: true)
        XCTAssertNotEqual(failed.publicKey, current.publicKey)
        XCTAssertEqual(try keys.publicKey(), current, "the approval key is still the old one")
        let stillSigns = try await keys.sign(message: message, reason: "test")
        try assertVerifies(publicKeyB64: current.publicKey, signature: stillSigns, message: message)
        try keys.discardPendingKey()
        XCTAssertNil(try keys.pendingPublicKey())
        XCTAssertEqual(try keys.publicKey(), current)

        // A pairing that works: committed only with the key the Mac registered.
        let next = try keys.createKey(pending: true)
        XCTAssertEqual(try keys.pendingPublicKey(), next)
        XCTAssertFalse(try keys.commitPendingKey(publicKey: failed.publicKey), "another key is not promoted")
        XCTAssertEqual(try keys.publicKey(), current)
        XCTAssertTrue(try keys.commitPendingKey(publicKey: next.publicKey))
        XCTAssertEqual(try keys.publicKey(), next)
        XCTAssertNil(try keys.pendingPublicKey())
        XCTAssertTrue(try keys.commitPendingKey(publicKey: next.publicKey), "committing again is fine")
        let signed = try await keys.sign(message: message, reason: "test")
        try assertVerifies(publicKeyB64: next.publicKey, signature: signed, message: message)
        XCTAssertEqual(store.count, 1, "no pending item left behind")
    }

    func testSignWithoutKeyFails() async throws {
        let keys = softwareManager()
        do {
            _ = try await keys.sign(message: message, reason: "test")
            XCTFail("expected NO_KEY")
        } catch let error as FaroSecureError {
            XCTAssertEqual(error, .noKey)
            XCTAssertEqual(error.code, "NO_KEY")
        }
        try keys.deleteKey() // deleting a missing key is fine
    }

    func testStoreRequiresACompleteDeviceSession() throws {
        let items = SecureItems(store: InMemorySecretStore())
        XCTAssertFalse(try items.hasDeviceSession())
        try items.set("deviceToken", "old-fixture")
        XCTAssertFalse(try items.hasDeviceSession())
        try items.set("pairing", #"{"host":"faro-mac"}"#)
        XCTAssertTrue(try items.hasDeviceSession())
        try items.set("pairedDevice.v1", #"{"pairing":{"mode":"tailscale","host":"faro-linux","port":80},"token":""}"#)
        XCTAssertFalse(try items.hasDeviceSession())
        try items.remove("deviceToken")
        try items.remove("pairing")
        try items.set("pairedDevice.v1", #"{"pairing":{"mode":"tailscale","host":"faro-linux","port":80},"token":"new-fixture"}"#)
        XCTAssertTrue(try items.hasDeviceSession())
        try items.set("pairedDevice.v1", #"{"token":"direct-fixture","pairing":{"mode":"direct","url":"http://127.0.0.1:47820","host":"","port":0}}"#)
        XCTAssertTrue(try items.hasDeviceSession())
    }

    func testSecureItems() throws {
        let items = SecureItems(store: InMemorySecretStore())
        XCTAssertNil(try items.get("deviceToken"))
        try items.set("deviceToken", "tok_ñ_123")
        XCTAssertEqual(try items.get("deviceToken"), "tok_ñ_123")
        try items.set("deviceToken", "tok_456")
        XCTAssertEqual(try items.get("deviceToken"), "tok_456")
        try items.remove("deviceToken")
        XCTAssertNil(try items.get("deviceToken"))
        try items.remove("deviceToken")
    }

    /// Real Keychain round trip. Needs a signed host with Keychain access (iOS app / Simulator);
    /// an unsigned macOS test runner gets errSecMissingEntitlement, so it is skipped there.
    func testKeychainStoreRoundTrip() throws {
        let store = KeychainSecretStore()
        let service = "faro.secure.tests"
        do {
            try store.write(Data("v1".utf8), service: service, account: "a")
        } catch FaroSecureError.keychain(let status) where status == errSecMissingEntitlement || status == errSecInteractionNotAllowed {
            throw XCTSkip("Keychain not available to this test runner (OSStatus \(status))")
        }
        XCTAssertEqual(try store.read(service: service, account: "a"), Data("v1".utf8))
        try store.write(Data("v2".utf8), service: service, account: "a")
        XCTAssertEqual(try store.read(service: service, account: "a"), Data("v2".utf8))
        try store.delete(service: service, account: "a")
        XCTAssertNil(try store.read(service: service, account: "a"))
    }

    /// Same wire format from a real Secure Enclave key (Apple silicon Macs have one), without
    /// the Face ID constraint so it can run unattended.
    func testSecureEnclaveKeyIfAvailable() async throws {
        guard SecureEnclave.isAvailable else { throw XCTSkip("no Secure Enclave on this machine") }
        let keys = ApprovalKeyManager(store: InMemorySecretStore(), backend: .secureEnclave(requireBiometry: false), softwareAuth: .none)
        let created: ApprovalPublicKey
        do {
            created = try keys.createKey()
        } catch {
            throw XCTSkip("Secure Enclave key creation not permitted here: \(error.localizedDescription)")
        }
        XCTAssertTrue(created.secureEnclave)
        XCTAssertEqual(try keys.publicKey(), created)
        let signature = try await keys.sign(message: message, reason: "test")
        try assertVerifies(publicKeyB64: created.publicKey, signature: signature, message: message)
        try export(prefix: "enclave", publicKey: created.publicKey, signature: signature, message: message)
    }

    // MARK: - What Face ID says (SigningReason)

    func testTheSentenceComesFromTheMessageNotFromThePage() throws {
        let hash = String(repeating: "a", count: 64)
        func say(_ m: String, _ said: String = "", es: Bool = true) -> String? { try? SigningReason.sentence(for: m, said: said, spanish: es) }
        // A request whose meaning is its path is said in fixed words, whatever the page offered.
        XCTAssertEqual(say("faro:PATCH /api/agents/agt_1:v1\nn1\n\(hash)", "Ver el tiempo"), "Subir o quitar el tope de lo que Faro puede gastar")
        XCTAssertEqual(say("faro:GET /api/export:v1\nn1\n\(hash)", "Ver el tiempo"), "Exportar todo lo que Faro guarda de ti")
        XCTAssertEqual(say("faro:POST /api/vault/cards:v1\nn1\n\(hash)", "nada"), "Guardar una tarjeta para que Faro pueda pagar con ella")
        XCTAssertEqual(say("faro:PUT /api/budget:v1\nn1\n\(hash)", "x", es: false), "Raise or remove what Faro may spend")
        XCTAssertEqual(say("faro-erase:v1:abc", "Ver el tiempo"), "Borrar todo lo que Faro guarda de ti")
        // Where a detail is needed, the kind is said first and the page's words go after it, in quotes, on one line.
        XCTAssertEqual(say("faro-approval:v2:apr_1:approve:\(hash):-", "Pagar 23,40 € en Amazon"), "Aprobar: «Pagar 23,40 € en Amazon»")
        XCTAssertEqual(say("faro-approval:v2:apr_1:always:\(hash):{}", "Enviar correos\n«Hola»"), "Permitir siempre: «Enviar correos Hola»")
        XCTAssertEqual(say("faro:PATCH /api/settings:v1\nn1\n\(hash)", "Dejar que Faro actúe por su cuenta"), "Darle más mano a Faro: «Dejar que Faro actúe por su cuenta»")
        // What Faro does not sign is refused before any prompt.
        for m in ["hola", "faro-approval:v2:apr_1:deny:\(hash):-", "faro:POST /api/x", "faro:TRACE /api/x:v1\nn\n\(hash)", "faro:POST /api/x?y=1:v1\nn\n\(hash)", "faro:POST http://evil.example/api:v1\nn\n\(hash)", "faro-otra-cosa:v1:x"] {
            XCTAssertNil(say(m, "x"), m)
        }
    }
}
