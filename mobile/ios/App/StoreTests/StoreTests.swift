import StoreKit
import StoreKitTest
import UIKit
import XCTest
@testable import App

@MainActor
final class StoreTests: XCTestCase {
    // storekitd has one active environment. Keep it alive across test cases so the previous
    // SKTestSession cannot tear it down while the next purchase is opening its payment sheet.
    private static var catalogue: SKTestSession?
    private(set) var session: SKTestSession!

    override func setUp() async throws {
        try await super.setUp()
        #if !targetEnvironment(simulator)
        throw XCTSkip("This suite runs only in an iOS simulator.")
        #endif
        XCTAssertEqual(FaroStore.distribution, "app-store", "Build the host with FARO_DISTRIBUTION=app-store.")
        if Self.catalogue == nil {
            let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Faro", withExtension: "storekit"))
            let local = try SKTestSession(contentsOf: file)
            local.resetToDefaultState()
            local.disableDialogs = true
            Self.catalogue = local
        }
        session = try XCTUnwrap(Self.catalogue)
        session.askToBuyEnabled = false
        session.clearTransactions()
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("faro.store.expired.") {
            UserDefaults.standard.removeObject(forKey: key)
        }
        // Each case starts as a new shopper. storekitd can retain the previous account's
        // entitlements across application launches after the test manager erases its ledger.
        _ = try await FaroStore.offers()
        try await AppStore.sync()
        try await waitFor(.available)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = try XCTUnwrap(scene.windows.first(where: { $0.isKeyWindow }))
        if !(window.rootViewController is FaroBridgeViewController) {
            window.rootViewController = FaroBridgeViewController()
            window.makeKeyAndVisible()
        }
    }

    override func tearDownWithError() throws {
        session?.askToBuyEnabled = false
        try super.tearDownWithError()
    }

    func waitUntilFinished(_ productID: String) async throws {
        let latest = await StoreKit.Transaction.latest(for: productID)
        let approved = try FaroStore.receipt(XCTUnwrap(latest), for: productID)
        XCTAssertNil(approved.revocationDate)
        let deadline = ContinuousClock.now + .seconds(5)
        while true {
            var unfinished = false
            for await result in StoreKit.Transaction.unfinished where result.unsafePayloadValue.productID == productID {
                let transaction = try FaroStore.receipt(result, for: productID)
                if transaction.id == approved.id {
                    unfinished = true
                    break
                }
            }
            if !unfinished { return }
            guard ContinuousClock.now < deadline else { return XCTFail("Faro left the approved \(productID) transaction \(approved.id) unfinished") }
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    // StoreKit Test changes its ledger first and publishes results to the app asynchronously.
    private func waitFor(_ expected: FaroStore.Access) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        var observed = try await FaroStore.access()
        while observed != expected, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
            observed = try await FaroStore.access()
        }
        XCTAssertEqual(observed, expected)
    }

    func testPairingTimeCostsNothingAndTrialRetainsOriginalDeadline() async throws {
        let products = try await FaroStore.offers()
        XCTAssertEqual(products.trial.price, 0)
        XCTAssertEqual(products.lifetime.price, Decimal(string: "4.99"))
        XCTAssertFalse(products.lifetime.displayPrice.isEmpty)
        let before = try await FaroStore.access(now: Date().addingTimeInterval(FaroStore.week * 2))
        XCTAssertEqual(before, .available)
        XCTAssertTrue(session.allTransactions().isEmpty)

        let purchased = try await session.buyProduct(identifier: FaroStore.trial)
        XCTAssertThrowsError(try FaroStore.receipt(.unverified(purchased, .invalidSignature), for: FaroStore.trial))
        XCTAssertThrowsError(try FaroStore.receipt(.verified(purchased), for: FaroStore.lifetime))
        let delivered = await FaroStore.isReflectedInAccess(purchased)
        XCTAssertTrue(delivered)
        let end = purchased.originalPurchaseDate.addingTimeInterval(FaroStore.week)
        let first = try await FaroStore.access(now: end.addingTimeInterval(-1))
        XCTAssertEqual(first, .trial(until: end))
        // Without any app-owned access data, a fresh client derives the same deadline from StoreKit.
        FaroNoticeAccess.save(until: .distantPast)
        let restored = try await FaroStore.access()
        XCTAssertEqual(restored, first)
        let expired = try await FaroStore.access(now: end)
        XCTAssertEqual(expired, .expired)
        let rewound = try await FaroStore.access(now: end.addingTimeInterval(-60))
        XCTAssertEqual(rewound, .expired)
        XCTAssertFalse(FaroNoticeAccess.permitsDelivery)
    }

    func testLifetimeRestoresAndRefundFallsBackToOriginalTrial() async throws {
        let trial = try await session.buyProduct(identifier: FaroStore.trial)
        let purchase = try await session.buyProduct(identifier: FaroStore.lifetime)
        XCTAssertEqual(purchase.environment, .xcode)
        try await waitFor(.lifetime)
        FaroNoticeAccess.save(until: .distantPast)
        // Verify the test process can see the local catalogue before a restore can present Apple's account UI.
        _ = try await FaroStore.offers()
        try await AppStore.sync()
        let restored = try await FaroStore.access()
        XCTAssertEqual(restored, .lifetime)
        XCTAssertTrue(FaroNoticeAccess.permitsDelivery)
        try session.refundTransaction(identifier: UInt(purchase.id))
        let end = trial.originalPurchaseDate.addingTimeInterval(FaroStore.week)
        try await waitFor(.trial(until: end))
        let expired = try await FaroStore.access(now: end)
        XCTAssertEqual(expired, .expired)
    }

