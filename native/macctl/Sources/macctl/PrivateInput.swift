import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import MacCtlCore

/// What only she may see in an app: the fields she typed into from the live view, and the password fields Faro wrote
/// a secret into for her (her Cofre's password for a site or an app, a password she gave). Retain references and
/// rectangles, never the text. Agent AX reads omit those fields, agent screenshots of that app are refused and its
/// windows are never shown to the Cua Driver; Live.capture deliberately bypasses all of it.
///
/// How long it lasts:
///  - what she typed: its field for the life of the app, its window until it closes;
///  - a secret Faro wrote: until it can no longer be on screen (SecretMark, `settle`). That is when its field is gone
///    from the app; but a field put exactly where it stood, in the same document, takes its place and its mark (a
///    page or an app shows a password by swapping its field for a plain one), until that one is gone too. The window
///    is private while a secret is in it, not for as long as it stays open: a browser's outlives every page, and
///    would be closed to the agent after each sign-in.
/// A helper that restarts has lost its field references: the windows it finds in the file stay private (quarantined)
/// until they close or, for a secret written on a page, until the window shows no page of that address.
final class PrivateInput: @unchecked Sendable {
    static let shared = PrivateInput()
    private struct ProcessMark: Hashable {
        let pid: pid_t
        let launched: Date?
    }
    private struct Mark {
        let revision = UUID()
        let element: AXUIElement
        let pid: pid_t
        let launched: Date?
        /// Where it stands on screen, as last seen.
        let frame: CGRect?
        /// Set for a secret Faro wrote; nil for her own typing.
        let secret: Written?
    }
    /// Where a secret Faro wrote is: its window (as the window server and as the app name it) and, for a field on a
    /// web page, the tab's document and its address.
    private struct Written {
        let window: UInt32
        let axWindow: AXUIElement?
        let document: AXUIElement?
        let page: String
    }
    private let lock = NSLock()
    private var marks: [ElementKey: Mark] = [:]
    private struct ProtectedWindow: Codable {
        let pid: Int32
        let window: UInt32
        let launched: Double
        let origin: String
        /// Nil for her typing (private until the window closes). For a secret Faro wrote, the digest of its page's
        /// address, empty when the field is on no page: what a restarted helper lifts the quarantine by.
        var page: String?
    }
    private let instance = UUID().uuidString
    private let path: URL
    private var protected: [ProtectedWindow] = []
    private var unreadable = false

    private init() {
        let env = ProcessInfo.processInfo.environment
        let directory = env["FARO_DATA_DIR"] ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/Faro")
        path = URL(fileURLWithPath: env["MACCTL_PRIVATE_STATE_PATH"] ?? (directory as NSString).appendingPathComponent("native-private-windows.json"))
        if FileManager.default.fileExists(atPath: path.path) {
            if let data = try? Data(contentsOf: path), let saved = try? JSONDecoder().decode([ProtectedWindow].self, from: data) { protected = saved }
            else { unreadable = true }
        }
    }
    private func liveWindows() -> [ProtectedWindow] {
        let windows = Windows.all()
        return protected.filter { entry in
            NSRunningApplication(processIdentifier: entry.pid)?.launchDate?.timeIntervalSince1970 == entry.launched && windows.contains { $0.id == entry.window && $0.pid == entry.pid }
        }
    }
    private func save() throws {
        try FileManager.default.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(protected).write(to: path, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path.path)
    }
    /// Window IDs currently marked as holding private input (for redacting titles in diagnostics).
    func protectedWindowIds() -> Set<UInt32> {
        lock.lock(); defer { lock.unlock() }
        return Set(liveWindows().map(\.window))
    }

