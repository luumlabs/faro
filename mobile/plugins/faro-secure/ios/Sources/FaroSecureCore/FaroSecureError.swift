// FaroSecureError.swift — errors surfaced to the web side as `{ message, code }`.

import Foundation
import LocalAuthentication
import Security

public enum FaroSecureError: Error, LocalizedError, Equatable, Sendable {
    /// No approval key yet (call createKey first / pair again).
    case noKey
    /// The user dismissed the Face ID / passcode prompt.
    case userCancel
    /// Face ID did not recognize the user.
    case authFailed
    /// Face ID / passcode not available, not enrolled or locked out.
    case biometryUnavailable(String)
    /// Signing with the stored key failed (e.g. the key was invalidated because the
    /// enrolled faces changed: it is bound to `.biometryCurrentSet`).
    case signFailed(String)
    case keychain(OSStatus)
    case crypto(String)
    case invalidArgument(String)

    public var code: String {
        switch self {
        case .noKey: return "NO_KEY"
        case .userCancel: return "USER_CANCEL"
        case .authFailed: return "AUTH_FAILED"
        case .biometryUnavailable: return "BIOMETRY_UNAVAILABLE"
        case .signFailed: return "SIGN_FAILED"
        case .keychain: return "KEYCHAIN_ERROR"
        case .crypto: return "CRYPTO_ERROR"
        case .invalidArgument: return "INVALID_ARGUMENT"
        }
    }

    public var errorDescription: String? {
        switch self {
        case .noKey:
            return "Este dispositivo todavía no tiene llave de aprobación. Vuelve a emparejarlo con tu Mac."
        case .userCancel:
            return "Cancelaste Face ID."
        case .authFailed:
            return "Face ID no te reconoció."
        case .biometryUnavailable(let detail):
            return "Face ID no está disponible: \(detail)"
        case .signFailed(let detail):
            return "No se pudo firmar con la llave de este dispositivo (\(detail)). Si cambiaste Face ID, vuelve a emparejarlo con tu Mac."
        case .keychain(let status):
            let text = SecCopyErrorMessageString(status, nil) as String? ?? "OSStatus \(status)"
            return "Error del llavero: \(text) (\(status))"
        case .crypto(let detail):
            return "Error criptográfico: \(detail)"
        case .invalidArgument(let detail):
            return detail
        }
    }

    /// Maps LocalAuthentication errors to user-facing ones.
    public static func from(authError error: Error) -> FaroSecureError {
        if let e = error as? FaroSecureError { return e }
        guard let la = error as? LAError else {
            let ns = error as NSError
            if ns.domain == LAErrorDomain, let code = LAError.Code(rawValue: ns.code) {
                return from(laCode: code, message: ns.localizedDescription)
            }
            return .authFailed
        }
        return from(laCode: la.code, message: la.localizedDescription)
    }

    /// For `canEvaluatePolicy` failures (the NSError may be nil).
    public static func from(_ error: NSError?, fallback: String) -> FaroSecureError {
        guard let error else { return .biometryUnavailable(fallback) }
        return from(authError: error)
    }

    private static func from(laCode: LAError.Code, message: String) -> FaroSecureError {
        switch laCode {
        case .userCancel, .appCancel, .systemCancel, .userFallback:
            return .userCancel
        case .authenticationFailed:
            return .authFailed
        case .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout, .passcodeNotSet:
            return .biometryUnavailable(message)
        default:
            return .biometryUnavailable(message)
        }
    }
}
