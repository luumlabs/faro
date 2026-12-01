import XCTest
import Security
@testable import MacCtlCore

/// Whose page a web field is on: what her Cofre's password for a site is chosen by, and checked against again where
/// it is written (Engine.pageOrigin, Engine.requirePage).
final class WebPageTests: XCTestCase {
    /// Only the site: what comes after the host can carry a token and is never said.
    func testOriginIsSchemeHostAndPortOnly() {
        XCTAssertEqual(WebPage.origin(of: "https://github.com/settings/security?token=abc#frag"), "https://github.com")
        XCTAssertEqual(WebPage.origin(of: "https://github.com"), "https://github.com")
        XCTAssertEqual(WebPage.origin(of: "  https://github.com/login \n"), "https://github.com")
        XCTAssertEqual(WebPage.origin(of: "http://127.0.0.1:8080/x.html"), "http://127.0.0.1:8080")
        XCTAssertEqual(WebPage.origin(of: "http://[::1]:8080/"), "http://[::1]:8080")
    }

    /// The same origin always reads the same: case, and the scheme's own port, do not make two.
    func testOneTextPerOrigin() {
        XCTAssertEqual(WebPage.origin(of: "HTTPS://GitHub.COM:443/Login"), "https://github.com")
        XCTAssertEqual(WebPage.origin(of: "http://example.com:80/"), "http://example.com")
        // Another port is another origin, and so is the other scheme on the first one's port.
        XCTAssertEqual(WebPage.origin(of: "https://github.com:8443/"), "https://github.com:8443")
        XCTAssertEqual(WebPage.origin(of: "http://github.com:443/"), "http://github.com:443")
        XCTAssertNotEqual(WebPage.origin(of: "http://github.com/"), WebPage.origin(of: "https://github.com/"))
    }

    /// The host is the one the browser would connect to, not one written to look like it.
    func testTheHostIsTheRealOne() {
        XCTAssertEqual(WebPage.origin(of: "https://github.com@evil.example/login"), "https://evil.example")
        XCTAssertEqual(WebPage.origin(of: "https://user:pass@evil.example:444/"), "https://evil.example:444")
        XCTAssertEqual(WebPage.origin(of: "https://github.com.evil.example/"), "https://github.com.evil.example")
        XCTAssertEqual(WebPage.origin(of: "https://evil.example/https://github.com/"), "https://evil.example")
        // An international name stays in the ASCII form the browser resolves, so a look-alike never equals the real one.
        XCTAssertEqual(WebPage.origin(of: "https://xn--gthub-cta.com/"), "https://xn--gthub-cta.com")
        XCTAssertNotEqual(WebPage.origin(of: "https://gíthub.com/"), "https://github.com")
    }

    /// What is not a page served by a host has no origin: nothing to match a site with.
    func testNoOriginWithoutAHost() {
        for url in ["file:///Users/ana/login.html", "about:blank", "about:srcdoc", "data:text/html,<input type=password>",
                    "blob:https://github.com/1b2c", "javascript:void(0)", "chrome://settings/passwords", "safari-resource:/x",
                    "ftp://github.com/", "github.com/login", "//github.com/login", "https://", "https:///login", "", "   "] {
            XCTAssertNil(WebPage.origin(of: url), url)
        }
        XCTAssertNil(WebPage.origin(of: nil))
    }

    /// The browsers are named one by one: a page inside any other app says nothing about who reads its fields.
    func testOnlyTheBrowsersAreBrowsers() {
        for b in ["com.google.Chrome", "com.apple.Safari", "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser",
                  "org.mozilla.firefox", "com.duckduckgo.macos.browser", "com.operasoftware.Opera", "com.vivaldi.Vivaldi",
                  "com.google.Chrome.beta", "com.google.Chrome.canary", "com.apple.SafariTechnologyPreview"] {
            XCTAssertTrue(WebPage.isBrowser(b), b)
        }
        // Apps that draw themselves with a web view, a mail app, a look-alike id, another case, nothing.
        for b in ["com.tinyspeck.slackmacgap", "com.microsoft.VSCode", "com.apple.mail", "com.faro.desktop", "com.github.Electron",
                  "com.google.Chrome.evil", "com.google.chrome", "com.apple.Safari.helper", "org.mozilla.thunderbird", ""] {
            XCTAssertFalse(WebPage.isBrowser(b), b)
        }
        XCTAssertFalse(WebPage.isBrowser(nil))
    }

