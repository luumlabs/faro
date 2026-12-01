// StoreKit owns both receipts. The seven days start at the original purchase of the free product.
import Foundation
import StoreKit
import UIKit

enum FaroStore {
    static let trial = "faro.mobile.trial7"
    static let lifetime = "faro.mobile.lifetime"
    static let week: TimeInterval = 7 * 24 * 60 * 60
    static var distribution: String? { Bundle.main.object(forInfoDictionaryKey: "FaroDistribution") as? String }

    enum Failure: Error { case distribution, catalog, receipt, pairing, state }
    enum Access: Equatable {
        case community, available, trial(until: Date), expired, lifetime

        var permitsUse: Bool {
            switch self {
            case .community, .trial, .lifetime: return true
            case .available, .expired: return false
            }
        }
    }

    static func receipt(_ result: VerificationResult<StoreKit.Transaction>, for id: String) throws -> StoreKit.Transaction {
        guard case .verified(let transaction) = result,
              transaction.productID == id, transaction.productType == .nonConsumable else { throw Failure.receipt }
        return transaction
    }

    private static func activeReceipt(for id: String) async throws -> StoreKit.Transaction? {
        for await entry in StoreKit.Transaction.currentEntitlements where entry.unsafePayloadValue.productID == id {
            let transaction = try receipt(entry, for: id)
            if transaction.revocationDate == nil { return transaction }
        }
        return nil
    }

    // A restore can have its own transaction ID while referring to the same non-consumable.
    private static func samePurchase(_ lhs: StoreKit.Transaction, _ rhs: StoreKit.Transaction) -> Bool {
        lhs.originalID == rhs.originalID && lhs.originalPurchaseDate == rhs.originalPurchaseDate
    }

    // A verified delivery may have been superseded by a refund or a later purchase.
    static func isReflectedInAccess(_ received: StoreKit.Transaction) async -> Bool {
        for delay in [0, 50, 150, 400, 1000, 1800] {
            if delay > 0 {
                do { try await Task.sleep(for: .milliseconds(delay)) } catch { return false }
            }
            guard let result = await StoreKit.Transaction.latest(for: received.productID),
                  let latest = try? receipt(result, for: received.productID) else { continue }
            let stateIsCurrent = latest.revocationDate == received.revocationDate || latest.signedDate > received.signedDate
            let laterPurchase = latest.id != received.id && latest.purchaseDate > received.purchaseDate
            guard (samePurchase(latest, received) && stateIsCurrent) || laterPurchase else { continue }
            do {
                let active = try await activeReceipt(for: received.productID)
                if let active {
                    if latest.revocationDate == nil && samePurchase(active, latest) { return true }
                } else if latest.revocationDate != nil { return true }
            } catch { return false }
        }
        return false
    }

    // During checkout, an entitlement refresh can race the payment sheet. Ask to Buy
    // completes through a verified transaction update, even if the sheet has already closed.
    @MainActor private static var awaitingApproval = Set<String>()

    @MainActor static var hasPendingPurchase: Bool { !awaitingApproval.isEmpty }

    @MainActor static func purchase(_ product: Product, in scene: UIWindowScene) async throws -> Product.PurchaseResult {
        let inserted = awaitingApproval.insert(product.id).inserted
        var pending = false
        defer { if inserted && !pending { awaitingApproval.remove(product.id) } }
        let result = try await product.purchase(confirmIn: scene)
        if case .pending = result { pending = true }
        return result
    }

    @MainActor static func deliver(_ result: VerificationResult<StoreKit.Transaction>) async {
        let id = result.unsafePayloadValue.productID
        guard [trial, lifetime].contains(id),
              let transaction = try? receipt(result, for: id),
              await isReflectedInAccess(transaction) else { return }
        if transaction.revocationDate == nil,
           let current = try? await activeReceipt(for: id),
           samePurchase(current, transaction) {
            awaitingApproval.remove(id)
        }
        if (try? await access()) != nil { await transaction.finish() }
    }

    @MainActor private static var accessRevision: UInt64 = 0

    @MainActor static func access(now: Date = Date()) async throws -> Access {
        if distribution == "github" { return .community }
        guard distribution == "app-store" else { throw Failure.distribution }
        accessRevision &+= 1
        let revision = accessRevision
        do {
            let state = try await verifiedAccess(now: now)
            guard revision == accessRevision else { return state }
            // The notification extension has a different bundle ID and cannot read the app’s StoreKit history.
            let until: Date
            switch state {
            case .lifetime: until = .distantFuture
            case .trial(let end): until = end
            default: until = .distantPast
            }
            FaroNoticeAccess.save(until: until)
            return state
        } catch {
            if revision == accessRevision { FaroNoticeAccess.save(until: .distantPast) }
            throw error
        }
    }

    @MainActor private static func verifiedAccess(now: Date) async throws -> Access {
        if try await activeReceipt(for: lifetime) != nil, !awaitingApproval.contains(lifetime) { return .lifetime }
        guard let original = try await activeReceipt(for: trial) else {
            // A revoked trial has already been used. History alone never unlocks either product.
            if let prior = await StoreKit.Transaction.latest(for: trial),
               try receipt(prior, for: trial).revocationDate != nil { return .expired }
            return .available
        }
        if awaitingApproval.contains(trial) { return .available }
        let end = original.originalPurchaseDate.addingTimeInterval(week)
        // Once this receipt has expired on this device, turning the clock back cannot reactivate it.
        let expiredKey = "faro.store.expired.\(original.originalID)"
        if UserDefaults.standard.bool(forKey: expiredKey) { return .expired }
        if max(now, original.signedDate) >= end {
            UserDefaults.standard.set(true, forKey: expiredKey)
            return .expired
        }
        return .trial(until: end)
    }

    static func offers() async throws -> (trial: Product, lifetime: Product) {
        guard distribution == "app-store" else { throw Failure.distribution }
        let products = try await Product.products(for: [trial, lifetime])
        guard let free = products.first(where: { $0.id == trial && $0.type == .nonConsumable && $0.price == 0 }),
              let unlock = products.first(where: { $0.id == lifetime && $0.type == .nonConsumable && $0.price > 0 }) else {
            throw Failure.catalog
        }
        return (free, unlock)
    }
}
