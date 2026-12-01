import Capacitor
import FaroSecureCore
import StoreKit
import UIKit

@objc(FaroStorePlugin)
public class FaroStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "FaroStorePlugin"
    public let jsName = "FaroStore"
    public let pluginMethods: [CAPPluginMethod] = ["access", "offers", "purchase", "restore"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private var updates: Task<Void, Never>?
    private var unfinished: Task<Void, Never>?
    @MainActor private var busy = false

    public override func load() {
        super.load()
        guard FaroStore.distribution == "app-store" else { return }
        updates = Task { [weak self] in
            for await update in StoreKit.Transaction.updates { await self?.deliver(update) }
        }
        unfinished = Task { [weak self] in
            for await item in StoreKit.Transaction.unfinished { await self?.deliver(item) }
        }
    }

    deinit { updates?.cancel(); unfinished?.cancel() }

    @MainActor private func deliver(_ result: VerificationResult<StoreKit.Transaction>) async {
        let id = result.unsafePayloadValue.productID
        guard [FaroStore.trial, FaroStore.lifetime].contains(id) else { return }
        await FaroStore.deliver(result)
        notifyListeners("accessChanged", data: [:])
    }

    @objc func access(_ call: CAPPluginCall) {
        Task {
            do {
                switch try await FaroStore.access() {
                case .community: call.resolve(["state": "community"])
                case .available: call.resolve(["state": "available"])
                case .expired: call.resolve(["state": "expired"])
                case .lifetime: call.resolve(["state": "lifetime"])
                case .trial(let end): call.resolve(["state": "trial", "expiresAt": end.timeIntervalSince1970 * 1000])
                }
            } catch { call.reject("access") }
        }
    }

    @objc func offers(_ call: CAPPluginCall) {
        Task {
            do { call.resolve(["price": try await FaroStore.offers().lifetime.displayPrice]) }
            catch { call.reject("catalog") }
        }
    }

    @objc func purchase(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard !busy else { return call.reject("busy") }
            busy = true
            defer { busy = false }
            do {
                let state = try await FaroStore.access()
                let offers = try await FaroStore.offers()
                let product: Product
                switch (call.getString("kind"), state) {
                case ("trial", .available):
                    let items = SecureItems()
                    guard try items.hasDeviceSession() else {
                        throw FaroStore.Failure.pairing
                    }
                    product = offers.trial
                case ("lifetime", .expired), ("lifetime", .trial):
                    product = offers.lifetime
                default: throw FaroStore.Failure.state
                }
                guard call.getString("price") == offers.lifetime.displayPrice,
                      let scene = bridge?.viewController?.view.window?.windowScene else { throw FaroStore.Failure.catalog }
                switch try await FaroStore.purchase(product, in: scene) {
                case .success(let result):
                    let receipt = try FaroStore.receipt(result, for: product.id)
                    guard receipt.revocationDate == nil else { throw FaroStore.Failure.receipt }
                    await deliver(result)
                    call.resolve(["outcome": "purchased"])
                case .pending: call.resolve(["outcome": "pending"])
                case .userCancelled: call.resolve(["outcome": "cancelled"])
                @unknown default: call.reject("purchase")
                }
            } catch StoreKitError.userCancelled { call.resolve(["outcome": "cancelled"]) }
            catch { call.reject("purchase") }
        }
    }

    @objc func restore(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard FaroStore.distribution == "app-store", !busy else { return call.reject("restore") }
            // A sync can replay this purchase while the family approval is still open.
            // Keep listening for the approval before asking Apple to restore purchases.
            if FaroStore.hasPendingPurchase { return call.resolve(["pending": true]) }
            busy = true
            defer { busy = false }
            do {
                try await AppStore.sync()
                call.resolve()
            } catch StoreKitError.userCancelled { call.resolve(["cancelled": true]) }
            catch { call.reject("restore") }
        }
    }
}
