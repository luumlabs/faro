// swift-tools-version:6.0
import Foundation
import PackageDescription

let infoPlist = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Info.plist").path

let package = Package(
    name: "macctl",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "macctl", targets: ["macctl"]),
        .library(name: "MacCtlCore", targets: ["MacCtlCore"]),
    ],
    dependencies: [.package(path: "../locked-use")],
    targets: [
        // Pure, platform-API-free logic (parsers, JSON, tree pruning/rendering). Unit tested.
        .target(name: "MacCtlCore"),
        // The CLI: Accessibility, CGEvent, ScreenCaptureKit, NSWorkspace.
        .executableTarget(
            name: "macctl",
            dependencies: ["MacCtlCore", .product(name: "FaroLockedUseKit", package: "locked-use")],
            swiftSettings: [.swiftLanguageMode(.v5)],
            linkerSettings: [
                // An embedded Info.plist gives the helper a stable bundle identifier (com.faro.macctl).
                .unsafeFlags(["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", infoPlist]),
                .linkedFramework("AppKit"),
                .linkedFramework("EventKit"),
                .linkedFramework("IOKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("Carbon"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("Security"),
                .linkedFramework("UniformTypeIdentifiers"),
            ]
        ),
        .testTarget(name: "MacCtlCoreTests", dependencies: ["MacCtlCore"]),
    ]
)
