// FaroNoticeShared.swift — what the app and its notification service extension both need to put one of Faro's
// notices on the lock screen exactly as the web view does (ui/src/api/notifications.ts): the same identifiers, the
// same `extra.faro` tap, the same question buttons. Compiled into both targets (App, FaroNoticesService).

import CoreGraphics
import CryptoKit
import Foundation
import Security
import UserNotifications

/// A notice as the Mac hands it to a lock screen (server/src/services/push.ts LockItem): lock-screen-safe text only.
struct FaroLockItem: Decodable {
    struct Option: Decodable {
        let id: String
        let label: String
    }
    struct Ask: Decodable {
        let id: String
        let options: [Option]
        let replyPolicy: String?
        /// The words of its own buttons in Faro's language (server push.ts AskWords); Spanish when an older Mac sends none.
        let words: Words?
    }
    struct Words: Decodable {
        let later: String?
        let write: String?
        let send: String?
        let placeholder: String?
        let hidden: String?
    }
    let id: String
    let kind: String
    let title: String
    let body: String
    let level: String
    let thread: String?
    /// The tap the web view reads from `extra.faro` (noticeId, approvalId, askId, target).
    let tap: [String: FaroJSON]
    let ask: Ask?
}

/// What a sealed push carries once opened (server push.ts seal): the notice, and the badge to show.
struct FaroSealedPayload: Decodable {
    let clear: [String]?
    let item: FaroLockItem?
    let badge: Int?
}

/// What /api/push/fetch answers a background refresh (server/src/services/push.ts sync()). A shape the server changes
/// and this does not decode loses every notice of that refresh, so it lives here, where a test decodes the server's own
/// answer (Tests/FaroNoticeSharedTests, server/test/avisos-fuera.test.ts).
struct FetchAnswer: Decodable {
    struct Upcoming: Decodable {
        let key: String
        let kind: String
        let at: String
        let title: String
        let body: String
        let target: [String: FaroJSON]
    }
    let notices: [FaroLockItem]
    let clear: [String]
    let badge: Int
    let upcoming: [Upcoming]?
}

