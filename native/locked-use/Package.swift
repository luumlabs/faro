// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "FaroLockedUse",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "FaroLockService", targets: ["FaroLockService"]),
        .executable(name: "FaroLockInstaller", targets: ["FaroLockInstaller"]),
        .executable(name: "FaroGuardian", targets: ["FaroGuardian"]),
        .executable(name: "FaroPeerProbe", targets: ["FaroPeerProbe"]),
        .executable(name: "FaroLockValidation", targets: ["FaroLockValidation"]),
        .library(name: "FaroLockedUseKit", targets: ["FaroLockedUseKit"]),
    ],
    targets: [
        .target(name: "FaroLockedUseNative", publicHeadersPath: "include", linkerSettings: [.linkedLibrary("bsm")]),
        .target(name: "FaroLockedUseKit", dependencies: ["FaroLockedUseNative"]),
        .executableTarget(name: "FaroLockService", dependencies: ["FaroLockedUseKit", "FaroLockedUseNative"]),
        .executableTarget(name: "FaroLockInstaller", dependencies: ["FaroLockedUseKit", "FaroLockedUseNative"]),
        .executableTarget(name: "FaroGuardian", dependencies: ["FaroLockedUseKit"]),
        .executableTarget(name: "FaroPeerProbe", dependencies: ["FaroLockedUseKit"]),
        .executableTarget(name: "FaroLockValidation"),
        .testTarget(name: "FaroLockedUseKitTests", dependencies: ["FaroLockedUseKit"]),
        .testTarget(name: "GuardianInputTests", dependencies: ["FaroGuardian"]),
    ]
)
