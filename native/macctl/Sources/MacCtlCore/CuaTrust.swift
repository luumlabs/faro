import Foundation
import Darwin
import Security

/// Whose code the Cua Driver is (audit 2026-11-10, M3; 2026-11-11).
///
/// The driver is Faro's own: macctl starts the copy that ships beside it and is the only program that can talk to it
/// (CuaLaunch; Sources/macctl/CuaDriver.swift). Whatever runs there receives the text and keys the agent sends to her
/// apps, says whether they were delivered and hands back the window image shown in the live view, all with Faro's
/// Accessibility and Screen Recording. A path proves nothing about what is in the file, so when macctl is signed by
/// a team:
///   - the file is validly signed by that same team, every page of it, before it is run;
///   - the process that came out of it is too, before a byte is written to it (the file could have been swapped
///     between the check and the launch).
public enum CuaTrust {
    /// The name Faro signs its copy of the driver with (native/cua/prepare.sh, desktop/scripts/assemble-mac.sh).
    public static let identifier = "com.faro.cua-driver"

    /// «The driver, signed with a certificate Apple issued to this team»: never ad hoc, never another developer, and
    /// never another program of the same team (macctl itself, anything else that team signs) put in its place.
    public static func requirement(team: String) -> String {
        "identifier \"\(identifier)\" and anchor apple generic and certificate leaf[subject.OU] = \"\(team)\""
    }

    private static func compiled(_ requirement: String) -> SecRequirement? {
        var wanted: SecRequirement?
        guard SecRequirementCreateWithString(requirement as CFString, [], &wanted) == errSecSuccess else { return nil }
        return wanted
    }

    /// The program at `path`, as it is on disk now, is validly signed and satisfies `requirement`.
    public static func fileSatisfies(_ path: String, requirement: String) -> Bool {
        var code: SecStaticCode?
        guard let wanted = compiled(requirement),
              SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code) == errSecSuccess, let code else { return false }
        return SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures), wanted) == errSecSuccess
    }

    /// The running process `pid` is validly signed and satisfies `requirement`. For a child of this process that has
    /// not been waited for: its pid cannot have passed to another program.
    public static func processSatisfies(_ pid: pid_t, requirement: String) -> Bool {
        var code: SecCode?
        guard let wanted = compiled(requirement),
              SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid as String: pid] as CFDictionary, [], &code) == errSecSuccess, let code else { return false }
        return SecCodeCheckValidity(code, [], wanted) == errSecSuccess
    }

    /// The team this very program is signed by; nil for an ad hoc build (development without a certificate), where
    /// there is no team a child could be held to.
    public static let ownTeam: String? = {
        var running: SecCode?
        var onDisk: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopySelf([], &running) == errSecSuccess, let running,
              SecCodeCopyStaticCode(running, [], &onDisk) == errSecSuccess, let onDisk,
              SecCodeCopySigningInformation(onDisk, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let team = (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String, !team.isEmpty else { return nil }
        return team
    }()

    /// The driver file may be run: signed by `team` when there is one.
    public static func mayRun(_ path: String, team: String? = ownTeam) -> Bool {
        team.map { fileSatisfies(path, requirement: requirement(team: $0)) } ?? true
    }

    /// The process started from it is that code.
    public static func isOurs(_ pid: pid_t, team: String? = ownTeam) -> Bool {
        team.map { processSatisfies(pid, requirement: requirement(team: $0)) } ?? true
    }

    /// Ends a child that did not prove to be the driver. Not asked to leave: a program that is not the driver can
    /// ignore that, and would go on running with Faro's Accessibility and Screen Recording.
    public static func discard(_ pid: pid_t) {
        kill(pid, SIGKILL)
    }
}