    /// A password goes only to a browser whose maker's signature its running process carries: each one named with
    /// its own identifier and its maker's certificate, and none that was not checked on an installed copy.
    func testOnlyASignedBrowserGetsAPassword() throws {
        XCTAssertEqual(Set(WebPage.signed.keys), ["com.apple.Safari", "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev",
                                                  "com.google.Chrome.canary", "com.duckduckgo.macos.browser"])
        XCTAssertTrue(Set(WebPage.signed.keys).isSubset(of: WebPage.browsers))
        XCTAssertEqual(WebPage.requirement(for: "com.apple.Safari"), "identifier \"com.apple.Safari\" and anchor apple")
        XCTAssertEqual(WebPage.requirement(for: "com.google.Chrome"),
                       "identifier \"com.google.Chrome\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"EQHXZ8M8AV\"")
        for (id, requirement) in WebPage.signed {
            XCTAssertTrue(requirement.hasPrefix("identifier \"\(id)\" and anchor apple"), id)
            var compiled: SecRequirement?
            XCTAssertEqual(SecRequirementCreateWithString(requirement as CFString, [], &compiled), errSecSuccess, id)
        }
        // Known as browsers, read as browsers, and given no password: nobody checked who signs them.
        for id in ["org.mozilla.firefox", "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser", "com.apple.SafariTechnologyPreview"] {
            XCTAssertTrue(WebPage.isBrowser(id), id)
            XCTAssertNil(WebPage.requirement(for: id), id)
            XCTAssertFalse(WebPage.isSigned(pid: getpid(), bundleId: id), id)
        }
        XCTAssertNil(WebPage.requirement(for: nil))
        XCTAssertNil(WebPage.requirement(for: "com.apple.Safari.helper"))
    }

    /// A program that calls itself Safari is not Safari: neither one Apple signed under another name, nor one
    /// anybody signed with Safari's name.
    func testAProgramThatCallsItselfSafariIsNotSafari() throws {
        let folder = NSTemporaryDirectory() + "faro-web-page-\(UUID().uuidString.prefix(12))"
        XCTAssertEqual(mkdir(folder, 0o700), 0)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        func running(_ path: String) throws -> Process {
            let child = Process()
            child.executableURL = URL(fileURLWithPath: path)
            child.arguments = ["5"]
            try child.run()
            return child
        }
        let apple = try running("/bin/sleep")
        defer { apple.terminate() }
        XCTAssertTrue(WebPage.isBrowser("com.apple.Safari"), "its word for itself is all the old check asked")
        XCTAssertFalse(WebPage.isSigned(pid: apple.processIdentifier, bundleId: "com.apple.Safari"), "Apple's, but not Safari")
        XCTAssertFalse(WebPage.isSigned(pid: apple.processIdentifier, bundleId: "com.google.Chrome"))

        // Signed by nobody (ad hoc) with Safari's identifier, as anyone can do.
        let fake = folder + "/Safari"
        try FileManager.default.copyItem(atPath: "/bin/sleep", toPath: fake)
        let sign = Process()
        sign.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        sign.arguments = ["--force", "--sign", "-", "--identifier", "com.apple.Safari", fake]
        sign.standardError = FileHandle.nullDevice
        try sign.run()
        sign.waitUntilExit()
        try XCTSkipUnless(sign.terminationStatus == 0, "codesign is not available here")
        let impostor = try running(fake)
        defer { impostor.terminate() }
        XCTAssertTrue(CuaTrust.processSatisfies(impostor.processIdentifier, requirement: "identifier \"com.apple.Safari\""), "it does carry the name")
        XCTAssertFalse(WebPage.isSigned(pid: impostor.processIdentifier, bundleId: "com.apple.Safari"))
    }

