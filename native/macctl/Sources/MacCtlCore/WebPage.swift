import Foundation

/// Which page of the web a field belongs to, for the one decision that hangs on it: her Cofre keeps a password for a
/// site, and Faro may type it into her real browser only on that site (server/src/tools/computer.ts, cofreAction).
public enum WebPage {
    /// The browsers built on Chromium, by bundle id. Two things hold only for them: they show a page to accessibility
    /// only when asked (Engine.context asks), and a value written through accessibility reaches the page as input,
    /// events and all (Act.setValue relies on it for a secret).
    public static let chromium: Set<String> = [
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary", "org.chromium.Chromium",
        "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev", "com.microsoft.edgemac.Canary",
        "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly",
        "company.thebrowser.Browser", "company.thebrowser.dia",
        "com.operasoftware.OperaGX", "ai.perplexity.comet", "ai.perplexity.Comet",
        "com.operasoftware.Opera", "com.operasoftware.OperaNext", "com.operasoftware.OperaDeveloper",
        "com.vivaldi.Vivaldi", "com.vivaldi.Vivaldi.snapshot",
    ]

    /// Every browser Faro knows by its bundle id: Chromium's, WebKit's and Gecko's. Enough to read one with care (the
    /// page a window shows is told to the server, which hides a password manager's: Engine.state), since taking an
    /// app for a browser there only hides more. Not enough to hand it a password: see `signed`.
    public static let browsers: Set<String> = chromium.union([
        "com.apple.Safari", "com.apple.SafariTechnologyPreview",
        "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "org.mozilla.nightly",
        "com.duckduckgo.macos.browser",
        "app.zen-browser.zen", "app.zen-browser.zen-beta", "app.zen-browser.zen-twilight",
        "com.kagi.kagimacOS", "com.kagi.kagimacOS.RC",
        "org.torproject.torbrowser", "io.gitlab.librewolf-community",
    ])

    public static func isBrowser(_ bundleId: String?) -> Bool { bundleId.map(browsers.contains) ?? false }
    public static func isChromium(_ bundleId: String?) -> Bool { bundleId.map(chromium.contains) ?? false }

    /// Developer ID Application, issued by Apple to `team`, for the program that calls itself `id`.
    private static func developerId(_ id: String, team: String) -> (String, String) {
        (id, "identifier \"\(id)\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists"
            + " and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"\(team)\"")
    }

    /// The browsers her Cofre's password for a site may be written into, each with the code requirement its running
    /// process must satisfy. A bundle id is what a program says of itself: any program can call itself
    /// `com.apple.Safari`, show a web area with the address of her bank and a password field, and wait. Only in the
    /// browser its maker signed is an AXWebArea a page of the web whose URL the app vouches for.
    ///
    /// Each team here was read off a copy installed on a Mac (`codesign -d -r-`), never taken from memory: Safari is
    /// Apple's own; Chrome's designated requirement names its four channels under Google's team; DuckDuckGo's its
    /// one. A browser of `browsers` that is missing here is read like the others and gets no password from the Cofre
    /// until its team is checked the same way.
    public static let signed: [String: String] = Dictionary(uniqueKeysWithValues: [
        ("com.apple.Safari", "identifier \"com.apple.Safari\" and anchor apple"),
        developerId("com.google.Chrome", team: "EQHXZ8M8AV"),
        developerId("com.google.Chrome.beta", team: "EQHXZ8M8AV"),
        developerId("com.google.Chrome.dev", team: "EQHXZ8M8AV"),
        developerId("com.google.Chrome.canary", team: "EQHXZ8M8AV"),
        developerId("com.duckduckgo.macos.browser", team: "HKE973VLUW"),
    ])

    /// The requirement the process of the browser `bundleId` must satisfy, or nil when it is not one a password goes to.
    public static func requirement(for bundleId: String?) -> String? { bundleId.flatMap { signed[$0] } }

    /// The running process `pid`, which says it is `bundleId`, is that browser as its maker signed it.
    public static func isSigned(pid: pid_t, bundleId: String?) -> Bool {
        requirement(for: bundleId).map { CuaTrust.processSatisfies(pid, requirement: $0) } ?? false
    }

    /// `scheme://host[:port]` of a page's URL, and nothing else of it: the path and the query can carry tokens, and
    /// the site is all the Cofre is asked about. Nil for what is not a page served by a host (`file:`, `about:`,
    /// `data:`, `blob:`…) or cannot be read as one. The host is lowercased and kept as the URL encodes it (an
    /// international name stays in its ASCII form), and the scheme's own port is left out, so two URLs of the same
    /// origin always give the same text.
    public static func origin(of url: String?) -> String? {
        guard let url, let parts = URLComponents(string: url.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parts.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = parts.encodedHost?.lowercased(), !host.isEmpty, !host.contains("%")
        else { return nil }
        let port = parts.port.flatMap { $0 == (scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    /// The site a field is on when every document around it is of that site: `urls` are the addresses of its web
    /// areas, its own document first and the tab's page last. A password is the site's own only there. In a frame
    /// of X inside a page of someone else, the page around it decides what she sees, where her clicks go and which
    /// field holds the focus while the frame is typed into, so the frame's origin alone says nothing; and a
    /// document without an origin in between (`about:blank`, a local file) is not vouched for by anyone. Nil then,
    /// and when there is no document at all.
    public static func sameOrigin(_ urls: [String?]) -> String? {
        let origins = urls.map(origin(of:))
        guard let first = origins.first ?? nil, origins.allSatisfy({ $0 == first }) else { return nil }
        return first
    }

    /// Where a window's page is, for the server to tell a password manager's from any other (Engine.state): its
    /// origin when a host serves it; `scheme://host` for a page of the browser itself or of one of its extensions
    /// (`chrome://password-manager`, `chrome-extension://…`); `about:` with its name (`about:logins`); the scheme
    /// alone for the rest (`file:`, `data:`, `blob:`), whose remainder is a path of hers or the content itself. Never
    /// a path or a query. Nil when there is no address to read.
    public static func place(of url: String?) -> String? {
        if let origin = origin(of: url) { return origin }
        guard let url = url?.trimmingCharacters(in: .whitespacesAndNewlines),
              let colon = url.firstIndex(of: ":"), colon != url.startIndex else { return nil }
        let scheme = url[..<colon].lowercased()
        guard scheme.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "+-.".contains($0)) }) else { return nil }
        let rest = url[url.index(after: colon)...]
        let end = rest.firstIndex(where: { "/?#".contains($0) }) ?? rest.endIndex
        if scheme == "about" { return "about:" + rest[..<end].lowercased() }
        guard !["http", "https", "file", "data", "blob", "javascript"].contains(scheme), rest.hasPrefix("//") else { return scheme + ":" }
        let authority = rest.dropFirst(2)
        let host = authority[..<(authority.firstIndex(where: { "/?#".contains($0) }) ?? authority.endIndex)].lowercased()
        return host.isEmpty || host.contains("@") ? scheme + ":" : "\(scheme)://\(host)"
    }
}
