import XCTest
import Foundation
import Darwin
@testable import MacCtlCore

/// Whose code the Cua Driver is (audit 2026-11-10, M3; 2026-11-11): the file macctl is about to run and the process
/// that came out of it are signed by macctl's team, when it has one, and by nobody else.
final class CuaTrustTests: XCTestCase {
    private var folder = ""
    /// Any program Apple signed stands for «validly signed»; nothing here is signed by a team of ours.
    private let apple = "anchor apple"

    override func setUp() {
        folder = NSTemporaryDirectory() + "faro-cua-trust-\(UUID().uuidString.prefix(12))"
        XCTAssertEqual(mkdir(folder, 0o700), 0)
    }

    override func tearDown() { try? FileManager.default.removeItem(atPath: folder) }

    func testTheRequirementNamesTheDriverAndTheTeamAndNoOther() {
        XCTAssertEqual(CuaTrust.requirement(team: "AB12CD34EF"),
                       "identifier \"com.faro.cua-driver\" and anchor apple generic and certificate leaf[subject.OU] = \"AB12CD34EF\"")
    }

    /// The team alone is not the driver: another program the same signer made (macctl itself is one) is refused by
    /// its name. Here the signer is Apple and the programs are /bin/sleep and /bin/ls.
    func testAnotherProgramOfTheSameSignerIsNotTheDriver() throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/sleep")
        child.arguments = ["5"]
        try child.run()
        defer { child.terminate() }
        let signedBy = { (identifier: String) in CuaTrust.requirement(team: "AB12CD34EF").replacingOccurrences(of: CuaTrust.identifier, with: identifier)
            .replacingOccurrences(of: "anchor apple generic and certificate leaf[subject.OU] = \"AB12CD34EF\"", with: "anchor apple") }
        XCTAssertEqual(signedBy("com.apple.sleep"), "identifier \"com.apple.sleep\" and anchor apple")
        XCTAssertTrue(CuaTrust.processSatisfies(child.processIdentifier, requirement: signedBy("com.apple.sleep")))
        XCTAssertFalse(CuaTrust.processSatisfies(child.processIdentifier, requirement: signedBy("com.apple.ls")))
        XCTAssertTrue(CuaTrust.fileSatisfies("/bin/ls", requirement: signedBy("com.apple.ls")))
        XCTAssertFalse(CuaTrust.fileSatisfies("/bin/ls", requirement: signedBy(CuaTrust.identifier)))
    }

    /// A child that did not prove to be the driver is not asked to leave: one that ignores being asked is still running.
    func testAChildThatIsNotTheDriverIsKilledNotAsked() throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/sh")
        child.arguments = ["-c", "trap '' TERM; echo ready; while :; do sleep 1; done"]
        let out = Pipe()
        child.standardOutput = out
        try child.run()
        XCTAssertEqual(String(data: out.fileHandleForReading.readData(ofLength: 6), encoding: .utf8), "ready\n")
        child.terminate()
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertTrue(child.isRunning, "asked to leave (SIGTERM), it stays")
        CuaTrust.discard(child.processIdentifier)
        child.waitUntilExit()
        XCTAssertEqual(child.terminationReason, .uncaughtSignal)
        XCTAssertEqual(child.terminationStatus, SIGKILL)
    }

    func testTheFileIsCheckedAsItIsOnDisk() throws {
        XCTAssertTrue(CuaTrust.fileSatisfies("/bin/ls", requirement: apple))
        // Validly signed, by someone else: not the team's.
        XCTAssertFalse(CuaTrust.fileSatisfies("/bin/ls", requirement: CuaTrust.requirement(team: "AB12CD34EF")))
        XCTAssertFalse(CuaTrust.fileSatisfies(folder + "/missing", requirement: apple))
        XCTAssertFalse(CuaTrust.fileSatisfies("/bin/ls", requirement: "not a requirement"))

        // The same program with one byte of its code changed still carries Apple's signature, and no longer matches it.
        let copy = folder + "/ls"
        try FileManager.default.copyItem(atPath: "/bin/ls", toPath: copy)
        XCTAssertTrue(CuaTrust.fileSatisfies(copy, requirement: apple), "an untouched copy is still what Apple signed")
        let file = try XCTUnwrap(FileHandle(forUpdatingAtPath: copy))
        let size = try file.seekToEnd()
        // In the code of its last architecture, well before the signature that closes the file.
        try file.seek(toOffset: size * 3 / 4)
        let byte = try XCTUnwrap(file.read(upToCount: 1)?.first)
        try file.seek(toOffset: size * 3 / 4)
        try file.write(contentsOf: Data([byte ^ 0xFF]))
        try file.close()
        XCTAssertFalse(CuaTrust.fileSatisfies(copy, requirement: apple))
    }

    func testTheRunningProcessIsCheckedToo() throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/sleep")
        child.arguments = ["5"]
        try child.run()
        defer { child.terminate() }
        XCTAssertTrue(CuaTrust.processSatisfies(child.processIdentifier, requirement: apple))
        XCTAssertFalse(CuaTrust.processSatisfies(child.processIdentifier, requirement: CuaTrust.requirement(team: "AB12CD34EF")))
        XCTAssertFalse(CuaTrust.processSatisfies(-1, requirement: apple))
    }

    func testADriverIsHeldToMacctlsTeamWhenItHasOne() throws {
        // A signed macctl: a program of another signer is neither run nor, once running, talked to.
        XCTAssertFalse(CuaTrust.mayRun("/bin/ls", team: "AB12CD34EF"))
        XCTAssertFalse(CuaTrust.isOurs(getpid(), team: "AB12CD34EF"))
        XCTAssertFalse(CuaTrust.mayRun(folder + "/missing", team: "AB12CD34EF"))
        // An unsigned macctl (development without a certificate) has no team to hold its driver to.
        XCTAssertTrue(CuaTrust.mayRun("/bin/ls", team: nil))
        XCTAssertTrue(CuaTrust.isOurs(getpid(), team: nil))
    }

    func testOwnTeamIsATeamIdOrNothing() {
        // The test runner is Apple's or ad hoc; a signed macctl answers its ten capitals or digits.
        if let team = CuaTrust.ownTeam {
            XCTAssertEqual(team.utf8.count, 10)
            XCTAssertTrue(team.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) })
        }
    }
}
