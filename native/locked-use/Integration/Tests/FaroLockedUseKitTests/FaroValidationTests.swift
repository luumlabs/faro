import XCTest
@testable import FaroLockedUseKit

final class FaroValidationTests: XCTestCase {
    func testValidationProfileCannotUnlockForOrdinaryTasksOrWithoutShields() throws {
        let owner = LockedUseBrokerCoordinator.Context(id: UUID(), role: .agent, userID: 501, auditSessionID: 42)
        let session = LockedUseSession(state: .locked, userID: 501, auditSessionID: 42)
        var validation = LockedUseBrokerCoordinator(enabled: true, backendValidated: true, validationMode: true)
        XCTAssertThrowsError(try validation.handle(.init(operation: .begin, session: session), context: owner, now: 1))
        XCTAssertThrowsError(try validation.handle(.init(operation: .beginUnshieldedDiagnostic, session: session), context: owner, now: 2))
        let admitted = try validation.handle(.init(operation: .beginValidation, session: session), context: owner, now: 3)
        XCTAssertEqual(admitted.phase, .preparing)
        XCTAssertNotNil(admitted.leaseID)
        var production = LockedUseBrokerCoordinator(enabled: true, backendValidated: true)
        XCTAssertThrowsError(try production.handle(.init(operation: .beginValidation, session: session), context: owner, now: 1))
    }

    func testEnrollmentAloneNeverQualifiesAsProductionValidation() {
        let configuration = LockedUseBrokerConfiguration(enabled: true)
        XCTAssertFalse(configuration.matchesValidation(osBuild: "26A434", brokerHash: "b", guardianHash: "g", pluginHash: "p"))
    }

    func testEveryOSAndExecutableChangeInvalidatesRecordedValidation() {
        let configuration = LockedUseBrokerConfiguration(enabled: true, validatedOSBuild: "26A434", validatedBrokerHash: "b", validatedGuardianHash: "g", validatedPluginHash: "p")
        XCTAssertTrue(configuration.matchesValidation(osBuild: "26A434", brokerHash: "b", guardianHash: "g", pluginHash: "p"))
        for values in [["new", "b", "g", "p"], ["26A434", "new", "g", "p"], ["26A434", "b", "new", "p"], ["26A434", "b", "g", "new"], ["", "b", "g", "p"]] {
            XCTAssertFalse(configuration.matchesValidation(osBuild: values[0], brokerHash: values[1], guardianHash: values[2], pluginHash: values[3]))
        }
        let disabled = LockedUseBrokerConfiguration(enabled: false, validatedOSBuild: "26A434", validatedBrokerHash: "b", validatedGuardianHash: "g", validatedPluginHash: "p")
        XCTAssertFalse(disabled.matchesValidation(osBuild: "26A434", brokerHash: "b", guardianHash: "g", pluginHash: "p"))
    }
}
