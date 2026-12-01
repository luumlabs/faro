import Foundation

/// Apps the helper never reads, captures or operates, whatever the caller passes in `MACCTL_DENY`: the places
/// where secrets live (Keychain, password managers, Proton Mail Bridge, the system's password prompts), Faro itself, and (unless the
/// caller opens them with `MACCTL_ALLOW_RUNNERS=1`) the apps that run arbitrary commands outside Faro's sandboxed
/// shell (terminals, script editors).
public enum BuiltInDeny {
    /// Always closed, in every mode.
    public static let always: [String] = [
        // Secrets and the system's own authentication UI.
        "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.SecurityAgent", "com.apple.loginwindow",
        "com.apple.AuthKitUI", "com.apple.LocalAuthentication.UIAgent", "com.apple.CoreAuthUI",
        // Password managers and authenticators.
        "com.1password.*", "com.agilebits.*", "com.bitwarden.desktop", "org.keepassxc.keepassxc", "me.proton.pass*",
        "ch.protonmail.pass*", "com.lastpass.*", "com.dashlane.*", "in.sinew.Enpass*", "com.nordsec.nordpass*",
        "com.authy.*", "com.google.Authenticator*",
        // Proton Mail Bridge: its window shows the mailbox password Faro asks her for in a private form. The first
        // is the identifier Faro's installer requires of the app (server/src/services/proton-setup.ts, bundleId);
        // the second is the name older releases used.
        "com.protonmail.bridge*", "ch.protonmail.protonmail-bridge*",
        // Faro itself: the agent never approves its own actions or reads its own vault.
        "com.faro.*",
    ]

    /// Terminals and script runners: closed while commands go only through Faro's sandboxed shell tool («Pregúntame
    /// antes»); Faro opens them when the person gave her agents the whole Mac («Automático», MACCTL_ALLOW_RUNNERS=1).
    public static let runners: [String] = [
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.*", "com.mitchellh.ghostty", "org.alacritty",
        "io.alacritty", "net.kovidgoyal.kitty", "co.zeit.hyper", "com.github.wez.wezterm", "com.apple.ScriptEditor2",
        "com.apple.Automator", "com.latenightsw.ScriptDebugger*",
    ]

    public static var entries: [String] { always + runners }
}

/// Settings needs a trusted interactive AX reading before its protected panes can be ruled out.
/// Ordinary live observation uses only window-server identity and does not require an AX tree.
public enum LiveCapturePolicy {
    public static func canCheckWindow(bundleId: String?, locked: Bool, accessibility: Bool) -> Bool {
        !ProtectedPanes.isSettings(bundleId) || (!locked && accessibility)
    }
}

public extension DenyList {
    /// The built-in list plus the caller's entries; `allowRunners` leaves the terminals and script runners out.
    static func standard(env: String?, allowRunners: Bool = false) -> DenyList {
        DenyList(env: ((allowRunners ? BuiltInDeny.always : BuiltInDeny.entries) + [env ?? ""]).joined(separator: ","))
    }
}

/// Typing into a password field. Never, unless the caller started the helper with `MACCTL_SECURE_TYPING=1` (Faro in
/// «Automático») AND marked that very step `secret: true` (a text the person gave, or her own vault's password).
public enum SecureTyping {
    public static func allowed(env: String?, stepMarked: Bool) -> Bool {
        env == "1" && stepMarked
    }
}

/// How long a secret Faro wrote into a password field stays private (macctl PrivateInput.settle): until it can no
/// longer be on screen. That is when its field is gone from the app, unless what took the field's place is another
/// field in the same document: showing a password is often done by swapping its field for a plain one where it
/// stood («mostrar contraseña»), and that one inherits the secret. A field gone with its form (nothing that takes
/// text where it stood), or with its page (the tab shows another document), took the secret with it.
public enum SecretMark {
    /// The document the field was on, as it is now: there was none (an app's own field), it no longer exists, it is
    /// still the one with that address, or its web area shows another.
    public enum Document: Sendable { case none, gone, same, moved }

    /// `replaced`: a field that takes text stands exactly where the secret's field stood.
    public static func lifted(fieldGone: Bool, document: Document, replaced: Bool) -> Bool {
        fieldGone && !(replaced && (document == .same || document == .none))
    }
}

/// A secret typed into its password field, one character at a time (macctl Act.typeSecret). Keys land on whatever
/// holds the focus when they arrive, and an app can move the focus while they are on their way (a page whose own
/// field takes it a moment after the password field did), so:
///  - before each character the field must still be the password field it was, holding the focus;
///  - after each character the field must hold one more (it reads back as bullets, by their number): that character
///    is in it and nowhere else. A field that does not say how much it holds is typed by the focus alone.
/// Typing ends at the first of those that fails, and says how far it got.
public enum SecretTyping {
    /// How typing ended before its last character.
    public struct Stop: Equatable, Sendable {
        public let reason: String
        /// How many characters had been sent as keys.
        public let sent: Int
        /// How many of them the field is known to hold; nil when it does not say how much it holds.
        public let landed: Int?
        /// The field still held the focus when typing ended: a character it did not grow by went to it all the same
        /// (a field that cuts or rewrites what is typed), not to another.
        public let focused: Bool

