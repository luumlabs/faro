// swift-tools-version: 6.0
//
// Capacitor plugin "FaroSecure" as a Swift package. `npx cap sync ios` adds it to
// mobile/ios/App/CapApp-SPM/Package.swift as `.package(name: "FaroSecure", …)`
// (Capacitor derives that name from the npm name "faro-secure"), so the package and
// product names must stay "FaroSecure".
//
//   FaroSecureCore    CryptoKit + LocalAuthentication + Security, no Capacitor/UIKit
//                     (unit-testable on macOS).
//   FaroSecurePlugin  the Capacitor glue (jsName "FaroSecure").
//
// Unit tests on macOS without fetching Capacitor:
//   FARO_SECURE_CORE_ONLY=1 swift test --package-path mobile/plugins/faro-secure
// (mobile/scripts/test-faro-secure.sh does that and cross-checks with Node's crypto.verify.)
import Foundation
import PackageDescription

let coreOnly = ProcessInfo.processInfo.environment["FARO_SECURE_CORE_ONLY"] == "1"

var products: [Product] = []
var dependencies: [Package.Dependency] = []
var targets: [Target] = [
    .target(
        name: "FaroSecureCore",
        path: "ios/Sources/FaroSecureCore",
        swiftSettings: [.swiftLanguageMode(.v6)]
    ),
    .testTarget(
        name: "FaroSecureCoreTests",
        dependencies: ["FaroSecureCore"],
        path: "ios/Tests/FaroSecureCoreTests"
    ),
]

if !coreOnly {
    products.append(.library(name: "FaroSecure", targets: ["FaroSecurePlugin"]))
    dependencies.append(.package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0"))
    targets.append(
        .target(
            name: "FaroSecurePlugin",
            dependencies: [
                "FaroSecureCore",
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm"),
            ],
            path: "ios/Sources/FaroSecurePlugin",
            swiftSettings: [.swiftLanguageMode(.v6)]
        )
    )
} else {
    products.append(.library(name: "FaroSecureCore", targets: ["FaroSecureCore"]))
}

let package = Package(
    name: "FaroSecure",
    platforms: [.iOS(.v15), .macOS(.v13)],
    products: products,
    dependencies: dependencies,
    targets: targets
)
