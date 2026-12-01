// swift-tools-version: 6.0
//
// Throwaway compile/link harness for native/ios/FaroTailscale.
// Not part of the app. Run ./verify.sh (xcodebuild, iOS Simulator + iOS device SDKs).
//
//   Sources/FaroTailscale    -> ../../FaroTailscale             (symlink: the real plugin sources)
//   TailscaleKit.xcframework -> ../Frameworks/TailscaleKit.xcframework (symlink)
//
// The target defaults to Swift 6 language mode (strict concurrency); verify.sh
// also builds with the SWIFT_VERSION=5 build-setting override (what a default
// Capacitor app target uses). FARO_SWIFT_MODE=5 is an alternative switch.
// FARO_CAPACITOR selects the capacitor-swift-pm version range ("7" or "8").
import PackageDescription
import Foundation

let env = ProcessInfo.processInfo.environment
let swift5 = env["FARO_SWIFT_MODE"] == "5"
let capacitor: Range<Version> = env["FARO_CAPACITOR"] == "7" ? "7.0.0"..<"8.0.0" : "8.0.0"..<"9.0.0"

let package = Package(
    name: "FaroTailscaleVerify",
    platforms: [.iOS("18.1")], // TailscaleKit.framework's minimum deployment target
    products: [
        // Dynamic so the build actually links against TailscaleKit + Capacitor.
        .library(name: "FaroTailscaleVerify", type: .dynamic, targets: ["FaroTailscale"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", capacitor),
    ],
    targets: [
        .binaryTarget(name: "TailscaleKit", path: "TailscaleKit.xcframework"),
        .target(
            name: "FaroTailscale",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm"),
                "TailscaleKit",
            ],
            path: "Sources/FaroTailscale",
            exclude: ["README.md", "definitions.ts"],
            swiftSettings: swift5 ? [.swiftLanguageMode(.v5)] : [.swiftLanguageMode(.v6)]
        ),
    ]
)
