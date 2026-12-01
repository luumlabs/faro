import XCTest
@testable import MacCtlCore

final class OverlayTextTests: XCTestCase {
    func testTheMacsLanguageDecidesAndAnythingButSpanishIsEnglish() {
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["es-ES", "en-US"]), .es)
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["es"]), .es)
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["es-419"]), .es)
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["en-GB", "es-ES"]), .en)
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["fr-FR", "es-ES"]), .en)
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["de"]), .en)
        // A language that only starts with the letters of another is not it (Estonian is not Spanish).
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: ["et-EE"]), .en)
        XCTAssertEqual(OverlayLanguage.resolve(override: nil, preferred: []), .en)
        // MACCTL_LANG names it outright; a value it does not know leaves the Mac's language.
        XCTAssertEqual(OverlayLanguage.resolve(override: "es", preferred: ["en-US"]), .es)
        XCTAssertEqual(OverlayLanguage.resolve(override: "EN", preferred: ["es-ES"]), .en)
        XCTAssertEqual(OverlayLanguage.resolve(override: "klingon", preferred: ["es-ES"]), .es)
    }

    func testEveryStringSaysItselfInBothLanguages() {
        for key in OverlayText.allCases {
            let es = key.text(.es), en = key.text(.en)
            XCTAssertFalse(es.isEmpty, "\(key) has no Spanish")
            XCTAssertFalse(en.isEmpty, "\(key) has no English")
            XCTAssertNotEqual(es, en, "\(key) is the same in both languages")
            // The English text never keeps a Spanish word of the pill (the bug: English users read Spanish at the Stop button).
            for spanish in ["Faro está", "Parar", "Esc para", "Devolver", "Tienes", "agente está"] {
                XCTAssertFalse(en.contains(spanish), "\(key) in English still says «\(spanish)»")
            }
        }
        XCTAssertEqual(OverlayText.pillStop.text(.en), "Stop")
        XCTAssertEqual(OverlayText.pillStop.text(.es), "Parar")
    }
}

final class PillFadeTests: XCTestCase {
    func testAnActionThatBeginsDuringTheFadeOutKeepsThePillOnScreen() {
        var fade = PillFade()
        let token = fade.hide()
        // It is still `isVisible` (fading): the old check took that for «shown» and did nothing.
        XCTAssertTrue(fade.show(visible: true), "the pill on its way out is brought back")
        XCTAssertEqual(fade.ended(token, acting: true), .superseded, "the fade that was cancelled does not decide")
        XCTAssertFalse(fade.fadingOut)
        XCTAssertFalse(fade.show(visible: true), "a pill fully shown is left alone")
    }

    func testAFadeOutThatNothingInterruptedTakesThePillOffTheScreen() {
        var fade = PillFade()
        XCTAssertTrue(fade.show(visible: false), "hidden: brought in")
        let token = fade.hide()
        XCTAssertEqual(fade.ended(token, acting: false), .remove)
        // Acting without anything having brought it back: never left at nothing.
        let second = fade.hide()
        XCTAssertEqual(fade.ended(second, acting: true), .restore)
    }

    func testOnlyTheLastFadeDecides() {
        var fade = PillFade()
        let first = fade.hide()
        _ = fade.show(visible: true)
        let second = fade.hide()
        XCTAssertEqual(fade.ended(first, acting: false), .superseded)
        XCTAssertEqual(fade.ended(second, acting: false), .remove)
    }
}

final class NumericValueTests: XCTestCase {
    func testPlainNumbersAndADecimalCommaAreNumbers() {
        XCTAssertEqual(NumericValue.parse("50", min: 0, max: 100), 50)
        XCTAssertEqual(NumericValue.parse(" 0,5 ", min: 0, max: 1), 0.5)
        XCTAssertEqual(NumericValue.parse("12.5", min: nil, max: nil), 12.5)
        XCTAssertEqual(NumericValue.parse("-3", min: nil, max: nil), -3)
        XCTAssertEqual(NumericValue.parse("1,234.5", min: nil, max: nil), 1234.5)
        XCTAssertEqual(NumericValue.parse("0", min: 0, max: 1), 0)
    }

    func testAPercentageIsAPlaceInTheControlsRange() {
        XCTAssertEqual(NumericValue.parse("50%", min: 0, max: 1), 0.5)
        XCTAssertEqual(NumericValue.parse("25 %", min: 0, max: 8), 2)
        XCTAssertEqual(NumericValue.parse("100%", min: 10, max: 20), 20)
        XCTAssertNil(NumericValue.parse("50%", min: nil, max: nil), "no range to take a percentage of")
    }

    func testWhatIsNoNumberIsNeverZero() {
        for text in ["", "  ", "alto", "medio", "%", "1,2,3x", "nan", "inf", "١٢", "--"] {
            XCTAssertNil(NumericValue.parse(text, min: 0, max: 100), "«\(text)»")
        }
    }
}

final class TypingRouteTests: XCTestCase {
    func testOnlyAnOrdinaryFieldIsTypedOnThePageWhateverTheTextIs() {
        XCTAssertTrue(TypingRoute.ordinaryField(secureField: false, pinnedToPage: false))
        XCTAssertFalse(TypingRoute.ordinaryField(secureField: true, pinnedToPage: false), "a password field keeps its own route")
        XCTAssertFalse(TypingRoute.ordinaryField(secureField: false, pinnedToPage: true), "a secret pinned to a page goes to that page's password field or nowhere")
    }
}
