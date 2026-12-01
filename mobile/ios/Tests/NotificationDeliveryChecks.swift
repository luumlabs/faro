import Foundation
import UserNotifications

@main
struct NotificationDeliveryChecks {
    static func main() {
        let service = NotificationService()
        let generic = UNMutableNotificationContent()
        generic.title = "Faro"
        let request = UNNotificationRequest(identifier: "current-push", content: generic, trigger: nil)
        var genericCount = 0
        service.didReceive(request) { content in
            precondition(content.title == "Faro")
            genericCount += 1
            service.serviceExtensionTimeWillExpire()
        }
        service.serviceExtensionTimeWillExpire()
        precondition(genericCount == 1)

        var recorded: [String] = []
        let deliveries = PendingNoticeDeliveries { recorded.append($0) }
        var expired: [String] = []
        let first = deliveries.begin(request.content) { expired.append($0.body) }
        let second = deliveries.begin(request.content) { expired.append($0.title) }
        let decrypted = UNMutableNotificationContent()
        decrypted.body = "ready"
        precondition(deliveries.stage(decrypted, noticeID: "first", for: first))
        decrypted.body = "changed later"
        deliveries.expire()
        precondition(!deliveries.stage(decrypted, noticeID: "second", for: second))
        deliveries.finish(first, with: decrypted)
        precondition(expired.sorted() == ["Faro", "ready"] && recorded == ["first"])

        var completed: [String] = []
        let next = deliveries.begin(request.content) { completed.append($0.body) }
        precondition(deliveries.stage(decrypted, noticeID: "next", for: next))
        decrypted.body = "finished"
        deliveries.finish(next, with: decrypted)
        deliveries.expire()
        precondition(completed == ["finished"] && recorded == ["first", "next"])

        // The task and the system deadline can enter on different threads.
        for _ in 0..<250 {
            var calls = 0
            let lock = NSLock()
            let id = deliveries.begin(request.content) { _ in lock.withLock { calls += 1 } }
            DispatchQueue.concurrentPerform(iterations: 2) { index in
                if index == 0 { deliveries.finish(id) } else { deliveries.expire() }
            }
            precondition(calls == 1)
        }

        let tagged = UNMutableNotificationContent()
        tagged.userInfo = ["faro_id": "same"]
        let requests = [
            UNNotificationRequest(identifier: "current-push", content: tagged, trigger: nil),
            UNNotificationRequest(identifier: "earlier-push", content: tagged, trigger: nil),
            UNNotificationRequest(identifier: String(FaroNotice.numericId("same")), content: generic, trigger: nil),
            UNNotificationRequest(identifier: "unrelated", content: generic, trigger: nil)
        ]
        let older = FaroNotice.supersededRequests(requests, noticeID: "same", keeping: "current-push", key: nil)
        precondition(Set(older) == ["earlier-push", String(FaroNotice.numericId("same"))])
        print("Verified extension fallback, deadline snapshots, concurrent callbacks and duplicate removal.")
    }
}
