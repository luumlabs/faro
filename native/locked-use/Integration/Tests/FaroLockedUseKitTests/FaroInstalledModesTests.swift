import Darwin
import Foundation
import XCTest
@testable import FaroLockedUseKit

/// What the installer puts in /Library is readable by everyone and writable only by its owner, whatever modes the
/// app it came from carried. Build 12 was assembled under `umask 077`: its broker and Guardian were installed
/// root-only, and no macctl could verify the broker's signature again (macOS reads the file to do it).
final class FaroInstalledModesTests: XCTestCase {
    private var scratch: URL!

    override func setUpWithError() throws {
        scratch = FileManager.default.temporaryDirectory.appendingPathComponent("faro-installed-modes-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
    }

    override func tearDownWithError() throws {
        // A refused tree may still hold entries nobody can read: open them up so they can be removed.
        let chmod = Process()
        chmod.executableURL = URL(fileURLWithPath: "/bin/chmod")
        chmod.arguments = ["-R", "u+rwx", scratch.path]
        if (try? chmod.run()) != nil { chmod.waitUntilExit() }
        try? FileManager.default.removeItem(at: scratch)
    }

    private func make(_ relative: String, mode: mode_t, directory: Bool = false) throws -> URL {
        let url = scratch.appendingPathComponent(relative, isDirectory: directory)
        if directory { try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true) }
        else { try Data("x".utf8).write(to: url) }
        XCTAssertEqual(chmod(url.path, mode), 0)
        return url
    }

    private func mode(_ url: URL) -> mode_t {
        var info = stat()
        XCTAssertEqual(lstat(url.path, &info), 0)
        return info.st_mode & 0o7777
    }

    /// The components exactly as build 12 shipped them: folders and executables 0700, every other file 0600.
    private func ownerOnlyComponents() throws -> (broker: URL, guardian: URL, files: [String: mode_t]) {
        let broker = try make("FaroLockService", mode: 0o700)
        let guardian = try make("Faro Guardian.app", mode: 0o700, directory: true)
        for folder in ["Contents", "Contents/MacOS", "Contents/Resources", "Contents/_CodeSignature"] {
            _ = try make("Faro Guardian.app/" + folder, mode: 0o700, directory: true)
        }
        _ = try make("Faro Guardian.app/Contents/MacOS/FaroGuardian", mode: 0o700)
        _ = try make("Faro Guardian.app/Contents/Info.plist", mode: 0o600)
        _ = try make("Faro Guardian.app/Contents/Resources/FaroShieldLogo.png", mode: 0o600)
        _ = try make("Faro Guardian.app/Contents/_CodeSignature/CodeResources", mode: 0o600)
        let expected: [String: mode_t] = [
            "Faro Guardian.app": 0o755, "Faro Guardian.app/Contents": 0o755, "Faro Guardian.app/Contents/MacOS": 0o755,
            "Faro Guardian.app/Contents/Resources": 0o755, "Faro Guardian.app/Contents/_CodeSignature": 0o755,
            "Faro Guardian.app/Contents/MacOS/FaroGuardian": 0o755, "Faro Guardian.app/Contents/Info.plist": 0o644,
            "Faro Guardian.app/Contents/Resources/FaroShieldLogo.png": 0o644,
            "Faro Guardian.app/Contents/_CodeSignature/CodeResources": 0o644,
        ]
        return (broker, guardian, expected)
    }

    func testComponentsFromAnAppAssembledUnderUmask077AreInstalledReadableByEveryone() throws {
        let components = try ownerOnlyComponents()
        try FaroInstalledModes.normalize(components.broker, owner: geteuid())
        try FaroInstalledModes.normalize(components.guardian, owner: geteuid())
        XCTAssertEqual(mode(components.broker), 0o755)
        for (relative, expected) in components.files {
            XCTAssertEqual(mode(scratch.appendingPathComponent(relative)), expected, relative)
        }
    }

    func testWritableByOthersAndSpecialBitsAreNeverKept() throws {
        let tool = try make("tool", mode: 0o777)
        let notes = try make("bundle", mode: 0o777, directory: true)
        let plist = try make("bundle/Info.plist", mode: 0o666)
        XCTAssertEqual(chmod(tool.path, 0o4777), 0)
        try FaroInstalledModes.normalize(tool, owner: geteuid())
        try FaroInstalledModes.normalize(notes, owner: geteuid())
        XCTAssertEqual(mode(tool), 0o755)
        XCTAssertEqual(mode(notes), 0o755)
        XCTAssertEqual(mode(plist), 0o644)
    }

    func testALinkASpecialFileOrSomeoneElsesEntryIsRefusedBeforeAnyModeChanges() throws {
        let components = try ownerOnlyComponents()
        let inside = components.guardian.appendingPathComponent("Contents/MacOS/elsewhere")
        XCTAssertEqual(symlink("/etc/hosts", inside.path), 0)
        XCTAssertThrowsError(try FaroInstalledModes.normalize(components.guardian, owner: geteuid()))
        XCTAssertEqual(mode(components.guardian.appendingPathComponent("Contents/MacOS/FaroGuardian")), 0o700, "nothing was changed")
        XCTAssertEqual(unlink(inside.path), 0)

        XCTAssertEqual(mkfifo(inside.path, 0o600), 0)
        XCTAssertThrowsError(try FaroInstalledModes.normalize(components.guardian, owner: geteuid()))
        XCTAssertEqual(mode(components.guardian), 0o700)
        XCTAssertEqual(unlink(inside.path), 0)

        XCTAssertThrowsError(try FaroInstalledModes.normalize(components.guardian, owner: geteuid() + 1))
        XCTAssertThrowsError(try FaroInstalledModes.normalize(components.broker, owner: geteuid() + 1))
        XCTAssertEqual(mode(components.broker), 0o700)
        XCTAssertThrowsError(try FaroInstalledModes.normalize(scratch.appendingPathComponent("missing"), owner: geteuid()))
    }
}
