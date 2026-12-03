import Darwin
import FaroSecureCore
import UIKit
import WebKit
import XCTest
@testable import App

/// Run against a disposable packaged base and a disposable simulator. The host driver backgrounds and reopens the app.
final class LinuxBaseTests: XCTestCase {
    private struct Fixture: Decodable {
        let controlPort: UInt16
        let code: String
        let message: String
        let backgroundSeconds: TimeInterval?
        let offlineOnReturn: Bool?
        let diagnosePath: Bool?
        let interruptMobileTunnel: Bool?
        let desktop: Bool?
        let captureDesktop: Bool?
        let sharedEditor: Bool?
        let branchNavigation: Bool?
    }

    @MainActor func testPairResumeAndSendToLinux() async throws {
        let documents = try XCTUnwrap(FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first)
        let input = documents.appendingPathComponent("faro-linux-fixture.json")
        try XCTSkipUnless(FileManager.default.fileExists(atPath: input.path), "Requires a disposable base and simulator.")
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: input))
        try FileManager.default.removeItem(at: input)
        let items = SecureItems()
        guard try !items.hasDeviceSession(), FaroStore.distribution == "github" else {
            throw TestError.invalidFixture
        }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = try XCTUnwrap(scene.windows.first(where: { $0.isKeyWindow }))
        let bridge = FaroBridgeViewController()
        window.rootViewController = bridge
        window.makeKeyAndVisible()
        let web = try XCTUnwrap(bridge.webView)

        func fixtureTransport(_ symbolName: String) async -> Bool {
            #if targetEnvironment(simulator)
            return await Task.detached {
                typealias Operation = @convention(c) () -> Int32
                guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), symbolName) else { return false }
                return unsafeBitCast(symbol, to: Operation.self)() == 1
            }.value
            #else
            return false
            #endif
        }

        func diagnosePathIfRequested() async throws {
            let request = documents.appendingPathComponent("faro-path-request")
            guard FileManager.default.fileExists(atPath: request.path) else { return }
            let input = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: request))
            try FileManager.default.removeItem(at: request)
            guard let paired = input["paired"], let ip = input["ip"] else { throw TestError.invalidFixture }
            let raw = try await web.callAsyncJavaScript("""
              const plugin = Capacitor.Plugins.FaroTailscale;
              async function probe(host) {
                let stage = 'forwarder';
                const started = performance.now();
                let timer, readTimer;
                const abort = new AbortController();
                const expired = new Promise((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(Error()); }, 6500); });
                const run = async () => {
                  const endpoint = await plugin.connect({host, port: 80});
                  if (abort.signal.aborted || !endpoint.secret || !Number.isInteger(endpoint.localPort)) throw Error();
                  stage = 'http';
                  const url = new URL('http://127.0.0.1:' + endpoint.localPort + '/api/health');
                  url.searchParams.set('_ft', endpoint.secret);
                  readTimer = setTimeout(() => abort.abort(), 4500);
                  const resp = await fetch(url, {cache: 'no-store', signal: abort.signal});
                  const data = await resp.json().catch(() => null);
                  return {stage: 'http', status: resp.status, faro: data?.name === 'Faro' && data?.ok === true};
                };
                try { return {...(await Promise.race([run(), expired])), ms: Math.round(performance.now() - started)}; }
                catch { return {stage, status: 0, faro: false, ms: Math.round(performance.now() - started)}; }
                finally { clearTimeout(timer); clearTimeout(readTimer); abort.abort(); }
              }
              const status = (async () => {
                let timer;
                try {
                  const s = await Promise.race([plugin.status(), new Promise((_, reject) => { timer = setTimeout(reject, 1500); })]);
                  return {state: s.state, forwarders: s.forwarders.length, hasAddress: !!s.ips?.length};
                } catch { return {state: 'unavailable', forwarders: 0, hasAddress: false}; }
                finally { clearTimeout(timer); }
              })();
              const [named, numeric, native] = await Promise.all([probe(paired), probe(ip), status]);
              return JSON.stringify({paired: named, ip: numeric, native});
              """, arguments: ["paired": paired, "ip": ip], in: nil, contentWorld: .page) as? String
            guard let raw, var result = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any] else {
                throw TestError.invalidFixture
            }
            #if targetEnvironment(simulator)
            let metrics: Data? = await Task.detached {
                typealias FixtureMetrics = @convention(c) (UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>?
                guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "FaroTsnetFixtureMetrics") else { return nil }
                let measure = unsafeBitCast(symbol, to: FixtureMetrics.self)
                return ip.withCString { address in
                    guard let response = measure(address) else { return nil }
                    defer { free(response) }
                    return Data(bytes: response, count: strlen(response))
                }
            }.value
            if let metrics { result["pathMetrics"] = try JSONSerialization.jsonObject(with: metrics) }
            #endif
            try JSONSerialization.data(withJSONObject: result).write(to: documents.appendingPathComponent("faro-path-result"), options: .atomic)
        }

        func waitFor(_ condition: String, _ description: String, seconds: TimeInterval = 30, resumePhase: String? = nil) async throws {
            let deadline = ProcessInfo.processInfo.systemUptime + seconds
            var nextSample: TimeInterval = 0
            while ProcessInfo.processInfo.systemUptime < deadline {
                if fixture.diagnosePath == true, resumePhase != nil { try await diagnosePathIfRequested() }
                if (try? await web.evaluateJavaScript(condition)) as? Bool == true { return }
                if let phase = resumePhase, ProcessInfo.processInfo.systemUptime >= nextSample {
                    nextSample = ProcessInfo.processInfo.systemUptime + 1
                    let sample = try await web.callAsyncJavaScript("""
                      const composer = document.querySelector('form.composer textarea');
                      return JSON.stringify({phase, visible: !document.hidden, online: navigator.onLine,
                        blocked: !!document.querySelector('.stage[inert]'), paired: !document.querySelector('.wl-setup'),
                        composer: !!composer, draft: !!composer?.value, send: !!document.querySelector('form.composer button.send:not(:disabled)'),
                        ...window.faroResumeCounters});
                      """, arguments: ["phase": phase], in: nil, contentWorld: .page) as? String
                    if let sample { try Data(sample.utf8).write(to: documents.appendingPathComponent("faro-resume-sample"), options: .atomic) }
                }
                try await Task.sleep(for: .milliseconds(150))
            }
            let state = (try? await web.evaluateJavaScript("""
              JSON.stringify({topicsOpen: document.querySelector('.who')?.getAttribute('aria-expanded'),
                trunk: document.querySelector('.tree-home')?.getAttribute('aria-current'), branchCount: document.querySelectorAll('.tree-branches .sheet-item').length,
                focusedBranch: !!document.querySelector('.trunk-return'), writable: !!document.querySelector('.composer textarea:not(:disabled)'),
                desktop: !!document.querySelector('.guest-open'), status: document.querySelector('.guest-desk p')?.textContent,
                title: document.querySelector('.guest-window')?.textContent, requests: window.desktopTestStatuses})
              """)) as? String
            XCTFail(description + " " + (state ?? ""))
            throw TestError.timeout
        }
        func typeIn(_ selector: String, _ text: String) async throws {
            _ = try await web.callAsyncJavaScript("""
                const field = document.querySelector(selector);
                const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
                set.call(field, text);
                field.dispatchEvent(new Event('input', {bubbles: true}));
                """, arguments: ["selector": selector, "text": text], in: nil, contentWorld: .page)
        }
        try await waitFor("!!document.querySelector('.wl-setup')", "The pairing screen did not open.")
        // The only test-specific transport setting is the coordinator. The app performs the actual pairing.
        let running = try await web.callAsyncJavaScript("""
            const s = await Capacitor.Plugins.FaroTailscale.start({hostname:'faro-mobile-qa', controlURL:control, verbose:diagnostic});
            return s.state;
            """, arguments: ["control": "http://127.0.0.1:\(fixture.controlPort)", "diagnostic": fixture.diagnosePath == true], in: nil, contentWorld: .page) as? String
        XCTAssertEqual(running, "running")
        _ = try await web.evaluateJavaScript("document.querySelector('.wl-buttons button:not(.primary)').click()")
        try await waitFor("!!document.querySelector('.wl-code')", "The code field did not open.")
        try await typeIn(".wl-code", fixture.code)
        _ = try await web.evaluateJavaScript("document.querySelector('form.wl-form button[type=submit], form .wl-go[type=submit]').click()")
        try await waitFor("!!document.querySelector('button.place')", "The app did not reach the paired home screen.", seconds: 65)
        let chatTab = "[...document.querySelectorAll('button.place')].find(b => b.textContent.trim() === 'Faro' && b.getClientRects().length)"
        try await click(chatTab)
        try await waitFor("!!document.querySelector('form.composer textarea:not(:disabled)')", "The chat did not become writable.")
        func click(_ expression: String) async throws {
            try await waitFor("(() => { const el = (\(expression)); if (!el || el.disabled || el.closest('[inert]') || !el.getClientRects().length) return false; el.click(); return true })()", "The control did not become available: \(expression).")
        }
        func button(_ english: String, _ spanish: String) -> String {
            "[...document.querySelectorAll('dialog.guest-desk button')].find(b=>[\'\(english)\',\'\(spanish)\'].includes(b.textContent.trim()))"
        }
        if fixture.branchNavigation == true {
            let navigation = try await verifyVisibleNavigation(in: web)
            let topics = "document.querySelector('button.who')"
            let newBranch = "[...document.querySelectorAll('.sheet-new button')].find(b => ['Nueva rama', 'New branch'].includes(b.textContent.trim()))"
            let trunk = "document.querySelector('.tree-home[aria-current=page]')"
            try await waitFor("!document.querySelector('.stage[inert]') && /tronco|trunk/i.test(document.querySelector('button.who .who-title')?.textContent ?? '')", "The unified conversation did not finish loading.")
            try await typeIn("form.composer textarea:not(:disabled)", "Faro trunk draft")
            try await click(topics)
            try await waitFor("!!(\(trunk))", "The trunk was not the default.")
            try await click(newBranch)
            try await waitFor("!!document.querySelector('.trunk-return')", "Creating a branch did not open it.")
            try await waitFor("document.querySelector('form.composer textarea:not(:disabled)')?.value === ''", "The branch opened with the trunk draft.")
            try await typeIn("form.composer textarea:not(:disabled)", "Faro branch draft")
            try await click("document.querySelector('.trunk-return')")
            try await waitFor("!document.querySelector('.trunk-return') && document.querySelector('form.composer textarea:not(:disabled)')?.value === 'Faro trunk draft'", "The branch draft appeared in the trunk.")
            try await click(topics)
            try await waitFor("!!(\(trunk)) && !!document.querySelector('.tree-branches .sheet-item')", "The trunk and new branch were not listed together.")
            try navigation.write(to: documents.appendingPathComponent("faro-branches-visible"), options: .atomic)
            let receipt = documents.appendingPathComponent("faro-branches-captured")
            let deadline = ProcessInfo.processInfo.systemUptime + 30
            while !FileManager.default.fileExists(atPath: receipt.path) && ProcessInfo.processInfo.systemUptime < deadline {
                try await Task.sleep(for: .milliseconds(150))
            }
            XCTAssertTrue(FileManager.default.fileExists(atPath: receipt.path))
            try await click("document.querySelector('.tree-branches .sheet-item')")
            try await waitFor("!!document.querySelector('.trunk-return') && document.querySelector('form.composer textarea')?.value === 'Faro branch draft'", "Reopening the branch did not restore its draft.")
            try await click("document.querySelector('.trunk-return')")
            try await waitFor("!document.querySelector('.trunk-return') && document.querySelector('form.composer textarea:not(:disabled)')?.value === 'Faro trunk draft'", "Returning to the trunk did not restore its composer.")
        }
        try await typeIn("form.composer textarea", fixture.message)
        if fixture.desktop == true {
            // Record HTTP status codes only. Never retain endpoints, headers, query strings or screenshots of pairing.
            _ = try await web.evaluateJavaScript("""
                (() => { const real = window.fetch; window.desktopTestStatuses = []; window.desktopReads = 0;
                  window.fetch = async function(...args) {
                    const result = await real.apply(this, args);
                    if (String(args[0]).includes('/api/guest-desktop/')) {
                      if (result.ok && !args[1]?.method?.match(/POST/i)) window.desktopReads++;
                      window.desktopTestStatuses.push(result.status); window.desktopTestStatuses = window.desktopTestStatuses.slice(-3);
                    }
                    return result;
                  }; return true; })()
                """)
            try await click("document.querySelector('.guest-open')")
            try await click(button("Take control", "Tomar el control"))
            if fixture.sharedEditor == true {
                try await waitFor("!!document.querySelector('.guest-image img')?.naturalWidth && !!document.querySelector('#guest-text')", "The shared monitor and paste permission did not reach iOS.")
                let title = try await web.evaluateJavaScript("document.querySelector('#guest-heading')?.textContent") as? String
                XCTAssertTrue(["Shared PC screen", "Pantalla compartida del PC"].contains(title ?? ""))
                let openEditor = try await web.evaluateJavaScript("!!(" + button("Open editor", "Abrir editor") + ")") as? Bool
                XCTAssertEqual(openEditor, false)
                try await typeIn("#guest-text", "Faro móvil · árbol y café 🎨")
                try await click(button("Insert text", "Insertar texto"))
                try await waitFor("document.querySelector('#guest-text')?.value === ''", "The share did not accept the paste.")
                try Data().write(to: documents.appendingPathComponent("faro-shared-paste"), options: .atomic)
            } else {
                try await click(button("Open editor", "Abrir editor"))
                try await waitFor("document.querySelector('.guest-window')?.textContent.toLowerCase().includes('mousepad')", "The live image did not reach the editor.")
                try await typeIn("#guest-text", "Faro móvil · árbol y café")
                try await click(button("Insert text", "Insertar texto"))
                try await waitFor("document.querySelector('.guest-window')?.textContent.includes('*')", "The editor did not receive the text.")
                try await click(button("Save", "Guardar"))
                try await waitFor("/save|guardar/i.test(document.querySelector('.guest-window')?.textContent ?? '')", "The save dialog did not appear.")
                try await click("document.querySelector('.guest-more summary')")
                try await click(button("Enter file path", "Introducir ruta"))
                let filename = "Cuaderno Faro " + UUID().uuidString.prefix(8) + ".txt"
                try await typeIn("#guest-text", "/home/desktop/Documents/" + filename)
                try await click(button("Insert text", "Insertar texto"))
                try await waitFor("document.querySelector('#guest-text')?.value === ''", "The file path was not sent to the guest.")
                // Wait for the viewer to render the path and the file chooser to finish updating its default button.
                let count = try await web.evaluateJavaScript("window.desktopReads")
                let reads = try XCTUnwrap(count as? Int)
                try await waitFor("window.desktopReads >= \(reads + 2)", "The file chooser did not refresh after receiving its path.")
                try await click(button("Enter", "Enter"))
                try await waitFor("document.querySelector('.guest-window')?.textContent.includes('\(filename)') && !!document.querySelector('.guest-image img')?.naturalWidth", "The document did not appear in the live desktop.")
                try await click("document.querySelector('.guest-more summary')")
                try await click(button("Enlarge screen", "Ampliar pantalla"))
                try await waitFor("document.querySelector('.guest-viewport').scrollWidth > document.querySelector('.guest-viewport').clientWidth", "The live desktop did not expand to actual pixels.")
                try await click(button("Fit screen", "Ajustar pantalla"))
                try Data(filename.utf8).write(to: documents.appendingPathComponent("faro-desktop-document"), options: .atomic)
            }
            if fixture.captureDesktop == true {
                let receipt = documents.appendingPathComponent("faro-desktop-captured")
                let deadline = ProcessInfo.processInfo.systemUptime + 35
                while !FileManager.default.fileExists(atPath: receipt.path) && ProcessInfo.processInfo.systemUptime < deadline {
                    try await Task.sleep(for: .milliseconds(150))
                }
                XCTAssertTrue(FileManager.default.fileExists(atPath: receipt.path), "Host did not capture the simulator display.")
            }
            try await click(button("Give Faro control", "Dar el control a Faro"))
        }
        _ = try await web.callAsyncJavaScript("""
            const counts = window.faroResumeCounters = {foreground: 0, nativeOnline: null, pathUp: 0, pathDown: 0, closedForwarders: 0,
              dialing: 0, opened: 0, ready: 0, closed: 0, errors: 0};
            // Record transitions only. Never record a URL, a credential, frames or message text.
            window.WebSocket = new Proxy(WebSocket, { construct(original, args, target) {
              const ws = Reflect.construct(original, args, target);
              counts.dialing++;
              ws.addEventListener('open', () => counts.opened++);
              ws.addEventListener('close', () => counts.closed++);
              ws.addEventListener('error', () => counts.errors++);
              ws.addEventListener('message', event => {
                if (typeof event.data === 'string' && event.data.startsWith('{"type":"ready"')) counts.ready++;
              });
              return ws;
            }});
            const tunnel = Capacitor.Plugins.FaroTailscale;
            await Promise.all([
              tunnel.addListener('foreground', e => { counts.foreground++; counts.nativeOnline = e.online; }),
              tunnel.addListener('networkChanged', e => { if (e.online) counts.pathUp++; else counts.pathDown++; }),
              tunnel.addListener('forwarderClosed', () => counts.closedForwarders++)
            ]);
            return true;
            """, arguments: [:], in: nil, contentWorld: .page)
        let background = expectation(forNotification: UIScene.didEnterBackgroundNotification, object: scene)
        let foreground = expectation(forNotification: UIScene.didActivateNotification, object: scene)
        let departure = ProcessInfo.processInfo.systemUptime
        try Data().write(to: documents.appendingPathComponent("faro-linux-ready"), options: .atomic)
        let duration = fixture.backgroundSeconds ?? 70
        await fulfillment(of: [background, foreground], timeout: duration + 50, enforceOrder: true)
        XCTAssertGreaterThanOrEqual(ProcessInfo.processInfo.systemUptime - departure, duration - 1)
        let returned = ProcessInfo.processInfo.systemUptime
        if fixture.interruptMobileTunnel == true {
            guard await fixtureTransport("FaroTsnetFixtureInterrupt") else {
                XCTFail("Could not interrupt the disposable mobile tunnel")
                throw TestError.invalidFixture
            }
        }
        if fixture.offlineOnReturn == true {
            try await waitFor("!!document.querySelector('.stage[inert]')", "The app did not show the interrupted connection.", seconds: 15)
            let preserved = try await web.evaluateJavaScript("document.querySelector('form.composer textarea')?.value") as? String
            guard preserved == fixture.message else {
                XCTFail("The draft changed while the base was offline.")
                throw TestError.invalidFixture
            }
            try Data().write(to: documents.appendingPathComponent("faro-linux-offline"), options: .atomic)
        }
        try await waitFor("!document.querySelector('.stage[inert]') && !!document.querySelector('form.composer button.send:not(:disabled)')", "The chat did not recover.", seconds: fixture.diagnosePath == true ? 100 : (fixture.offlineOnReturn == true ? 45 : 15), resumePhase: "waitingForChat")
        let writableMs = Int((ProcessInfo.processInfo.systemUptime - returned) * 1000)
        if fixture.desktop == true {
            try await click(button("Take control", "Tomar el control"))
            try await click(button("Release desktop", "Dejar el escritorio libre"))
            try await click("document.querySelector('.guest-desk header button')")
        }
        let draft = try await web.evaluateJavaScript("document.querySelector('form.composer textarea').value") as? String
        XCTAssertEqual(draft, fixture.message)
        guard draft == fixture.message else { throw TestError.invalidFixture }
        _ = try await web.evaluateJavaScript("document.querySelector('form.composer button.send').click()")
        try await waitFor("document.querySelector('form.composer textarea')?.value === ''", "Send did not finish.", resumePhase: "waitingForSend")
        let milliseconds = Int((ProcessInfo.processInfo.systemUptime - returned) * 1000)
        var readings = ["writableMs": writableMs, "sentMs": milliseconds]
        if fixture.interruptMobileTunnel == true {
            guard await fixtureTransport("FaroTsnetFixtureRestored") else {
                XCTFail("The recovered tunnel did not retain its registered identity")
                throw TestError.invalidFixture
            }
            readings["sameIdentityAfterReopen"] = 1
        }
        let timings = try JSONEncoder().encode(readings)
        try timings.write(to: documents.appendingPathComponent("faro-linux-sent"), options: .atomic)
        try await waitFor("!!document.querySelector('.wl-setup')", "The revoked device did not return to pairing.", seconds: 30)
        XCTAssertFalse(try items.hasDeviceSession())
    }

    @MainActor private func verifyVisibleNavigation(in web: WKWebView) async throws -> Data {
        // Sample the rendered controls. The phone also has a hidden navigation bar for wide layouts.
        let result = try await web.callAsyncJavaScript("""
            const nav = [...document.querySelectorAll('nav.places')].find(n => n.getClientRects().length);
            const buttons = [...nav.querySelectorAll('button.place')];
            const active = nav.querySelector('[aria-current="page"]');
            const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
            let selected = 0;
            for (const b of [...buttons.filter(b => b !== active), active]) {
              const r = b.getBoundingClientRect();
              if (!b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) break;
              b.click();
              const limit = performance.now() + 2500;
              while (b.getAttribute('aria-current') !== 'page' && performance.now() < limit) await pause(30);
              if (b.getAttribute('aria-current') !== 'page') break;
              selected++;
            }
            const frames = [...active.querySelectorAll('.ink-frame')];
            const root = document.documentElement;
            const hadStill = root.hasAttribute('data-still');
            const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches || hadStill;
            const visibleIndex = () => frames.findIndex(f => getComputedStyle(f).visibility === 'visible');
            const poses = new Set();
            const until = performance.now() + (reduced ? 400 : 2600);
            do {
              poses.add(visibleIndex());
              await pause(40);
            } while (performance.now() < until);
            try {
              root.setAttribute('data-still', '');
              await pause(80);
              const still = frames.filter(f => getComputedStyle(f).visibility === 'visible');
              const surfaces = [getComputedStyle(nav), getComputedStyle(nav, '::before'), ...buttons.map(b => getComputedStyle(b))];
              return {
                buttons: buttons.length, selected, gradientFree: surfaces.every(s => !s.backgroundImage.includes('gradient(')),
                poses: [...poses].filter(i => i >= 0).length, expected: reduced ? 1 : 4,
                drawings: new Set(frames.map(f => f.querySelector('path')?.getAttribute('d'))).size,
                stillFirst: still.length === 1 && still[0] === frames[0],
                touchSize: buttons.every(b => b.getBoundingClientRect().height >= 44)
              };
            } finally {
              root.toggleAttribute('data-still', hadStill);
            }
            """, arguments: [:], in: nil, contentWorld: .page)
        let values = try XCTUnwrap(result as? [String: Any])
        XCTAssertEqual(values["buttons"] as? Int, 3)
        XCTAssertEqual(values["selected"] as? Int, 3, "A visible section could not be selected at its center.")
        XCTAssertEqual(values["gradientFree"] as? Bool, true, "A section button or its selection uses a gradient.")
        XCTAssertEqual(values["drawings"] as? Int, 4, "The lighthouse lost a brush exposure.")
        XCTAssertEqual(values["poses"] as? Int, values["expected"] as? Int)
        XCTAssertEqual(values["stillFirst"] as? Bool, true, "The still view must keep the original drawing visible.")
        XCTAssertEqual(values["touchSize"] as? Bool, true, "A section button is too small for touch.")
        return try JSONSerialization.data(withJSONObject: values)
    }

    private enum TestError: Error { case timeout, invalidFixture }
}