/// Any JSON value, kept to hand to the web view untouched.
enum FaroJSON: Codable {
    case string(String), number(Double), bool(Bool), object([String: FaroJSON]), array([FaroJSON]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([String: FaroJSON].self) { self = .object(v) }
        else { self = .array(try c.decode([FaroJSON].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }

    var any: Any {
        switch self {
        case .string(let v): return v
        case .number(let v): return v
        case .bool(let v): return v
        case .object(let v): return v.mapValues { $0.any }
        case .array(let v): return v.map { $0.any }
        case .null: return NSNull()
        }
    }

    var string: String? {
        if case .string(let v) = self { return v }
        return nil
    }
}

enum FaroNotice {
    /// The web view's numericId (FNV-1a over UTF-16, halved): the same notice gets the same identifier on any path,
    /// so a second post replaces instead of repeating, and removing it by id works from either side.
    static func numericId(_ key: String) -> Int {
        var h: UInt32 = 2_166_136_261
        for u in key.utf16 { h = (h ^ UInt32(u)) &* 16_777_619 }
        let r = Int(h >> 1)
        return r == 0 ? 1 : r
    }

    static func categoryId(_ askId: String) -> String { "faro-ask-\(askId)" }

    /// «Borrar», «Cancelar la suscripción», «Delete»…: iOS draws them in red (ui iosAskActions, the same verbs).
    private static let destructive = try? NSRegularExpression(pattern: "^(borra|elimina|cancela|bloquea|quita|desactiva|denuncia|delete|erase|remove|cancel|block|turn off|disable|report)", options: [.caseInsensitive])

    /// A question's buttons, exactly as the web view registers them (ui iosAskActions): up to three options, «Más
    /// tarde», and her own words when there is room. A private question (`choice_only`) has only its options, up to
    /// four, and each asks for the phone to be unlocked and opens the app, so nobody answers it from a lock screen;
    /// no other button asks to unlock first.
    static func category(for ask: FaroLockItem.Ask) -> UNNotificationCategory {
        let privateAsk = ask.replyPolicy == "choice_only"
        var actions: [UNNotificationAction] = ask.options.filter { $0.id != "later" }.prefix(privateAsk ? 4 : 3).map { o in
            let title = String(o.label.prefix(32))
            let red = destructive?.firstMatch(in: o.label, range: NSRange(o.label.startIndex..., in: o.label)) != nil
            var options: UNNotificationActionOptions = red ? [.destructive] : []
            if privateAsk { options.formUnion([.authenticationRequired, .foreground]) }
            return UNNotificationAction(identifier: "opt:\(o.id)", title: title, options: options)
        }
        if ask.replyPolicy != "choice_only" {
            actions.append(UNNotificationAction(identifier: "later", title: ask.words?.later ?? "Más tarde", options: []))
        }
        if ask.replyPolicy != "choice_only" && actions.count < 4 {
            actions.append(UNTextInputNotificationAction(identifier: "text", title: ask.words?.write ?? "Escríbeme…", options: [], textInputButtonTitle: ask.words?.send ?? "Responder", textInputPlaceholder: ask.words?.placeholder ?? "Tu respuesta"))
        }
        return UNNotificationCategory(identifier: categoryId(ask.id), actions: actions, intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: ask.words?.hidden ?? "Una pregunta de Faro", options: [.customDismissAction])
    }

    /// Adds a question's category to the ones already registered (iOS replaces the whole set on every call).
    static func register(_ ask: FaroLockItem.Ask) async {
        await FaroNoticeCategories.shared.register([category(for: ask)])
    }

    /// The web view has already chosen and localized these actions (including Cofre's review-only button).
    static func category(from type: [String: Any]) -> UNNotificationCategory? {
        guard let id = type["id"] as? String, let raw = type["actions"] as? [[String: Any]] else { return nil }
        let actions: [UNNotificationAction] = raw.compactMap { action in
            guard let id = action["id"] as? String, let title = action["title"] as? String else { return nil }
            var options: UNNotificationActionOptions = []
            if action["foreground"] as? Bool == true { options.insert(.foreground) }
            if action["destructive"] as? Bool == true { options.insert(.destructive) }
            if action["requiresAuthentication"] as? Bool == true { options.insert(.authenticationRequired) }
            if action["input"] as? Bool == true {
                return UNTextInputNotificationAction(identifier: id, title: title, options: options,
                    textInputButtonTitle: action["inputButtonTitle"] as? String ?? title,
                    textInputPlaceholder: action["inputPlaceholder"] as? String ?? "")
            }
            return UNNotificationAction(identifier: id, title: title, options: options)
        }
        return UNNotificationCategory(identifier: id, actions: actions, intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: type["iosHiddenPreviewsBodyPlaceholder"] as? String ?? "",
            options: [.customDismissAction])
    }

    /// Fills a notification with a notice: text, sound, thread, buttons and the tap the web view reads.
    static func fill(_ content: UNMutableNotificationContent, with item: FaroLockItem) {
        content.title = item.title
        content.body = item.body
        content.threadIdentifier = item.thread ?? "faro"
        let tap = item.tap.mapValues { $0.any }
        content.userInfo = ["cap_extra": ["faro": tap], "faro_id": item.id]
        switch item.level {
        case "passive":
            content.sound = nil
            content.interruptionLevel = .passive
        case "timeSensitive":
            content.sound = .default
            content.interruptionLevel = .timeSensitive
        default:
            content.sound = .default
            content.interruptionLevel = .active
        }
        if let ask = item.ask { content.categoryIdentifier = categoryId(ask.id) }
    }

    /// The notice id a delivered notification stands for (its own, or `apr:<id>` for an approval).
    static func noticeId(of request: UNNotificationRequest) -> String? {
        if let id = request.content.userInfo["faro_id"] as? String { return id }
        guard let extra = request.content.userInfo["cap_extra"] as? [String: Any], let faro = extra["faro"] as? [String: Any] else { return nil }
        if let n = faro["noticeId"] as? String { return n }
        if let a = faro["approvalId"] as? String { return "apr:\(a)" }
        return nil
    }

    /// The notices behind pushes the extension could not open (the phone was locked after a reboot, or the key rotated
    /// while the push was queued): Apple's generic «Faro · Nuevo aviso» stays, carrying only the sealed `f` and no
    /// notice id. When the key opens it now, its notice id is known, so it can be cleared, replaced or answered like
    /// any other. Returns delivered identifier -> notice id, only for notifications with no plain id of their own.
    static func sealedNotices(_ requests: [UNNotificationRequest], key: Data?) -> [String: String] {
        guard let key else { return [:] }
        var out: [String: String] = [:]
        for r in requests where noticeId(of: r) == nil {
            guard let sealed = r.content.userInfo["f"] as? String,
                  let data = try? open(sealed, key: key),
                  let id = (try? JSONDecoder().decode(FaroSealedPayload.self, from: data))?.item?.id else { continue }
            out[r.identifier] = id
        }
        return out
    }

    /// Removes what is no longer live from the lock screen: by identifier (posted here or by the web view) and by
    /// the notice it carries (posted by a push, whose identifier Apple chose).
    static func clear(_ ids: [String]) async {
        guard !ids.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        let wanted = Set(ids)
        let numeric = Set(ids.map { String(numericId($0)) })
        let delivered = await center.deliveredNotifications()
        let sealed = sealedNotices(delivered.map(\.request), key: FaroNoticeKeychain.read("key"))
        let gone = delivered.filter { n in numeric.contains(n.request.identifier) || (noticeId(of: n.request) ?? sealed[n.request.identifier]).map { wanted.contains($0) } == true }.map { $0.request.identifier }
        center.removeDeliveredNotifications(withIdentifiers: Array(Set(gone).union(numeric)))
        // A reminder's stand-in still scheduled («sched:…»): its real notice came, so it does not ring again.
        center.removePendingNotificationRequests(withIdentifiers: Array(numeric))
    }

    /// Whether this notice is already on the lock screen, or was shown there before (she may have dismissed it): the
    /// ledger says it was shown, `delivered` ids say it is still there, and a local post with its numeric identifier
    /// would only replace it. Used before posting what the Mac offers again.
    static func alreadyShown(_ id: String, ledger: FaroShownLedger, delivered: Set<String>, identifiers: Set<String>) -> Bool {
        ledger.contains(id) || delivered.contains(id) || identifiers.contains(String(numericId(id)))
    }

    /// The notices this phone showed: its ledgers, and what its lock screen holds now. The app confirms them to the Mac.
    static func shownIds(limit: Int = 100) async -> [String] {
        let onScreen = await UNUserNotificationCenter.current().deliveredNotifications().compactMap { noticeId(of: $0.request) }
        var seen = Set<String>()
        return (FaroShown.all().ids + onScreen).filter { seen.insert($0).inserted }.suffix(limit).map { $0 }
    }

    /// Removes a notice's copies from the lock screen (a push arriving after the app already posted the same notice
    /// replaces it instead of showing it twice). Returns whether there was one.
    @discardableResult
    static func removeDelivered(noticeId id: String, keeping requestID: String) async -> Bool {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications().map(\.request)
        let copies = supersededRequests(delivered, noticeID: id, keeping: requestID, key: FaroNoticeKeychain.read("key"))
        guard !copies.isEmpty else { return false }
        center.removeDeliveredNotifications(withIdentifiers: copies)
        return true
    }

    static func supersededRequests(_ requests: [UNNotificationRequest], noticeID id: String, keeping requestID: String, key: Data?) -> [String] {
        // iOS may already have displayed this request at the extension deadline.
        let older = requests.filter { $0.identifier != requestID }
        let numeric = String(numericId(id))
        let sealed = sealedNotices(older, key: key)
        return older.filter { $0.identifier == numeric || (noticeId(of: $0) ?? sealed[$0.identifier]) == id }.map(\.identifier)
    }

    // MARK: - The sealed payload (AES-256-GCM, server/src/services/push.ts seal)

    static let aad = Data("faro.push.v1".utf8)

    static func open(_ sealed: String, key: Data) throws -> Data {
        guard let raw = Data(base64Encoded: sealed) else { throw CocoaError(.coderReadCorrupt) }
        let box = try AES.GCM.SealedBox(combined: raw)
        return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
    }
}

// MARK: - The keyboard

enum FaroKeyboard {
    /// Whether a keyboard whose end frame (in screen coordinates) is `end` is docked to this app's window: it
    /// touches the window's bottom edge and spans its width, including Split View and Slide Over. A floating keyboard reports
    /// its own small frame (say 320 x 260 inside a 1194 pt screen), which would otherwise lift the composer by that
    /// much, leaving blank room, while the keyboard sits elsewhere and hides nothing.
    static func isDocked(_ end: CGRect, window: CGRect) -> Bool {
        end.intersects(window) && end.minX <= window.minX + 1 && end.maxX >= window.maxX - 1 && end.maxY >= window.maxY - 1
    }
}

// MARK: - What this phone really showed

/// The notices this phone put on its lock screen, by notice id, as its own code recorded them (A114). The Mac only
/// knows that Apple took a push; this is how the phone says which ones it showed. It outlives what she does with a
/// notification: one she dismissed is still here, so it never comes back, and deliveredNotifications() (which only
/// lists what is still on the screen) could not say that. The extension writes one ledger and the app another (each
/// has a single writer), and both read both.
struct FaroShownLedger: Codable, Equatable {
    struct Entry: Codable, Equatable {
        let id: String
        /// Seconds since 1970.
        let at: Double
    }

    /// The most recent this many are kept, and none older than `maxAge` (the Mac keeps its own records 8 days).
    static let keep = 300
    static let maxAge: TimeInterval = 72 * 3600

    var entries: [Entry] = []

    var ids: [String] { entries.map(\.id) }

    func contains(_ id: String) -> Bool { entries.contains { $0.id == id } }

    /// Adds ids (each once, at its first time) and drops what is too old or beyond the most recent `keep`.
    mutating func add(_ new: [String], at now: Date = Date()) {
        let known = Set(entries.map(\.id))
        var seen = known
        for id in new where !id.isEmpty && seen.insert(id).inserted { entries.append(Entry(id: id, at: now.timeIntervalSince1970)) }
        let oldest = now.timeIntervalSince1970 - Self.maxAge
        entries = Array(entries.filter { $0.at >= oldest }.suffix(Self.keep))
    }

    func encoded() -> Data? { try? JSONEncoder().encode(self) }

    /// A ledger that cannot be read counts as empty: it is only ever a record of what was shown.
    static func decode(_ data: Data?) -> FaroShownLedger {
        guard let data, let ledger = try? JSONDecoder().decode(FaroShownLedger.self, from: data) else { return FaroShownLedger() }
        return ledger
    }

    func merged(with other: FaroShownLedger) -> FaroShownLedger {
        var all = self
        all.entries = Array((entries + other.entries).sorted { $0.at < $1.at }.suffix(Self.keep * 2))
        var seen = Set<String>()
        all.entries = all.entries.filter { seen.insert($0.id).inserted }
        return all
    }
}

enum FaroShown {
    /// Only the extension writes this one, and only the app writes the other: two processes never share a write.
    static let extensionAccount = "shown.ext"
    static let appAccount = "shown.app"
    private static let lock = NSLock()

    static func ledger(_ account: String) -> FaroShownLedger { FaroShownLedger.decode(FaroNoticeKeychain.read(account)) }

    /// Everything either side recorded.
    static func all() -> FaroShownLedger { ledger(extensionAccount).merged(with: ledger(appAccount)) }

    /// Records that these notices were put on the lock screen, in this side's own ledger.
    static func record(_ ids: [String], account: String, now: Date = Date()) {
        guard !ids.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        var mine = ledger(account)
        mine.add(ids, at: now)
        if let data = mine.encoded() { FaroNoticeKeychain.replace(data, account) }
    }
}

/// The notice ids the web view has live, which it says as it handles them (a line in the window, a mark as seen): a
/// pushed notice that arrives while Faro is in front is hidden only if the web view already has it (its own line says
/// it). With the socket down it never will, and the push is shown instead (A114).
final class FaroHandled: @unchecked Sendable {
    static let shared = FaroHandled()
    private let lock = NSLock()
    private var ids: [String] = []

    func add(_ new: [String]) {
        lock.lock()
        defer { lock.unlock() }
        for id in new where !id.isEmpty && !ids.contains(id) { ids.append(id) }
        if ids.count > 300 { ids.removeFirst(ids.count - 300) }
    }

    func contains(_ id: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return ids.contains(id)
    }

    /// Whether the web view has this notice, waiting up to `timeout` for it (its own event may be a moment behind the push).
    func wait(for id: String, timeout: TimeInterval) async -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while !contains(id) {
            if Date() >= end { return false }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return true
    }
}

/// iOS replaces its entire category set. Each category has its own durable record shared by the app and
/// extension, so concurrent processes never overwrite one another's records. After replacing iOS's set we
/// reread the records and verify the result: a writer with an older snapshot repairs anything it just displaced.
/// The closures also let tests run two independent registries against a fake shared store, without the Keychain.
actor FaroNoticeCategories {
    static let shared = FaroNoticeCategories(
        save: FaroCategoryStore.save, stored: FaroCategoryStore.all,
        read: { await UNUserNotificationCenter.current().notificationCategories() },
        write: { UNUserNotificationCenter.current().setNotificationCategories($0) })

    private let save: (UNNotificationCategory) -> Void
    private let stored: () -> [UNNotificationCategory]
    private let read: () async -> Set<UNNotificationCategory>
    private let write: (Set<UNNotificationCategory>) async -> Void
    private var tail: Task<Void, Never>?

    init(save: @escaping (UNNotificationCategory) -> Void, stored: @escaping () -> [UNNotificationCategory],
         read: @escaping () async -> Set<UNNotificationCategory>, write: @escaping (Set<UNNotificationCategory>) async -> Void) {
        self.save = save; self.stored = stored; self.read = read; self.write = write
    }

    func register(_ categories: [UNNotificationCategory], verificationWindow: TimeInterval = 2) async {
        let previous = tail
        let task = Task {
            await previous?.value
            categories.forEach(save)
            var desired = Self.merged(Array(await read()), categories, stored())
            var deadline = Date().addingTimeInterval(verificationWindow)
            while !Task.isCancelled {
                let sent = desired
                await write(sent)
                let actual = await read()
                // Persisted records win by identifier, including a newer version of the same question.
                desired = Self.merged(Array(actual), Array(desired), stored())
                if desired.isSubset(of: actual) { return }
                // New records require another merge. If iOS itself will not retain an unchanged set, do not
                // leave an extension task alive forever: the durable records are retried on the next registration.
                if desired != sent { deadline = Date().addingTimeInterval(verificationWindow) }
                else if Date() >= deadline { return }
                try? await Task.sleep(nanoseconds: 10_000_000)
            }
        }
        tail = task
        await task.value
    }

    private static func merged(_ groups: [UNNotificationCategory]...) -> Set<UNNotificationCategory> {
        var byId: [String: UNNotificationCategory] = [:]
        for group in groups { for category in group { byId[category.identifier] = category } }
        return Set(byId.values)
    }
}

/// One item per category, in the existing shared Keychain group. Add/update are atomic; there is no shared
/// array to read-modify-write and no delete/add gap. Category labels are already safe for the lock screen.
private enum FaroCategoryStore {
    private static let maxCategories = 32

    private static func query(_ id: String? = nil) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "faro.notices.categories", kSecUseDataProtectionKeychain as String: true]
        if let id { q[kSecAttrAccount as String] = id }
        if let group = FaroNoticeKeychain.group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func save(_ category: UNNotificationCategory) {
        guard let data = try? NSKeyedArchiver.archivedData(withRootObject: category, requiringSecureCoding: true) else { return }
        var q = query(category.identifier)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        if SecItemAdd(q as CFDictionary, nil) == errSecDuplicateItem {
            SecItemUpdate(query(category.identifier) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        }
        prune(keeping: category.identifier)
    }

    /// Keeps only the 32 most recently updated categories so the Notification Service Extension stays well below its 24 MB memory limit.
    private static func prune(keeping currentId: String) {
        var q = query()
        q[kSecReturnAttributes as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess,
              let items = out as? [[String: Any]],
              items.count > maxCategories else { return }
        let sorted = items.compactMap { item -> (String, Date)? in
            guard let id = item[kSecAttrAccount as String] as? String else { return nil }
            let mod = (item[kSecAttrModificationDate as String] as? Date) ?? .distantPast
            return (id, mod)
        }.sorted { $0.1 > $1.1 }
        for (id, _) in sorted.dropFirst(maxCategories) where id != currentId {
            SecItemDelete(query(id) as CFDictionary)
        }
    }

    static func all() -> [UNNotificationCategory] {
        var q = query()
        q[kSecReturnAttributes as String] = true
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let items = out as? [[String: Any]] else { return [] }
        let recent = items.sorted {
            let a = ($0[kSecAttrModificationDate as String] as? Date) ?? .distantPast
            let b = ($1[kSecAttrModificationDate as String] as? Date) ?? .distantPast
            return a > b
        }.prefix(maxCategories)
        return recent.compactMap { item in
            guard let data = item[kSecValueData as String] as? Data else { return nil }
            return try? NSKeyedUnarchiver.unarchivedObject(ofClass: UNNotificationCategory.self, from: data)
        }
    }
}

/// A silent APNs registration must release its callers too. An individual deadline only expires its own
/// waiter; a late APNs callback can still supply the token to newer callers and be saved by FaroPush.
final class FaroPushRegistration {
    enum Failure: Error { case timedOut }
    typealias Completion = (Result<String, Error>) -> Void
    private let lock = NSLock()
    private var waiting: [UUID: Completion] = [:]

    @discardableResult
    func add(_ done: @escaping Completion) -> UUID {
        let id = UUID()
        lock.lock(); waiting[id] = done; lock.unlock()
        return id
    }

    func timeout(_ id: UUID) {
        lock.lock(); let done = waiting.removeValue(forKey: id); lock.unlock()
        done?(.failure(Failure.timedOut))
    }

    func finish(_ result: Result<String, Error>) {
        lock.lock(); let callbacks = Array(waiting.values); waiting.removeAll(); lock.unlock()
        callbacks.forEach { $0(result) }
    }
}

/// Faro's notice keys in the Keychain, readable after the first unlock (a refresh or a push may come while the
/// iPhone is locked), never migrated to another device. With push on, they live in a group the extension shares.
enum FaroNoticeKeychain {
    static let service = "faro.notices"

    /// The shared group, only in builds with push (Info.plist FaroKeychainGroup; empty in the free build).
    static var group: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "FaroKeychainGroup") as? String, !g.isEmpty, !g.contains("$(") else { return nil }
        return g
    }

    private static func query(_ account: String) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func read(_ account: String) -> Data? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    @discardableResult
    static func write(_ data: Data, _ account: String) -> Bool {
        // Atomic update-first avoids a delete/add window where the Notification Service Extension reads a missing key.
        let updateStatus = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if updateStatus == errSecSuccess { return true }
        if updateStatus != errSecItemNotFound { return false }
        var q = query(account)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(q as CFDictionary, nil)
        if addStatus == errSecDuplicateItem {
            return SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecSuccess
        }
        return addStatus == errSecSuccess
    }

    /// Updates in place, so a reader in the other process never finds it missing between a delete and an add.
    @discardableResult
    static func replace(_ data: Data, _ account: String) -> Bool {
        let status = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        return status == errSecSuccess ? true : status == errSecItemNotFound ? write(data, account) : false
    }

    static func delete(_ account: String) {
        SecItemDelete(query(account) as CFDictionary)
    }
}

/// Only the containing app reads StoreKit transactions. The extension may open a sealed push until the stored cutoff.
enum FaroNoticeAccess {
    private static let key = "store-access-until"

    static func save(until date: Date) {
        let data = Data(String(date.timeIntervalSince1970).utf8)
        if FaroNoticeKeychain.read(key) != data { FaroNoticeKeychain.write(data, key) }
    }

    static var permitsDelivery: Bool {
        let channel = Bundle.main.object(forInfoDictionaryKey: "FaroDistribution") as? String
        if channel == "github" { return true }
        guard channel == "app-store", let data = FaroNoticeKeychain.read(key),
              let seconds = Double(String(decoding: data, as: UTF8.self)) else { return false }
        return Date().timeIntervalSince1970 < seconds
    }
}

/// What a question's lock-screen button answers (the app sends it natively: App/FaroNotices.swift FaroLockAnswer).
enum FaroLockChoice {
    /// Whether the Mac's refusal of a lock-screen answer says the question is not open any more (closed, answered
    /// elsewhere, gone): nothing is left to answer, so she is told so, as the web view does (ui api/asks.ts), and not
    /// that the answer failed. Any other status or a thrown network error is a failure she can retry.
    static func isQuestionGone(status: Int) -> Bool { [404, 409, 410].contains(status) }

    /// The answer body for a button of a question's notification, or nil for a tap on the notification itself, a
    /// button a private question does not have, or an empty text.
    static func choice(action: String, userInfo: [AnyHashable: Any], userText: String?) -> (askId: String, body: [String: Any])? {
        guard let extra = userInfo["cap_extra"] as? [String: Any],
              let faro = extra["faro"] as? [String: Any], let askId = faro["askId"] as? String else { return nil }
        if faro["replyPolicy"] as? String == "choice_only", action == "text" || action == "later" { return nil }
        if action.hasPrefix("opt:") { return (askId, ["askId": askId, "option": String(action.dropFirst(4))]) }
        if action == "later" { return (askId, ["askId": askId, "later": true]) }
        if action == "text", let text = userText?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            return (askId, ["askId": askId, "text": String(text.prefix(2000))])
        }
        return nil
    }
}
