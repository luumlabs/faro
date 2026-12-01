// swift-tools-version: 5.9
//
// Not shipped: only so `swift test` can run the notice code the app and its notification extension share
// (FaroNoticeShared.swift) on macOS: how the server's /api/push/fetch answer decodes, the identifiers it gives a
// notice (the same as the web view's), the buttons of a question, and what a lock-screen button answers.
//   mobile/scripts/test-faro-notices.sh
import PackageDescription

let package = Package(
    name: "FaroNoticeShared",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "FaroNoticeShared", path: ".", exclude: ["Tests"], sources: ["FaroNoticeShared.swift"]),
        .testTarget(
            name: "FaroNoticeSharedTests",
            dependencies: ["FaroNoticeShared"],
            path: "Tests/FaroNoticeSharedTests",
            resources: [.copy("fetch-answer.json")]
        ),
    ]
)