    /// A field is its site's only when every document around it is of that site: a frame of X in a page of another
    /// is not X's page.
    func testAFrameInsideAnotherSitesPageHasNoSite() {
        XCTAssertEqual(WebPage.sameOrigin(["https://x.com/i/flow/login"]), "https://x.com")
        XCTAssertEqual(WebPage.sameOrigin(["https://x.com/login", "https://x.com/home?a=1"]), "https://x.com")
        XCTAssertEqual(WebPage.sameOrigin(["HTTPS://X.com:443/login", "https://x.com/"]), "https://x.com")
        // The login of X framed by someone else's page, however deep, and whoever is outermost.
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "https://evil.example/"]))
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "https://x.com/embed", "https://evil.example/"]))
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "https://evil.example/", "https://x.com/"]))
        // A subdomain, the other scheme and another port are other origins.
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "https://ads.x.com/"]))
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "http://x.com/"]))
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "https://x.com:8443/"]))
        // A document nobody vouches for, around the field or as its own, and no document at all.
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", "about:blank", "https://x.com/"]))
        XCTAssertNil(WebPage.sameOrigin(["about:srcdoc", "https://x.com/"]))
        XCTAssertNil(WebPage.sameOrigin(["https://x.com/login", nil]))
        XCTAssertNil(WebPage.sameOrigin([nil]))
        XCTAssertNil(WebPage.sameOrigin([]))
    }

    /// Where a page is, for the server to tell a password manager's: never more than who serves it.
    func testAPlaceIsNeverAPathOrAQuery() {
        XCTAssertEqual(WebPage.place(of: "https://pass.proton.me/u/0/share/abc/item/def?token=1#x"), "https://pass.proton.me")
        XCTAssertEqual(WebPage.place(of: "http://127.0.0.1:8080/x.html"), "http://127.0.0.1:8080")
        XCTAssertEqual(WebPage.place(of: "chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde/popup.html#/item/1"), "chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde")
        XCTAssertEqual(WebPage.place(of: "moz-extension://0a1b2c3d-0000/popup.html"), "moz-extension://0a1b2c3d-0000")
        XCTAssertEqual(WebPage.place(of: "safari-web-extension://ABCDEF01-2345/popup.html?x=1"), "safari-web-extension://abcdef01-2345")
        XCTAssertEqual(WebPage.place(of: "chrome://password-manager/passwords?q=banco"), "chrome://password-manager")
        XCTAssertEqual(WebPage.place(of: "CHROME://Settings/"), "chrome://settings")
        XCTAssertEqual(WebPage.place(of: "about:logins?filter=x"), "about:logins")
        XCTAssertEqual(WebPage.place(of: "about:blank"), "about:blank")
        // The rest of these is a path of hers, or the content itself.
        XCTAssertEqual(WebPage.place(of: "file:///Users/ana/Documents/claves.html"), "file:")
        XCTAssertEqual(WebPage.place(of: "data:text/html,<input value=secreto>"), "data:")
        XCTAssertEqual(WebPage.place(of: "blob:https://github.com/1b2c"), "blob:")
        XCTAssertEqual(WebPage.place(of: "javascript:alert('secreto')"), "javascript:")
        XCTAssertEqual(WebPage.place(of: "https://"), "https:")
        XCTAssertEqual(WebPage.place(of: "custom://user:pass@host/x"), "custom:")
        for url in ["", "   ", "github.com/login", ":x", "no scheme here", "a b://c"] { XCTAssertNil(WebPage.place(of: url), url) }
        XCTAssertNil(WebPage.place(of: nil))
    }

    /// Chromium's are browsers too, and neither Safari nor Firefox is one of them: only there is a secret written
    /// through accessibility instead of typed.
    func testChromiumIsAPartOfTheBrowsers() {
        XCTAssertTrue(WebPage.chromium.isSubset(of: WebPage.browsers))
        for b in ["com.google.Chrome", "com.brave.Browser", "com.microsoft.edgemac", "company.thebrowser.Browser", "org.chromium.Chromium"] {
            XCTAssertTrue(WebPage.isChromium(b), b)
        }
        for b in ["com.apple.Safari", "org.mozilla.firefox", "com.duckduckgo.macos.browser", "com.apple.TextEdit"] {
            XCTAssertFalse(WebPage.isChromium(b), b)
        }
        XCTAssertFalse(WebPage.isChromium(nil))
    }
}