    func testRepurchaseAfterRefundPreservesTrialWhileWaiting() async throws {
        let offers = try await FaroStore.offers()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let trial = try await session.buyProduct(identifier: FaroStore.trial)
        let trialAccess = FaroStore.Access.trial(until: trial.originalPurchaseDate.addingTimeInterval(FaroStore.week))
        guard case .success(let result) = try await FaroStore.purchase(offers.lifetime, in: scene) else { return XCTFail("Expected the first purchase") }
        let first = try FaroStore.receipt(result, for: FaroStore.lifetime)
        await FaroStore.deliver(result)
        try await waitFor(.lifetime)
        try await waitUntilFinished(FaroStore.lifetime)
        try session.refundTransaction(identifier: UInt(first.id))
        try await waitFor(trialAccess)

        session.askToBuyEnabled = true
        guard case .pending = try await FaroStore.purchase(offers.lifetime, in: scene) else { return XCTFail("Expected a new approval request") }
        let request = try XCTUnwrap(session.allTransactions().first(where: { $0.state == .deferred && $0.productIdentifier == FaroStore.lifetime }))
        let waiting = try await FaroStore.access()
        XCTAssertEqual(waiting, trialAccess)
        try session.approveAskToBuyTransaction(identifier: request.identifier)
        try await waitFor(.lifetime)
        try await waitUntilFinished(FaroStore.lifetime)
        let latest = await StoreKit.Transaction.latest(for: FaroStore.lifetime)
        let second = try FaroStore.receipt(XCTUnwrap(latest), for: FaroStore.lifetime)
        XCTAssertNotEqual(first.id, second.id)
    }

    func testDeclinedTrialKeepsAccessClosed() async throws {
        let product = try await FaroStore.offers().trial
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        session.askToBuyEnabled = true
        guard case .pending = try await FaroStore.purchase(product, in: scene) else { return XCTFail("Expected a pending trial") }
        let request = try XCTUnwrap(session.allTransactions().first)
        XCTAssertEqual(request.state, .deferred)
        let pending = try await FaroStore.access()
        XCTAssertEqual(pending, .available)
        XCTAssertFalse(FaroNoticeAccess.permitsDelivery)
        try session.declineAskToBuyTransaction(identifier: request.identifier)
        let declined = try await FaroStore.access()
        XCTAssertEqual(declined, .available)
        XCTAssertFalse(FaroNoticeAccess.permitsDelivery)
    }

    func testPendingPurchaseDoesNotUnlockBeforeApproval() async throws {
        // Clearing the local test ledger can precede StoreKit publishing the reset to the app.
        try await waitFor(.available)
        XCTAssertTrue(session.allTransactions().isEmpty)
        let offers = try await FaroStore.offers()
        session.askToBuyEnabled = true
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        guard case .pending = try await FaroStore.purchase(offers.lifetime, in: scene) else { return XCTFail("Expected Ask to Buy") }
        let transaction = try XCTUnwrap(session.allTransactions().first)
        XCTAssertEqual(transaction.productIdentifier, FaroStore.lifetime)
        XCTAssertEqual(transaction.state, .deferred)
        let pending = try await FaroStore.access()
        XCTAssertEqual(pending, .available)
        XCTAssertFalse(FaroNoticeAccess.permitsDelivery)
        try session.approveAskToBuyTransaction(identifier: transaction.identifier)
        try await waitFor(.lifetime)
        try await waitUntilFinished(FaroStore.lifetime)
    }
}

final class StoreCatalogueTests: XCTestCase {
    func testLocalizedProductsFitAppStoreConnect() throws {
        struct Catalog: Decodable {
            struct Product: Decodable {
                struct Localization: Decodable {
                    let locale, displayName, description: String
                }
                let productID: String
                let localizations: [Localization]
            }
            let products: [Product]
        }

        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Faro", withExtension: "storekit"))
        let catalog = try JSONDecoder().decode(Catalog.self, from: Data(contentsOf: url))
        XCTAssertEqual(Set(catalog.products.map(\.productID)), [FaroStore.trial, FaroStore.lifetime])
        for product in catalog.products {
            XCTAssertEqual(Set(product.localizations.map(\.locale)), ["en_US", "es_ES"])
            for entry in product.localizations {
                let field = "\(product.productID) (\(entry.locale))"
                XCTAssertTrue((2...30).contains(entry.displayName.count), "Display name: \(field)")
                XCTAssertTrue((1...45).contains(entry.description.count), "Description: \(field)")
            }
        }
    }

    // Xcode needs to register a newly installed test host with storekitd before presenting payment sheets.
    // This pass makes no purchase. The checkout cases launch the same installed app in a new process.
    func testRegisterLocalCatalogue() async throws {
        #if !targetEnvironment(simulator)
        throw XCTSkip("Only for a disposable simulator.")
        #endif
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "Faro", withExtension: "storekit"))
        let local = try SKTestSession(contentsOf: url)
        local.disableDialogs = true
        let products = try await FaroStore.offers()
        XCTAssertEqual(products.trial.price, 0)
        XCTAssertTrue(local.allTransactions().isEmpty)
    }
}