        public init(reason: String, sent: Int, landed: Int?, focused: Bool) {
            self.reason = reason; self.sent = sent; self.landed = landed; self.focused = focused
        }
    }

    /// Sends `characters` in order through `key`. `holds`: the field is still that password field and still has the
    /// focus. `base`: how many characters the field holds before the first one (nil: it does not say), and `holding`
    /// waits a moment for it to hold a number within a range: apps count a character outside the basic plane, or one
    /// made of several, as one or as its parts. `cancelled`: the person stopped the agent, which ends the typing
    /// without it being a failure of the field. Nil when nothing stopped it.
    public static func send(_ characters: [String], base: Int?, holds: () -> Bool, key: (String) -> Void,
                            holding: (ClosedRange<Int>) -> Bool, cancelled: () -> Bool) -> Stop? {
        var sent = 0
        var units = 0
        var landed = base.map { _ in 0 }
        for character in characters {
            if cancelled() { return nil }
            guard holds() else { return Stop(reason: "the password field lost the focus", sent: sent, landed: landed, focused: false) }
            key(character)
            sent += 1
            units += character.utf16.count
            guard let base else { continue }
            guard holding(base + sent...base + units) else {
                return Stop(reason: "the password field did not grow by the character", sent: sent, landed: landed, focused: holds())
            }
            landed = sent
        }
        return nil
    }
}

/// System Settings is usable (Wi-Fi, appearance, a printer…) except the panes that guard the Mac's security.
public enum ProtectedPanes {
    public static let settingsBundleIds: Set<String> = ["com.apple.systempreferences", "com.apple.Settings"]

    /// Window titles (English and Spanish, compared without case or accents) of the protected panes.
    public static let titles: [String] = [
        "privacy & security", "privacidad y seguridad", "security & privacy", "seguridad y privacidad",
        "users & groups", "usuarios y grupos", "passwords", "contrasenas", "touch id & password",
        "touch id y contrasena", "login password", "contrasena de inicio", "lock screen", "pantalla bloqueada",
        "device management", "gestion de dispositivos", "profiles", "perfiles", "internet accounts",
        "cuentas de internet", "wallet & apple pay", "cartera y apple pay", "apple account", "cuenta de apple",
        "apple id", "filevault", "login items", "elementos de inicio", "sharing", "compartir",
    ]

    public static func isSettings(_ bundleId: String?) -> Bool {
        guard let b = bundleId else { return false }
        return settingsBundleIds.contains(b)
    }

    /// True when a System Settings window title shows one of the protected panes.
    public static func isProtected(windowTitle: String?) -> Bool {
        guard let t = windowTitle, !t.isEmpty else { return false }
        let l = MenuPath.loose(t)
        return titles.contains { l == $0 || l.hasPrefix($0) || l.hasSuffix($0) }
    }
}

/// What the helper does while the screen is locked.
///  - `stop`: nothing acts; state reads still work.
///  - `background` (default): only input that never reaches the lock screen (accessibility actions and events
///    posted to the target app's process); global keyboard/mouse input and bringing apps to the front are refused,
///    so nothing can ever be typed into the login window.
public enum LockPolicy: String, Sendable {
    case stop
    case background

    public static func parse(_ s: String?) -> LockPolicy { s.flatMap { LockPolicy(rawValue: $0.lowercased()) } ?? .background }
}

/// How an input step reached the app, from least to most intrusive.
public enum InputRoute: String, Sendable, Comparable {
    /// An accessibility action or attribute write: no event, no focus change.
    case ax
    /// Events posted to the app's process only (CGEventPostToPid): the app stays where it is.
    case pid
    /// The app is brought to the front for a moment and global events are posted; the previous app comes back.
    case foreground

    static let order: [InputRoute] = [.ax, .pid, .foreground]
    public static func < (a: InputRoute, b: InputRoute) -> Bool { order.firstIndex(of: a)! < order.firstIndex(of: b)! }

    /// Whether this route may run under the lock policy and the screen state.
    public func allowed(locked: Bool, policy: LockPolicy) -> Bool {
        guard locked else { return true }
        switch policy {
        case .stop: return false
        case .background: return self != .foreground
        }
    }
}

/// Secret-looking text never typed by the agent: it hands the keyboard to the person instead.
public enum SecretText {
    /// AX roles that hold a password.
    public static func isSecureRole(_ role: String?, subrole: String?) -> Bool {
        role == "AXSecureTextField" || subrole == "AXSecureTextField"
    }
}

/// Which way a text is typed into a field is decided by the field it goes into, not by whether the text is marked
/// `secret`. The mark only says the text may go into a password field (SecureTyping); a text she wrote in the chat
/// (her e-mail, her name) is marked too, and into an ordinary field of a page it must still be typed as a person types
/// it: written through accessibility, WebKit shows it in the field while the page's own scripts see it empty, and the
/// agent is told it worked.
public enum TypingRoute {
    /// An ordinary field: no password field, and no secret pinned to a page's password field (`pageOrigin`).
    /// Only those are typed key by key on the page or through the background driver.
    public static func ordinaryField(secureField: Bool, pinnedToPage: Bool) -> Bool { !secureField && !pinnedToPage }
}
