// NotificationService.swift — FaroNoticesService, the notification service extension (paid account only).
//
// Apple carries «Faro · Nuevo aviso» and a sealed payload (server/src/services/push.ts): the notice itself is
// encrypted with AES-256-GCM under a key only this iPhone and its Mac hold (Keychain, shared with the app through
// the FaroKeychainGroup access group). Here it is opened and put on the lock screen exactly as the app would post
// it: same title and text, the question's buttons, the tap the app reads. If anything fails, the generic line stays.

import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private let deliveries = PendingNoticeDeliveries { FaroShown.record([$0], account: FaroShown.extensionAccount) }

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let delivery = deliveries.begin(request.content, handler: contentHandler)
        guard FaroNoticeAccess.permitsDelivery, let sealed = request.content.userInfo["f"] as? String,
              let key = FaroNoticeKeychain.read("key"),
              let data = try? FaroNotice.open(sealed, key: key),
              let payload = try? JSONDecoder().decode(FaroSealedPayload.self, from: data),
              let item = payload.item else {
            return deliveries.finish(delivery)
        }
        let content = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        FaroNotice.fill(content, with: item)
        if let badge = payload.badge { content.badge = NSNumber(value: max(0, min(badge, 999))) }
        guard deliveries.stage(content, noticeID: item.id, for: delivery) else { return }
        Task {
            if let clear = payload.clear { await FaroNotice.clear(clear) }
            // A question's buttons exist only if its category is registered before the notification is shown.
            if let ask = item.ask { await FaroNotice.register(ask) }
            // The app may have posted this very notice meanwhile (the Mac offered it again): this one takes its place,
            // without a second sound.
            if await FaroNotice.removeDelivered(noticeId: item.id, keeping: request.identifier) {
                content.sound = nil
                content.interruptionLevel = .passive
            }
            deliveries.finish(delivery, with: content)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        deliveries.expire()
    }
}

/// Each request owns its callback. The deadline can arrive while decryption or notification-center work is in progress.
final class PendingNoticeDeliveries {
    private struct Delivery {
        let handler: (UNNotificationContent) -> Void
        var content: UNNotificationContent
        var noticeID: String?
    }

    private let lock = NSLock()
    private var pending: [UUID: Delivery] = [:]
    private let recordShown: (String) -> Void

    init(recordShown: @escaping (String) -> Void) { self.recordShown = recordShown }

    func begin(_ original: UNNotificationContent, handler: @escaping (UNNotificationContent) -> Void) -> UUID {
        let id = UUID()
        lock.withLock { pending[id] = Delivery(handler: handler, content: original) }
        return id
    }

    func stage(_ content: UNMutableNotificationContent, noticeID: String, for id: UUID) -> Bool {
        lock.withLock {
            guard var delivery = pending[id] else { return false }
            // The task may still change the sound. Give the deadline its own immutable snapshot.
            delivery.content = content.copy() as! UNNotificationContent
            delivery.noticeID = noticeID
            pending[id] = delivery
            return true
        }
    }

    func finish(_ id: UUID, with content: UNNotificationContent? = nil) {
        guard let delivery = lock.withLock({ pending.removeValue(forKey: id) }) else { return }
        deliver(delivery, with: content ?? delivery.content)
    }

    func expire() {
        let remaining = lock.withLock {
            let remaining = pending
            pending.removeAll()
            return remaining
        }
        for delivery in remaining.values { deliver(delivery, with: delivery.content) }
    }

    private func deliver(_ delivery: Delivery, with content: UNNotificationContent) {
        if let id = delivery.noticeID { recordShown(id) }
        delivery.handler(content)
    }
}
