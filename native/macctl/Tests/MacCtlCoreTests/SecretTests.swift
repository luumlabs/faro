import XCTest
@testable import MacCtlCore

/// A secret Faro writes for her into a password field (her Cofre's password, one she gave): how it is typed when it
/// has to be typed (SecretTyping) and how long it stays out of what the agent reads and pictures (SecretMark).
final class SecretTests: XCTestCase {
    /// A page as a secret's keys meet it: two fields, one of them holding the focus, and a moment at which the
    /// page moves it to the other (a field of its own that takes the focus a few keys after the password field did).
    private final class Page {
        var password = ""
        var trap = ""
        var focusOnPassword = true
        /// The page takes the focus away when this many keys have arrived: before the next one is looked at
        /// (`betweenKeys`), or while it is on its way, after the look that found the focus in place.
        var stealAfter = Int.max
        var betweenKeys = true
        var reportsLength = true
        /// The field counts what it holds in UTF-16 units, as a web page does, instead of in characters.
        var countsUnits = false
        /// The field keeps no more than this many characters (`maxlength`).
        var limit = Int.max
        var keys = 0

        func counted() -> Int { countsUnits ? password.utf16.count : password.count }

        func holds() -> Bool {
            if betweenKeys, keys >= stealAfter { focusOnPassword = false }
            return focusOnPassword
        }
        func key(_ character: String) {
            if !betweenKeys, keys >= stealAfter { focusOnPassword = false }
            keys += 1
            if !focusOnPassword { trap += character } else if password.count < limit { password += character }
        }
        func send(_ secret: String, base: Int? = 0) -> SecretTyping.Stop? {
            SecretTyping.send(secret.map { String($0) }, base: reportsLength ? base : nil, holds: holds, key: key,
                              holding: { $0.contains(self.counted()) }, cancelled: { false })
        }
    }

    private let secret = "S3cr3t-Faro-Prueba"

    func testASecretIsTypedWholeIntoAFieldThatKeepsTheFocus() {
        let page = Page()
        XCTAssertNil(page.send(secret))
        XCTAssertEqual(page.password, secret)
        XCTAssertEqual(page.trap, "")
        // Into what the field already held, when it is not replaced.
        let after = Page()
        after.password = "abc"
        XCTAssertNil(after.send(secret, base: 3))
        XCTAssertEqual(after.password, "abc" + secret)
    }

    /// The page moves the focus between two keys: typing stops there, and nothing reaches the other field. (Typed in
    /// one go after a single look at the focus, as it was, the rest of the secret went into it.)
    func testTypingStopsWhenThePageTakesTheFocusBetweenKeys() {
        let page = Page()
        page.stealAfter = 7
        XCTAssertEqual(page.send(secret), SecretTyping.Stop(reason: "the password field lost the focus", sent: 7, landed: 7, focused: false))
        XCTAssertEqual(page.password, String(secret.prefix(7)))
        XCTAssertEqual(page.trap, "", "nothing of the secret went elsewhere")

        let unchecked = Page()
        unchecked.stealAfter = 7
        unchecked.betweenKeys = false
        if unchecked.holds() { for character in secret { unchecked.key(String(character)) } }
        XCTAssertEqual(unchecked.trap, String(secret.dropFirst(7)), "what one look before typing lets through")
    }

    /// The focus moves while a key is on its way, after the look that found it in place: that one character lands
    /// elsewhere, the field does not grow, and typing stops saying so. One, not the rest of the secret.
    func testACharacterThatDoesNotArriveStopsTheTypingAtOne() {
        let page = Page()
        page.stealAfter = 7
        page.betweenKeys = false
        XCTAssertEqual(page.send(secret), SecretTyping.Stop(reason: "the password field did not grow by the character", sent: 8, landed: 7, focused: false))
        XCTAssertEqual(page.password, String(secret.prefix(7)))
        XCTAssertEqual(page.trap, "F", "the eighth character, and no more")
    }

    /// A field that does not say how much it holds is typed by the focus alone, and what landed is not claimed.
    func testAFieldThatDoesNotSayItsLengthIsTypedByTheFocusAlone() {
        let page = Page()
        page.reportsLength = false
        XCTAssertNil(page.send(secret))
        XCTAssertEqual(page.password, secret)
        let stolen = Page()
        stolen.reportsLength = false
        stolen.stealAfter = 3
        XCTAssertEqual(stolen.send(secret), SecretTyping.Stop(reason: "the password field lost the focus", sent: 3, landed: nil, focused: false))
        XCTAssertEqual(stolen.trap, "")
    }

    /// A field that keeps the focus and does not grow (it cuts what is typed at a length) stops the typing too, and
    /// says the character went to it, not elsewhere.
    func testAFieldThatCutsWhatIsTypedIsNotAFocusLost() {
        let page = Page()
        page.limit = 5
        XCTAssertEqual(page.send(secret), SecretTyping.Stop(reason: "the password field did not grow by the character", sent: 6, landed: 5, focused: true))
        XCTAssertEqual(page.trap, "")
    }

    /// A character that is one to her and two to the field (outside the basic plane, or a letter and its accent) is
    /// one character typed, however the field counts it.
    func testACharacterTheFieldCountsAsTwoIsStillOne() {
        let emoji = "Gato🙂Lune\u{301}9"
        for units in [false, true] {
            let page = Page()
            page.countsUnits = units
            XCTAssertNil(page.send(emoji), "\(units)")
            XCTAssertEqual(page.password, emoji)
        }
    }

    /// The focus was never there, or she stopped the agent: nothing is sent, and her stop is not the field's failure.
    func testNothingIsSentWithoutTheFocusOrAfterHerStop() {
        let page = Page()
        page.focusOnPassword = false
        XCTAssertEqual(page.send(secret), SecretTyping.Stop(reason: "the password field lost the focus", sent: 0, landed: 0, focused: false))
        XCTAssertEqual(page.password + page.trap, "")
        let stopped = Page()
        var sent = 0
        XCTAssertNil(SecretTyping.send(secret.map { String($0) }, base: 0, holds: stopped.holds, key: { stopped.key($0); sent += 1 },
                                       holding: { $0.contains(stopped.password.count) }, cancelled: { sent >= 4 }))
        XCTAssertEqual(stopped.password, "S3cr")
    }

    /// A secret Faro wrote stays private until it cannot be on screen: its field gone, and no field put in its place.
    func testASecretStaysPrivateUntilItsFieldIsGoneAndNothingTookItsPlace() {
        for document in [SecretMark.Document.none, .gone, .same, .moved] {
            for replaced in [false, true] { XCTAssertFalse(SecretMark.lifted(fieldGone: false, document: document, replaced: replaced)) }
        }
        // «Mostrar contraseña» swapped the field for a plain one where it stood: on a page, or in an app of its own.
        XCTAssertFalse(SecretMark.lifted(fieldGone: true, document: .same, replaced: true))
        XCTAssertFalse(SecretMark.lifted(fieldGone: true, document: .none, replaced: true))
        // The form is gone (signed in without leaving the document, a sheet closed): nothing takes text there now.
        XCTAssertTrue(SecretMark.lifted(fieldGone: true, document: .same, replaced: false))
        XCTAssertTrue(SecretMark.lifted(fieldGone: true, document: .none, replaced: false))
        // The tab went to another document: whatever stands there now is that page's, not the secret.
        for replaced in [false, true] {
            XCTAssertTrue(SecretMark.lifted(fieldGone: true, document: .moved, replaced: replaced))
            XCTAssertTrue(SecretMark.lifted(fieldGone: true, document: .gone, replaced: replaced))
        }
    }
}
