// SigningReason.swift — the sentence Face ID shows is decided here, from the message itself.
//
// The page asks for a signature and offers a sentence for the Face ID sheet. A page that has been tampered with
// could offer a harmless sentence over a message that does something else, so what KIND of thing is being signed
// is read from the message (its prefix and, for a request, its method and path) and said first, in words that live
// in this file. The page's own sentence only adds the detail (what is being paid, which permission), in quotes,
// and only for the kinds where a detail is needed. A message of a kind this app does not know is not signed.
//
// The formats are the server's: server/src/api/proof.ts (`faro:<METHOD> <path>:v1…`), server/src/gate/approvals.ts
// (`faro-approval:v2:`, `faro-autonomy:v1:`, `faro-rule:v2:`, `faro-rule-delete:v1:`) and server/src/gate/privacy.ts
// (`faro-erase:v1:`).

import Foundation

public enum SigningKind: Equatable, Sendable {
    /// A request about her money or her Cofre: `faro:<METHOD> <path>:v1\n<nonce>\n<hash>`.
    case request(method: String, path: String)
    /// A permission card: approve once, or always.
    case approval(always: Bool)
    case autonomy
    case rule
    case ruleDelete
    case erase
}

public enum SigningReason {
    /// What this message is, or nil when it is none of the kinds Faro signs.
    public static func kind(of message: String) -> SigningKind? {
        if message.hasPrefix("faro-approval:v2:") {
            // faro-approval:v2:<id>:<decision>:<hash>:<rule|->
            let parts = message.dropFirst("faro-approval:v2:".count).split(separator: ":", maxSplits: 3, omittingEmptySubsequences: false)
            guard parts.count >= 3 else { return nil }
            switch parts[1] {
            case "approve": return .approval(always: false)
            case "always": return .approval(always: true)
            default: return nil
            }
        }
        if message.hasPrefix("faro-autonomy:v1:") { return .autonomy }
        if message.hasPrefix("faro-rule:v2:") { return .rule }
        if message.hasPrefix("faro-rule-delete:v1:") { return .ruleDelete }
        if message.hasPrefix("faro-erase:v1:") { return .erase }
        if message.hasPrefix("faro:") {
            // faro:<METHOD> <path>:v1\n<nonce>\n<sha256 hex>
            let lines = message.split(separator: "\n", omittingEmptySubsequences: false)
            guard lines.count == 3, lines[0].hasSuffix(":v1"), !lines[1].isEmpty, lines[2].count == 64 else { return nil }
            let action = lines[0].dropFirst("faro:".count).dropLast(":v1".count)
            guard let space = action.firstIndex(of: " ") else { return nil }
            let method = String(action[action.startIndex..<space])
            let path = String(action[action.index(after: space)...])
            guard ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(method), path.hasPrefix("/api/"), !path.contains("?"), !path.contains(" ") else { return nil }
            return .request(method: method, path: path)
        }
        return nil
    }

    /// The sentence for the Face ID sheet. Throws for a message Faro does not sign.
    public static func sentence(for message: String, said: String, spanish: Bool) throws -> String {
        guard let kind = kind(of: message) else {
            throw FaroSecureError.invalidArgument("Esto no es algo que Faro firme.")
        }
        let detail = clean(said)
        func with(_ lead: String) -> String { detail.isEmpty ? lead : "\(lead): «\(detail)»" }
        switch kind {
        case .erase:
            return spanish ? "Borrar todo lo que Faro guarda de ti" : "Erase everything Faro keeps about you"
        case .autonomy:
            return spanish ? "Dejar que Faro haga las cosas solo y solo pregunte por dinero" : "Let Faro do things on its own and ask only about money"
        case .ruleDelete:
            return spanish ? "Quitar una regla: Faro podrá hacer más sin preguntarte" : "Remove a rule: Faro will be able to do more without asking"
        case .rule:
            return with(spanish ? "Permitir siempre" : "Always allow")
        case .approval(let always):
            return with(always ? (spanish ? "Permitir siempre" : "Always allow") : (spanish ? "Aprobar" : "Approve"))
        case .request(let method, let path):
            if let fixed = fixedRequest(method: method, path: path, spanish: spanish) { return fixed }
            return with(spanish ? "Darle más mano a Faro" : "Give Faro more room")
        }
    }

    /// The requests whose whole meaning is in their path: said in fixed words, whatever the page offered.
    private static func fixedRequest(method: String, path: String, spanish: Bool) -> String? {
        let parts = path.split(separator: "/").map(String.init)  // ["api", …]
        func at(_ i: Int) -> String { i < parts.count ? parts[i] : "" }
        if path == "/api/export" { return spanish ? "Exportar todo lo que Faro guarda de ti" : "Export everything Faro keeps about you" }
        if path == "/api/vault/cards" { return spanish ? "Guardar una tarjeta para que Faro pueda pagar con ella" : "Save a card so Faro can pay with it" }
        if path == "/api/vault/logins" || (at(1) == "vault" && at(2) == "create-requests") || (at(1) == "conversations" && (parts.last == "credentials" || parts.last == "messages")) {
            return spanish ? "Guardar una contraseña para que Faro pueda usarla" : "Save a password so Faro can use it"
        }
        if method == "PATCH", at(1) == "vault", parts.count == 3 {
            return spanish ? "Cambiar una cuenta guardada en tu Cofre" : "Update a saved account in your Vault"
        }
        if at(1) == "asks", parts.last == "answer" { return spanish ? "Cambiar una cuenta del Cofre como propone Faro" : "Change a saved account as Faro proposes" }
        if at(1) == "banking" { return spanish ? "Dejar que Faro vea más de tu dinero" : "Let Faro see more of your money" }
        if at(1) == "budget" || at(1) == "agents" { return spanish ? "Subir o quitar el tope de lo que Faro puede gastar" : "Raise or remove what Faro may spend" }
        if at(1) == "providers" { return spanish ? "Poner una llave para que Faro piense con ella" : "Add a key for Faro to think with" }
        return nil
    }

    /// The page's detail as one short line: no line breaks, no control characters, no guillemets of its own.
    private static func clean(_ said: String) -> String {
        let flat = said.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : String($0) }.joined()
        let single = flat.replacingOccurrences(of: "«", with: "").replacingOccurrences(of: "»", with: "").split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
        return single.count > 90 ? String(single.prefix(89)) + "…" : single
    }
}
