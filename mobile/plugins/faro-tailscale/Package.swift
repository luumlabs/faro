// swift-tools-version: 5.9
//
// Capacitor plugin "FaroTailscale" as a Swift package. `npx cap sync ios` adds it
// to mobile/ios/App/CapApp-SPM/Package.swift as `.package(name: "FaroTailscale", …)`
// (Capacitor derives that name from the npm name "faro-tailscale"), so the package
// and product names must stay "FaroTailscale".
//
// Sources: copied from native/ios/FaroTailscale (keep them in sync).
// TailscaleKit.xcframework: ios/Frameworks/TailscaleKit.xcframework is a symlink to
// native/ios/Frameworks/TailscaleKit.xcframework (rebuild it with
// native/ios/build-tailscalekit.sh). It is a dynamic framework; Xcode embeds and
// signs it in the app automatically because it comes from a binaryTarget.
import PackageDescription

let package = Package(
    name: "FaroTailscale",
    // TailscaleKit.framework is built for iOS 18.1; importing it from a lower
    // deployment target does not compile.
    platforms: [.iOS("18.1")],
    products: [
        .library(name: "FaroTailscale", targets: ["FaroTailscalePlugin"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0"),
    ],
    targets: [
        .binaryTarget(name: "TailscaleKit", path: "ios/Frameworks/TailscaleKit.xcframework"),
        .target(
            name: "FaroTailscalePlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm"),
                "TailscaleKit",
            ],
            path: "ios/Sources/FaroTailscalePlugin"
        ),
    ]
)
