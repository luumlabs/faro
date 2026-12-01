import CryptoKit
import Foundation
import UserNotifications
import XCTest
@testable import FaroNoticeShared

final class FaroNoticeSharedTests: XCTestCase {
    /// The answer the server's PushService.sync() gives (server/test/avisos-fuera.test.ts keeps this file's shape equal to it).
    private func fetchAnswer() throws -> Data {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "fetch-answer", withExtension: "json"))
        return try Data(contentsOf: url)
    }

    func testARealBriefCarriesItsStandInCancellationAndOlderPushesStillDecode() throws {
        let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: try fetchAnswer()) as? [String: Any])
        let notices = try XCTUnwrap(raw["notices"] as? [[String: Any]])
        let key = "sched:brief:2030-01-01T08:02:00.000Z"
        let data = try JSONSerialization.data(withJSONObject: ["item": notices[0], "clear": [key], "badge": 1])
        let payload = try JSONDecoder().decode(FaroSealedPayload.self, from: data)
        XCTAssertEqual(payload.clear, [key])
        XCTAssertNotNil(payload.item)
        let old = try JSONSerialization.data(withJSONObject: ["item": notices[0]])
        XCTAssertNil(try JSONDecoder().decode(FaroSealedPayload.self, from: old).clear)
    }

    func testTheServersFetchAnswerDecodes() throws {
        let answer = try JSONDecoder().decode(FetchAnswer.self, from: try fetchAnswer())
        XCTAssertEqual(answer.notices.map(\.kind), ["ask", "notice", "approval"])
        XCTAssertEqual(answer.clear, ["ntf_gone1"])
        XCTAssertEqual(answer.badge, 3)
        XCTAssertEqual(answer.upcoming?.first?.kind, "brief")
        let ask = try XCTUnwrap(answer.notices.first?.ask)
        XCTAssertEqual(ask.replyPolicy, "text_or_choice")
        XCTAssertEqual(ask.options.map(\.id), ["o1", "o2"])
        XCTAssertEqual(ask.words?.later, "Más tarde")
        // A notice of a Mac from before the buttons' words: the same item without them still decodes.
        var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: try fetchAnswer()) as? [String: Any])
        var notices = try XCTUnwrap(raw["notices"] as? [[String: Any]])
        var first = notices[0]
        var askObject = try XCTUnwrap(first["ask"] as? [String: Any])
        askObject.removeValue(forKey: "words")
        first["ask"] = askObject
        notices[0] = first
        raw["notices"] = notices
        let older = try JSONDecoder().decode(FetchAnswer.self, from: JSONSerialization.data(withJSONObject: raw))
        XCTAssertNil(older.notices[0].ask?.words)
    }

    /// The same values ui/test/avisos.test.ts asserts for the web view's numericId: one notice, one identifier on any path.
    func testNumericIdMatchesTheWebViewsVectors() {
        let vectors: [(String, Int)] = [
            ("", 1_083_068_130),
            ("a", 1_913_001_110),
            ("ntf_1", 635_823_443),
        ]
        for (key, id) in vectors { XCTAssertEqual(FaroNotice.numericId(key), id, key) }
        XCTAssertNotEqual(FaroNotice.numericId("ntf_1"), FaroNotice.numericId("ntf_2"))
    }

    private func ask(_ policy: String?, words: FaroLockItem.Words? = nil, labels: [String] = ["Sí", "No"]) throws -> FaroLockItem.Ask {
        var object: [String: Any] = ["id": "ask_1", "options": labels.enumerated().map { ["id": "o\($0.offset + 1)", "label": $0.element] }]
        if let policy { object["replyPolicy"] = policy }
        let data = try JSONSerialization.data(withJSONObject: object)
        return try JSONDecoder().decode(FaroLockItem.Ask.self, from: data)
    }

    func testAQuestionsButtonsAreItsOptionsLaterAndHerOwnWords() throws {
        let category = FaroNotice.category(for: try ask("text_or_choice"))
        XCTAssertEqual(category.identifier, "faro-ask-ask_1")
        XCTAssertEqual(category.actions.map(\.identifier), ["opt:o1", "opt:o2", "later", "text"])
        XCTAssertEqual(category.actions.map(\.title), ["Sí", "No", "Más tarde", "Escríbeme…"])
        XCTAssertTrue(category.actions.allSatisfy { !$0.options.contains(.authenticationRequired) })
    }

    func testTheButtonsSpeakTheLanguageTheMacSends() throws {
        let words = try JSONDecoder().decode(FaroLockItem.Words.self, from: Data(#"{"later":"Later","write":"Write to me…","send":"Answer","placeholder":"Your answer","hidden":"A question from Faro"}"#.utf8))
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(#"{"id":"ask_2","options":[{"id":"o1","label":"Delete it"},{"id":"o2","label":"Keep it"}]}"#.utf8)) as? [String: Any])
        object["words"] = ["later": words.later!, "write": words.write!, "send": words.send!, "placeholder": words.placeholder!, "hidden": words.hidden!]
        let english = try JSONDecoder().decode(FaroLockItem.Ask.self, from: JSONSerialization.data(withJSONObject: object))
        let category = FaroNotice.category(for: english)
        XCTAssertEqual(category.actions.map(\.title), ["Delete it", "Keep it", "Later", "Write to me…"])
        XCTAssertEqual(category.hiddenPreviewsBodyPlaceholder, "A question from Faro")
        let text = try XCTUnwrap(category.actions.last as? UNTextInputNotificationAction)
        XCTAssertEqual(text.textInputButtonTitle, "Answer")
        XCTAssertEqual(text.textInputPlaceholder, "Your answer")
        // «Delete it» is drawn in red, like «Borrar».
        XCTAssertTrue(category.actions[0].options.contains(.destructive))
        XCTAssertFalse(category.actions[1].options.contains(.destructive))
        XCTAssertTrue(FaroNotice.category(for: try ask(nil, labels: ["Borrar", "Cancelar la suscripción"])).actions.prefix(2).allSatisfy { $0.options.contains(.destructive) })
    }

    func testAPrivateQuestionHasOnlyItsOptionsAndEachAsksToUnlock() throws {
        let category = FaroNotice.category(for: try ask("choice_only", labels: ["Ya lo desbloqueé", "Ya lo escribí"]))
        XCTAssertEqual(category.actions.map(\.identifier), ["opt:o1", "opt:o2"])
        for a in category.actions {
            XCTAssertTrue(a.options.contains(.authenticationRequired))
            XCTAssertTrue(a.options.contains(.foreground))
        }
    }

    private func info(askId: String = "ask_1", policy: String? = nil) -> [AnyHashable: Any] {
        var faro: [String: Any] = ["askId": askId]
        if let policy { faro["replyPolicy"] = policy }
        return ["cap_extra": ["faro": faro]]
    }

    func testWhatALockScreenButtonAnswers() throws {
        let option = try XCTUnwrap(FaroLockChoice.choice(action: "opt:o2", userInfo: info(), userText: nil))
        XCTAssertEqual(option.askId, "ask_1")
        XCTAssertEqual(option.body["option"] as? String, "o2")
        XCTAssertEqual(FaroLockChoice.choice(action: "later", userInfo: info(), userText: nil)?.body["later"] as? Bool, true)
        XCTAssertEqual(FaroLockChoice.choice(action: "text", userInfo: info(), userText: "  hola  ")?.body["text"] as? String, "hola")
        XCTAssertEqual((FaroLockChoice.choice(action: "text", userInfo: info(), userText: String(repeating: "x", count: 3000))?.body["text"] as? String)?.count, 2000)
        XCTAssertNil(FaroLockChoice.choice(action: "text", userInfo: info(), userText: "   "))
        // A tap on the notification itself, or a notice that is not a question, is not an answer.
        XCTAssertNil(FaroLockChoice.choice(action: UNNotificationDefaultActionIdentifier, userInfo: info(), userText: nil))
        XCTAssertNil(FaroLockChoice.choice(action: "opt:o1", userInfo: ["cap_extra": ["faro": ["noticeId": "ntf_1"]]], userText: nil))
        // A private question is not answered with words or put off from a lock screen.
        XCTAssertNil(FaroLockChoice.choice(action: "text", userInfo: info(policy: "choice_only"), userText: "hola"))
        XCTAssertNil(FaroLockChoice.choice(action: "later", userInfo: info(policy: "choice_only"), userText: nil))
        XCTAssertNotNil(FaroLockChoice.choice(action: "opt:o1", userInfo: info(policy: "choice_only"), userText: nil))
    }

    // MARK: What the phone really showed (A114)

    func testTheLedgerKeepsEachNoticeOnceAndOnlyRecentOnes() throws {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        var ledger = FaroShownLedger()
        ledger.add(["ntf_1", "ntf_2", "ntf_1", ""], at: t0)
        XCTAssertEqual(ledger.ids, ["ntf_1", "ntf_2"])
        // A notice seen again keeps its first time; nothing duplicates.
        ledger.add(["ntf_2", "ntf_3"], at: t0.addingTimeInterval(60))
        XCTAssertEqual(ledger.ids, ["ntf_1", "ntf_2", "ntf_3"])
        XCTAssertEqual(ledger.entries[1].at, t0.timeIntervalSince1970)
        // Past its age it is forgotten (the Mac stopped offering it long before).
        ledger.add(["ntf_4"], at: t0.addingTimeInterval(FaroShownLedger.maxAge + 120))
        XCTAssertEqual(ledger.ids, ["ntf_4"])
        // And it never grows without bound: only the most recent are kept.
        var many = FaroShownLedger()
        many.add((0..<(FaroShownLedger.keep + 25)).map { "ntf_\($0)" }, at: t0)
        XCTAssertEqual(many.ids.count, FaroShownLedger.keep)
        XCTAssertEqual(many.ids.last, "ntf_\(FaroShownLedger.keep + 24)")
        // It survives the Keychain's bytes, and unreadable bytes are an empty ledger, never a crash.
        let again = FaroShownLedger.decode(ledger.encoded())
        XCTAssertEqual(again, ledger)
        XCTAssertEqual(FaroShownLedger.decode(Data("no es json".utf8)), FaroShownLedger())
        XCTAssertEqual(FaroShownLedger.decode(nil), FaroShownLedger())
    }

    func testTheExtensionsAndTheAppsLedgersAreOneRecord() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        var ext = FaroShownLedger(), app = FaroShownLedger()
        ext.add(["ntf_a", "ntf_b"], at: t0)
        app.add(["ntf_b", "ntf_c"], at: t0.addingTimeInterval(30))
        XCTAssertEqual(ext.merged(with: app).ids, ["ntf_a", "ntf_b", "ntf_c"])
    }

    /// What the Mac offers again is posted only if the phone never showed it: one it showed and she dismissed stays gone.
    func testAnOfferedNoticeIsNotPostedWhenItWasShownOrIsStillThere() {
        var ledger = FaroShownLedger()
        ledger.add(["ntf_dismissed"], at: Date())
        func shown(_ id: String, delivered: Set<String> = [], identifiers: Set<String> = []) -> Bool {
            FaroNotice.alreadyShown(id, ledger: ledger, delivered: delivered, identifiers: identifiers)
        }
        XCTAssertTrue(shown("ntf_dismissed"), "shown by the extension and dismissed: it does not come back")
        XCTAssertTrue(shown("ntf_on_screen", delivered: ["ntf_on_screen"]))
        XCTAssertTrue(shown("ntf_local", identifiers: [String(FaroNotice.numericId("ntf_local"))]), "its own identifier is on the lock screen")
        XCTAssertFalse(shown("ntf_lost"), "a push that never arrived is posted")
    }

    /// A pushed notice with Faro in front is hidden only when the web view has it; with its socket down it is shown.
    func testAPushWithFaroInFrontIsHiddenOnlyWhenTheWebViewHasTheNotice() async {
        let handled = FaroHandled()
        XCTAssertFalse(handled.contains("ntf_1"))
        let missing = await handled.wait(for: "ntf_1", timeout: 0.15)
        XCTAssertFalse(missing, "the socket is down: the web view never gets it, so the push is shown")
        handled.add(["ntf_1"])
        let has = await handled.wait(for: "ntf_1", timeout: 0.15)
        XCTAssertTrue(has)
        // The web view's own event a moment behind the push still wins.
        let late = Task { await handled.wait(for: "ntf_2", timeout: 2) }
        try? await Task.sleep(nanoseconds: 120_000_000)
        handled.add(["ntf_2"])
        let arrived = await late.value
        XCTAssertTrue(arrived)
    }

    /// B097: a sealed push the extension could not open stays as Apple's generic banner with only the sealed `f`; once
    /// the key opens it, the notice it stands for is known, so it can be cleared or replaced.
    func testAGenericBannerIsMatchedToItsNoticeOnceTheKeyOpensIt() throws {
        let key = Data(repeating: 7, count: 32)
        let payload = Data(#"{"item":{"id":"ntf_1","kind":"notice","title":"t","body":"b","level":"active","tap":{}},"badge":1}"#.utf8)
        let sealed = try AES.GCM.seal(payload, using: SymmetricKey(data: key), authenticating: FaroNotice.aad).combined!.base64EncodedString()
        func request(_ id: String, _ info: [AnyHashable: Any]) -> UNNotificationRequest {
            let c = UNMutableNotificationContent()
            c.userInfo = info
            return UNNotificationRequest(identifier: id, content: c, trigger: nil)
        }
        let generic = request("apple-1", ["f": sealed])
        let opened = request("42", ["faro_id": "ntf_2", "f": sealed])
        XCTAssertEqual(FaroNotice.sealedNotices([generic, opened], key: key), ["apple-1": "ntf_1"])
        // Without the key (a phone not yet unlocked), or with another one (rotated), nothing is matched.
        XCTAssertEqual(FaroNotice.sealedNotices([generic], key: nil), [:])
        XCTAssertEqual(FaroNotice.sealedNotices([generic], key: Data(repeating: 8, count: 32)), [:])
        XCTAssertEqual(FaroNotice.sealedNotices([request("x", [:])], key: key), [:])
    }

    /// B064: only a docked keyboard (bottom edge, full width) covers the page; a floating one reports a small frame.
    func testOnlyADockedKeyboardCoversThePage() {
        let screen = CGRect(x: 0, y: 0, width: 834, height: 1194)
        XCTAssertTrue(FaroKeyboard.isDocked(CGRect(x: 0, y: 894, width: 834, height: 300), window: screen))
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 200, y: 480, width: 320, height: 260), window: screen), "floating")
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 0, y: 700, width: 834, height: 300), window: screen), "undocked: not at the bottom edge")
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 100, y: 934, width: 320, height: 260), window: screen), "floating at the bottom")
    }

    func testDockedKeyboardUsesItsOwnWindowInSlideOverAndSplitView() {
        let window = CGRect(x: 400, y: 20, width: 414, height: 1150)
        XCTAssertTrue(FaroKeyboard.isDocked(CGRect(x: 400, y: 870, width: 414, height: 300), window: window))
        XCTAssertTrue(FaroKeyboard.isDocked(CGRect(x: 0, y: 870, width: 1024, height: 324), window: window))
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 400, y: 910, width: 320, height: 260), window: window), "floating at window bottom")
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 400, y: 300, width: 414, height: 300), window: window), "undocked")
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 0, y: 870, width: 350, height: 300), window: window), "another window")
        XCTAssertFalse(FaroKeyboard.isDocked(CGRect(x: 0, y: 1200, width: 1024, height: 300), window: window), "below this window")
    }

    /// B119: a lock-screen answer to a question that is closed or gone is not «could not send».
    func testARefusalThatMeansTheQuestionIsClosed() {
        for s in [404, 409, 410] { XCTAssertTrue(FaroLockChoice.isQuestionGone(status: s), "\(s)") }
        for s in [400, 401, 408, 422, 429, 500, 502, 0] { XCTAssertFalse(FaroLockChoice.isQuestionGone(status: s), "\(s)") }
    }
}
