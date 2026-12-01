// faro-auth: proves that the person at this Mac is its owner before Faro does something sensitive (approve a payment
// or a saved password, let agents act without asking, erase everything). LocalAuthentication's
// deviceOwnerAuthentication: Touch ID or an Apple Watch when the Mac has them, otherwise the login password. One
// system prompt, never a plain OK/Cancel dialog. The answer is one JSON object on stdout and the exit code.
//
//   faro-auth confirm --reason "aprobar: Pagar 40 € en shop.com"   → {"ok": true}            exit 0
//                                                                  → {"error": "…", "code": "cancel|failed|no_password|unavailable|timeout|usage"}  exit 1
//   faro-auth status                                               → {"owner": bool, "biometrics": bool}
//
// Faro's main process starts it from inside the signed app (Contents/Resources/bin) and trusts only exit 0 with
// {"ok": true}. Nothing else: the helper keeps no state and reads nothing from the environment.
import Foundation
import LocalAuthentication

func emit(_ obj: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  exit((obj["ok"] as? Bool) == true || obj["owner"] != nil ? 0 : 1)
}

let args = CommandLine.arguments
func flag(_ name: String) -> String? {
  guard let i = args.firstIndex(of: "--\(name)"), i + 1 < args.count else { return nil }
  return args[i + 1]
}
let command = args.count > 1 ? args[1] : "status"

func code(_ error: Error?) -> String {
  guard let e = error as? LAError else { return "failed" }
  switch e.code {
  case .userCancel, .systemCancel, .appCancel, .userFallback: return "cancel"
  case .passcodeNotSet: return "no_password"
  case .notInteractive: return "unavailable"
  case .authenticationFailed: return "failed"
  default: return "failed"
  }
}

if command == "status" {
  var error: NSError?
  let owner = LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
  let biometrics = LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
  emit(["owner": owner, "biometrics": biometrics])
}

guard command == "confirm", let reason = flag("reason"), !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
  emit(["error": "Uso: faro-auth confirm --reason \"…\"", "code": "usage"])
}

let context = LAContext()
// Every confirmation is its own: no reuse of a recent Touch ID match.
context.touchIDAuthenticationAllowableReuseDuration = 0
// Keep the system's localized Cancel title in the owner's authentication sheet.
var canError: NSError?
guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canError) else {
  let c = code(canError)
  emit(["error": c == "no_password" ? "Esta Mac no tiene contraseña de inicio de sesión" : (canError?.localizedDescription ?? "No se puede confirmar tu identidad en esta Mac"), "code": c == "failed" ? "unavailable" : c])
}

final class OutcomeBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: [String: Any] = ["error": "Sin respuesta", "code": "failed"]

  func set(_ next: [String: Any]) {
    lock.lock()
    value = next
    lock.unlock()
  }

  func get() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}

let box = OutcomeBox()
let semaphore = DispatchSemaphore(value: 0)
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: String(reason.prefix(300))) { ok, error in
  box.set(ok ? ["ok": true] : ["error": error?.localizedDescription ?? "No se pudo confirmar", "code": code(error)])
  semaphore.signal()
}
// The prompt waits for the person; Faro gives up after a few minutes so a forgotten prompt never blocks it.
if semaphore.wait(timeout: .now() + .seconds(180)) == .timedOut {
  context.invalidate()
  emit(["error": "Tiempo agotado", "code": "timeout"])
}
emit(box.get())