    /// On a helper restart its field references are gone. Keep the surviving window private until it closes.
    func quarantined(_ pid: pid_t) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return unreadable || liveWindows().contains { $0.pid == pid && $0.origin != instance }
    }

    /// Refuse agent images while a private window survives. AX fields can move or be copied by an app
    /// between capture and masking; a rectangle observed afterwards cannot prove the pixels were public.
    func requirePublicCapture(pid: pid_t? = nil) throws {
        lock.lock(); defer { lock.unlock() }
        if unreadable || liveWindows().contains(where: { pid == nil || $0.pid == pid }) {
            throw MacCtlError(ErrorCode.privateCapture, "A window of this app holds private input (what the person typed, or a secret Faro wrote for her); read it as text, without a screenshot")
        }
    }

    func markFocused(pid: pid_t, required: Bool) throws {
        let app = AXH.appElement(pid)
        let el = AXH.element(AXH.get(app, kAXFocusedUIElementAttribute))
        let role = el.flatMap { AXH.string(AXH.get($0, kAXRoleAttribute)) } ?? ""
        guard required || ["AXTextField", "AXTextArea", "AXSecureTextField", "AXComboBox"].contains(role) else { return }
        let target = el ?? app
        lock.lock(); defer { lock.unlock() }
        guard !unreadable, let window = Windows.frontWindow(pid: pid), let launched = NSRunningApplication(processIdentifier: pid)?.launchDate else {
            throw MacCtlError(ErrorCode.secureField, "Cannot preserve private input across a restart")
        }
        // Her typing keeps the window until it closes, whatever a secret of Faro's had it for.
        protected = liveWindows().filter { !($0.pid == pid && $0.window == window.id && $0.page != nil) }
        if !protected.contains(where: { $0.pid == pid && $0.window == window.id }) {
            protected.append(ProtectedWindow(pid: pid, window: window.id, launched: launched.timeIntervalSince1970, origin: instance))
        }
        try save()
        marks[ElementKey(el: target)] = Mark(element: target, pid: pid, launched: NSRunningApplication(processIdentifier: pid)?.launchDate, frame: AXH.frame(target), secret: nil)
    }

    /// A page's address as it is compared and kept on disk: a digest of it, never the address.
    private static func digest(_ url: String?) -> String {
        SHA256.hash(data: Data((url ?? "").utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Whether the app still has an element: it does, it says it no longer exists, or it does not answer for it (a
    /// page's elements live in a process of their own, which a browser ends when the tab goes to another site).
    private enum Reach { case there, gone, silent }
    private static func reach(_ el: AXUIElement) -> Reach {
        var role: CFTypeRef?
        switch AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &role) {
        case .success: return .there
        case .invalidUIElement: return .gone
        default: return .silent
        }
    }

    /// The document a secret was written on, as it is now. One that does not answer is judged by its window, which
    /// the browser itself answers for: still that document while the window shows a page of that address (or shows
    /// none that can be read), gone once it shows only others.
    private static func document(of written: Written) -> SecretMark.Document {
        guard let document = written.document else { return .none }
        switch reach(document) {
        case .there: return digest(Pages.url(document)) == written.page ? .same : .moved
        case .gone: return .gone
        case .silent:
            let shown = written.axWindow.map { Pages.top(of: $0) } ?? []
            return shown.isEmpty || shown.contains { digest(Pages.url($0)) == written.page } ? .same : .gone
        }
    }

    /// The field put where a secret's field stood, now that it is gone: what is at the middle of its place (or holds
    /// it: a field's text is an element of its own) takes text and has its frame.
    @MainActor
    private static func heir(of mark: Mark) -> AXUIElement? {
        guard let place = mark.frame, place.width > 0, place.height > 0 else { return nil }
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXH.appElement(mark.pid), Float(place.midX), Float(place.midY), &hit) == .success else { return nil }
        var node = hit
        for _ in 0..<3 {
            guard let el = node else { break }
            if Act.textRoles.contains(AXH.string(AXH.get(el, kAXRoleAttribute)) ?? ""), let frame = AXH.frame(el),
               abs(frame.minX - place.minX) < 4, abs(frame.minY - place.minY) < 4, abs(frame.width - place.width) < 4, abs(frame.height - place.height) < 4 {
                return el
            }
            node = AXH.element(AXH.get(el, kAXParentAttribute))
        }
        return nil
    }

    /// Faro is about to write a secret into the password field `field`: from now on that field is not read and its
    /// app is not pictured. Before the write, so that the secret is never there unmarked; it throws, and nothing is
    /// written, when the mark could not be kept across a restart.
    func markSecret(_ field: AXUIElement, pid: pid_t) throws {
        let axWindow = AXH.element(AXH.get(field, kAXWindowAttribute))
        let bounds = axWindow.flatMap(AXH.frame)
        let own = bounds.flatMap { b in Windows.all().first { $0.pid == pid && $0.layer == 0 && abs($0.bounds.minX - b.minX) < 2 && abs($0.bounds.minY - b.minY) < 2 && abs($0.bounds.width - b.width) < 2 && abs($0.bounds.height - b.height) < 2 } }
        let document = Pages.around(field)?.last
        let page = document.map { Self.digest(Pages.url($0)) } ?? ""
        lock.lock(); defer { lock.unlock() }
        guard !unreadable, let window = own ?? Windows.frontWindow(pid: pid), let launched = NSRunningApplication(processIdentifier: pid)?.launchDate else {
            throw MacCtlError(ErrorCode.actionFailed, "Cannot keep that password field private across a restart of the helper; nothing was written")
        }
        protected = liveWindows()
        if !protected.contains(where: { $0.pid == pid && $0.window == window.id }) {
            protected.append(ProtectedWindow(pid: pid, window: window.id, launched: launched.timeIntervalSince1970, origin: instance, page: page))
        }
        try save()
        marks[ElementKey(el: field)] = Mark(element: field, pid: pid, launched: launched, frame: AXH.frame(field), secret: Written(window: window.id, axWindow: axWindow, document: document, page: page))
    }

    /// Lifts what no longer needs keeping, once per request and before anything is read (Serve.dispatch): a secret
    /// Faro wrote whose field is gone (SecretMark), handing its mark to the field put in its place when there is
    /// one; the window it had private when no secret is left in it; and, of the windows an earlier helper left
    /// quarantined for a secret on a page, those that show no page of that address any more.
    @MainActor
    func settle() {
        // Snapshot before AX requests; contains() now only looks up the settled dictionary while crawling.
        let snapshot = current()
        let live = PrivateScope.live(Array(snapshot), process: { ProcessMark(pid: $0.value.pid, launched: $0.value.launched) }, alive: { process in
            guard let app = NSRunningApplication(processIdentifier: process.pid) else { return false }
            return !app.isTerminated && app.launchDate == process.launched
        }, gone: { $0.value.secret == nil && Self.reach($0.value.element) == .gone })
        let retained = Set(live.map(\.key))
        lock.lock()
        // Keep any mark added since the snapshot; it belongs to input that just arrived.
        marks = marks.filter { snapshot[$0.key]?.revision != $0.value.revision || retained.contains($0.key) }
        let secrets = marks.filter { $0.value.secret != nil }
        let inherited = liveWindows().filter { $0.origin != instance && $0.page?.isEmpty == false }
        lock.unlock()
        if secrets.isEmpty, inherited.isEmpty { return }
        // Accessibility is asked outside the lock: an app that answers late must not hold up a capture check.
        var lifted: [ElementKey] = []
        var kept: [ElementKey: Mark] = [:]
        for (key, mark) in secrets {
            guard let written = mark.secret else { continue }
            let field = Self.reach(mark.element)
            if field == .there {
                kept[key] = Mark(element: mark.element, pid: mark.pid, launched: mark.launched, frame: AXH.frame(mark.element) ?? mark.frame, secret: written)
                continue
            }
            let document = Self.document(of: written)
            // A field that does not answer is gone only with its document: an app slow to answer still has it.
            if field == .silent, document == .same || document == .none { continue }
            lifted.append(key)
            let heir = Self.heir(of: mark)
            if !SecretMark.lifted(fieldGone: true, document: document, replaced: heir != nil), let heir {
                kept[ElementKey(el: heir)] = Mark(element: heir, pid: mark.pid, launched: mark.launched, frame: AXH.frame(heir) ?? mark.frame, secret: written)
            }
        }
        let left = inherited.filter { entry in
            guard let bounds = Windows.all().first(where: { $0.id == entry.window && $0.pid == entry.pid })?.bounds,
                  let window = AXH.elements(AXH.get(AXH.appElement(entry.pid), kAXWindowsAttribute)).first(where: { AXH.frame($0) == bounds }) else { return false }
            let shown = Pages.top(of: window)
            return !shown.isEmpty && !shown.contains { Self.digest(Pages.url($0)) == entry.page }
        }
        lock.lock(); defer { lock.unlock() }
        for key in lifted { marks.removeValue(forKey: key) }
        for (key, mark) in kept { marks[key] = mark }
        let before = protected.count
        protected = liveWindows().filter { entry in
            guard entry.page != nil else { return true }
            if entry.origin != instance { return !left.contains { $0.pid == entry.pid && $0.window == entry.window } }
            return marks.values.contains { $0.pid == entry.pid && $0.secret?.window == entry.window }
        }
        if protected.count != before { try? save() }
    }

    private func current() -> [ElementKey: Mark] {
        lock.lock(); defer { lock.unlock() }
        return marks
    }

    /// Whether an element is private: marked, or inside something marked (the text a field draws is an element of
    /// its own, which a hit test or an old reference reaches without passing through the field). `itself`: its
    /// ancestors were already read and found open (a crawl coming down from them), so only the element is looked up.
    func contains(_ element: AXUIElement, itself: Bool = false) -> Bool {
        let kept = current()
        if kept.isEmpty { return false }
        return Self.under(element, kept, itself: itself)
    }

    private static func under(_ element: AXUIElement, _ kept: [ElementKey: Mark], itself: Bool) -> Bool {
        PrivateScope.covered(element, marked: { kept[ElementKey(el: $0)] != nil }, parent: { AXH.element(AXH.get($0, kAXParentAttribute)) }, itself: itself)
    }

    /// The marks of secrets Faro wrote (their fields, or the heirs of them), of one app or of all. Her own typing is
    /// not among them: copying, cutting or searching what she typed is not held back.
    private func secrets(pid: pid_t? = nil) -> [ElementKey: Mark] {
        current().filter { $0.value.secret != nil && (pid == nil || $0.value.pid == pid) }
    }

    func anySecret(pid: pid_t) -> Bool { !secrets(pid: pid).isEmpty }

    /// Whether an element is a field holding a secret Faro wrote, or inside one (as contains looks).
    func inSecret(_ element: AXUIElement) -> Bool {
        let kept = secrets()
        return !kept.isEmpty && Self.under(element, kept, itself: false)
    }

    /// Whether the app's keys, and its Copy and Cut, go to a field holding a secret Faro wrote: `focus` (the app's
    /// focused element) is in one. When the app names no focus, or names a menu (one open over the field), the field
    /// itself says whether it holds it, counted only in the window Copy acts on: the one a context menu `item` opened
    /// over, else the app's focused or main window (a field keeps its focus in a window that has lost it, and Copy then
    /// takes another window's text).
    func secretFocused(pid: pid_t, focus: AXUIElement?, item: AXUIElement? = nil) -> Bool {
        let kept = secrets(pid: pid)
        if kept.isEmpty { return false }
        return PrivateScope.secretFocused(
            secrets: Array(kept.values),
            focus: focus.map { (inSecret: Self.under($0, kept, itself: false), isMenu: Self.menuRoles.contains(AXH.string(AXH.get($0, kAXRoleAttribute)) ?? "")) },
            hasFocus: { AXH.bool(AXH.get($0.element, kAXFocusedAttribute)) == true },
            window: { $0.secret?.axWindow ?? AXH.element(AXH.get($0.element, kAXWindowAttribute)) },
            target: { Self.copyTarget(pid: pid, item: item) }
        )
    }
    private static let menuRoles: Set<String> = ["AXMenu", "AXMenuItem", "AXMenuBar", "AXMenuBarItem"]

    /// Which windows Copy and Cut act on: a context menu's items on the window it opened over (browsers copy from the
    /// page it was shown for), the menu bar's and the keys on the app's focused or main window. Nil when it names
    /// neither.
    private static func copyTarget(pid: pid_t, item: AXUIElement?) -> ((AXUIElement) -> Bool)? {
        if let item, let menu = contextMenu(of: item), let shown = AXH.frame(menu) {
            return { window in AXH.frame(window).map { CopyItem.opensOver($0, menu: shown) } ?? true }
        }
        let app = AXH.appElement(pid)
        let windows = [kAXFocusedWindowAttribute, kAXMainWindowAttribute].compactMap { AXH.element(AXH.get(app, $0)) }
        if windows.isEmpty { return nil }
        return { window in
            windows.contains { CFEqual($0, window) || AXH.frame($0).map { $0 == AXH.frame(window) } == true }
        }
    }

    /// The context menu a menu item is in (its outermost menu, a submenu's too); nil for one in the menu bar.
    private static func contextMenu(of item: AXUIElement) -> AXUIElement? {
        var node: AXUIElement? = item
        var outermost: AXUIElement?
        for _ in 0..<12 {
            guard let el = node else { break }
            switch AXH.string(AXH.get(el, kAXRoleAttribute)) {
            case "AXMenuBar", "AXMenuBarItem": return nil
            case "AXMenu": outermost = el
            case "AXMenuItem": break
            default: return outermost
            }
            node = AXH.element(AXH.get(el, kAXParentAttribute))
        }
        return outermost
    }

    func masked(_ image: CGImage, rect: CGRect, pid: pid_t? = nil) throws -> CGImage {
        let kept = current().values.filter { pid == nil || $0.pid == pid }
        lock.lock()
        let uncertain = unreadable
        let quarantine = liveWindows().filter { $0.origin != instance && (pid == nil || $0.pid == pid) }
        lock.unlock()
        let windows = Windows.all()
        let covered = quarantine.map { entry in windows.first { $0.id == entry.window && $0.pid == entry.pid }?.bounds ?? rect }
        let rectangles = uncertain ? [rect] : (kept.map { mark in AXH.frame(mark.element) ?? mark.frame ?? rect } + covered).filter { $0.intersects(rect) }
        if rectangles.isEmpty { return image }
        guard let canvas = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
            throw MacCtlError(ErrorCode.captureFailed, "Cannot redact the private input")
        }
        canvas.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        canvas.setFillColor(CGColor(gray: 0.22, alpha: 1))
        let sx = Double(image.width) / rect.width, sy = Double(image.height) / rect.height
        for area in rectangles {
            let box = area.intersection(rect).insetBy(dx: -3, dy: -3)
            canvas.fill(CGRect(x: (box.minX - rect.minX) * sx, y: Double(image.height) - (box.maxY - rect.minY) * sy, width: box.width * sx, height: box.height * sy))
        }
        guard let masked = canvas.makeImage() else { throw MacCtlError(ErrorCode.captureFailed, "Cannot redact the private input") }
        return masked
    }
}
