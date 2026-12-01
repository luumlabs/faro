import FaroSecureCore
import Network
import StoreKit
import StoreKitTest
import UIKit
import WebKit
import XCTest
@testable import App

// A paired base's identity endpoint. This fixture listens only on the simulator's loopback interface.
private final class TestBase {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "faro.store.test-base")

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { connection in
            connection.start(queue: self.queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) { data, _, _, _ in
                let request = String(decoding: data ?? Data(), as: UTF8.self).lowercased()
                let authenticated = request.hasPrefix("get /api/devices/me ") && request.contains("authorization: bearer test-faro-store\r\n")
                let body = authenticated ? #"{"kind":"device"}"# : "{}"
                let status = authenticated || request.hasPrefix("options /api/devices/me ") ? "200 OK" : "404 Not Found"
                let reply = "HTTP/1.1 \(status)\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: authorization\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
                connection.send(content: Data(reply.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        return try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    self.listener.stateUpdateHandler = nil
                    continuation.resume(returning: self.listener.port!.rawValue)
                case .failed(let error):
                    self.listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel(); listener.newConnectionHandler = nil }
}

extension StoreTests {
    @MainActor func testStoreInterfaceStartsOnlyAfterPairingAndAccepting() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = try XCTUnwrap(scene.windows.first(where: { $0.isKeyWindow }))
        let controller = try XCTUnwrap(window.rootViewController as? FaroBridgeViewController)
        let web = try XCTUnwrap(controller.webView)
        let items = SecureItems()
        let oldToken = try items.get("deviceToken")
        let oldPairing = try items.get("pairing")
        let oldSession = try items.get("pairedDevice.v1")
        let base = try TestBase()
        let port = try await base.start()
        defer {
            base.stop()
            if let oldToken { try? items.set("deviceToken", oldToken) } else { try? items.remove("deviceToken") }
            if let oldPairing { try? items.set("pairing", oldPairing) } else { try? items.remove("pairing") }
            if let oldSession { try? items.set("pairedDevice.v1", oldSession) } else { try? items.remove("pairedDevice.v1") }
        }
        // A dedicated simulator profile preserves the person's own base in the Keychain.
        let readyDeadline = ContinuousClock.now + .seconds(10)
        while web.url == nil || web.isLoading {
            guard ContinuousClock.now < readyDeadline else { throw FaroStore.Failure.state }
            try await Task.sleep(for: .milliseconds(50))
        }
        let oldLocal = try await web.evaluateJavaScript("localStorage.getItem('faro.pairing')") as? String
        func setLocal(_ value: String?) async throws {
            _ = try await web.callAsyncJavaScript(
                "if (value === null) localStorage.removeItem('faro.pairing'); else localStorage.setItem('faro.pairing', value);",
                arguments: ["value": value as Any? ?? NSNull()], in: nil, contentWorld: .page)
        }
        func waitForPage(_ condition: String) async throws {
            let deadline = ContinuousClock.now + .seconds(12)
            while ContinuousClock.now < deadline {
                if (try? await web.evaluateJavaScript(condition)) as? Bool == true { return }
                try await Task.sleep(for: .milliseconds(70))
            }
            let page = try? await web.evaluateJavaScript("document.body.innerText.slice(0, 500)")
            XCTFail("Page did not satisfy \(condition). \(page ?? "")")
            throw FaroStore.Failure.state
        }

        do {
            try items.remove("pairing")
            try items.remove("deviceToken")
            try items.remove("pairedDevice.v1")
            try await setLocal(nil)
            web.reload()
            try await waitForPage("Boolean(document.querySelector('.wl-setup'))")
            // Verify the order of the actual WKUserScripts shipped in the app. Both
            // configuration reads must have completed without a synchronous UI dialog.
            let flags = try await web.evaluateJavaScript("performance.getEntriesByName('faro.bridge.config', 'mark').length") as? Int
            XCTAssertEqual(flags, 2)
            XCTAssertTrue(session.allTransactions().isEmpty)
            let price = try await FaroStore.offers().lifetime.displayPrice
            let denied = try await web.callAsyncJavaScript(
                "try { await Capacitor.Plugins.FaroStore.purchase({kind:'trial',price}); return false } catch { return true }",
                arguments: ["price": price], in: nil, contentWorld: .page) as? Bool
            XCTAssertEqual(denied, true)
            XCTAssertTrue(session.allTransactions().isEmpty)
            let pairing = #"{"mode":"direct","host":"","port":0,"url":"http://127.0.0.1:\#(port)","name":"Faro"}"#
            // Upgrade from the first release, which kept the base only in the web view.
            try items.set("deviceToken", "test-faro-store")
            try await setLocal(pairing)
            web.reload()
            try await waitForPage("Boolean(document.querySelector('main.wl button.primary:not(:disabled)'))")
            XCTAssertTrue(try items.hasDeviceSession())
            XCTAssertNil(try items.get("deviceToken"))
            XCTAssertNotNil(try items.get("pairedDevice.v1"))
            let text = try await web.evaluateJavaScript("document.body.innerText") as? String
            XCTAssertTrue(text?.contains(price) == true)
            XCTAssertTrue(text?.contains("GitHub") == true)
            XCTAssertTrue(session.allTransactions().isEmpty)
            try await session.setSimulatedError(.generic(.userCancelled), forAPI: .purchase)
            let cancelled = try await web.callAsyncJavaScript(
                "return (await Capacitor.Plugins.FaroStore.purchase({kind:'trial',price})).outcome",
                arguments: ["price": price], in: nil, contentWorld: .page) as? String
            XCTAssertEqual(cancelled, "cancelled")
            XCTAssertTrue(session.allTransactions().isEmpty)
            try await session.setSimulatedError(nil, forAPI: .purchase)
            _ = try await web.evaluateJavaScript("document.querySelector('main.wl button.primary').click(); true")
            try await waitForPage("!document.querySelector('main.wl button.primary') && !document.querySelector('.wl-setup')")
            guard case .trial = try await FaroStore.access() else { throw FaroStore.Failure.state }
            XCTAssertEqual(session.allTransactions().count, 1)
            // Advance only the entitlement evaluator. Reload the actual checkout and use its lifetime button.
            let expired = try await FaroStore.access(now: Date().addingTimeInterval(FaroStore.week + 5))
            XCTAssertEqual(expired, .expired)
            web.reload()
            try await waitForPage("Boolean(document.querySelector('main.wl button.primary:not(:disabled)'))")
            let button = try await web.evaluateJavaScript("document.querySelector('main.wl button.primary').textContent") as? String
            XCTAssertTrue(button?.contains(price) == true)
            session.askToBuyEnabled = true
            _ = try await web.evaluateJavaScript("document.querySelector('main.wl button.primary').click(); true")
            try await waitForPage("Boolean(document.querySelector('main.wl button.primary:not(:disabled)') && document.querySelector('main.wl p[role=status]'))")
            let request = try XCTUnwrap(session.allTransactions().first(where: { $0.productIdentifier == FaroStore.lifetime }))
            XCTAssertEqual(request.state, .deferred)
            let stillPending = try await web.callAsyncJavaScript("return (await Capacitor.Plugins.FaroStore.restore()).pending", arguments: [:], in: nil, contentWorld: .page) as? Bool
            XCTAssertEqual(stillPending, true)
            let waiting = try await FaroStore.access()
            XCTAssertEqual(waiting, .expired)
            XCTAssertFalse(FaroNoticeAccess.permitsDelivery)
            try session.approveAskToBuyTransaction(identifier: request.identifier)
            try await waitForPage("!document.querySelector('main.wl button.primary')")
            let paid = try await FaroStore.access()
            XCTAssertEqual(paid, .lifetime)
            try await waitUntilFinished(FaroStore.lifetime)
            XCTAssertEqual(session.allTransactions().count, 2)
            try await setLocal(oldLocal)
        } catch {
            try? await setLocal(oldLocal)
            throw error
        }
    }
}


final class CommunityStoreTests: XCTestCase {
    @MainActor func testGitHubEditionHasIndefiniteAccessWithoutProducts() async throws {
        try XCTSkipUnless(FaroStore.distribution == "github")
        let future = try await FaroStore.access(now: .distantFuture)
        XCTAssertEqual(future, .community)
        do {
            _ = try await FaroStore.offers()
            XCTFail("The community edition should never load the purchase catalogue.")
        } catch FaroStore.Failure.distribution {}
        XCTAssertTrue(FaroNoticeAccess.permitsDelivery)
    }
}
