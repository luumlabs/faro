<p align="right"><b>English</b> · <a href="ROADMAP.es.md">Español</a></p>

# Faro roadmap

**Current cycle, December 2, 2026.** Development focuses on the Mac base, iPhone and iPad. The detailed working plan tracks task isolation, reconnection, web research and Reddit, memory, tool use, skills and editable voice dictation. [Active roadmap and acceptance criteria in Spanish](ROADMAP.es.md#plan-de-trabajo)

**Voice dictation in review.** A tap starts recording in chat. Done puts the transcript in the editable draft. The user can also hold and release. Cancel keeps earlier typing. The Mac quick panel supports keyboard cancellation. An independent review exercised nine WebKit flows at phone and tablet sizes. The packaged local recognizer took 1.32–2.63 seconds on six synthetic Spanish and English utterances. Real Electron synthetic capture preserved a 440 Hz signal at four input rates. The former 8 kHz path doubled its pitch. Three of four Spanish/English sentence recordings transcribed exactly across two routes. Median time in stop() on an eight-minute synthetic recording fell from 565 ms to 2 ms across three trials. Physical microphone and VoiceOver verification is pending.

**Recovery measurements.** With an isolated Mac base, the iPhone simulator sent once after five seconds away. The iPhone also recovered after 75 seconds with a base restart and authenticated in 1.02 seconds on its first attempt. With the Mac continuously online, the iPhone simulator returned after 301 seconds away, accepted typing in 352 ms, authenticated on its first attempt in 588 ms and delivered one message in 1.73 seconds. The iPad simulator sent once after thirty seconds away with the base restarted on return. After five minutes the iPad kept its draft but six socket attempts failed, and both direct IP and hostname health probes timed out. The Mac-to-Mac control recovered in 10.03 seconds. A separate peer on the same coordinator reached the restarted Mac, while this iPad could reach neither peer. The iOS recovery case remains open.

**Ambiguous follow-ups.** When several accessible tasks share a title, the trunk keeps the correction editable until the user picks a task. A changed draft or a revoked selection cannot silently be delivered to another conversation.

**Research quality.** In a repeatable set of twenty public Spanish and English queries with no API credentials or local metasearch command, the expected publisher or community ranked first in fourteen cases, up from four. Median latency rose from 2.25 to 2.88 seconds, with a 95th percentile of 3.75 seconds. A separate six-query test found the expected page in five cases and returned an excerpt from it in four. The dedicated and general Reddit tools accept equivalent user-supplied queries across languages and distinguish a partial outage from a verified empty response. A later study of two public communities with English variants recovered four and three threads from one listing per community.

**Task recovery and browser actions.** Two abrupt process exits covered recovery after acceptance and after a synthetic external effect. A separate task retained its own correction and stop controls. An observed scroll now belongs to the exact document that moved, including when an inner pane scrolls and its text stays the same. A site challenge hands control back to the user for both individual steps and batches. The browser changes passed 145 related checks. The full server suite with the updated search indexes passed 3,846 tests with four skipped.

## Earlier release work

**Updated November 30, 2026.** The payment check and the official Claude Code launcher ship in the Mac, Linux and container builds. The physical iPhone reconnected to Linux over Wi-Fi and cellular. The table tracks installed builds and pending release channels.

This repository holds all of Faro: the Mac app and its native parts, the server, the interface and the mobile clients. Installers are published on its releases page. Mobile installers, the Mac ZIP, server packages and OCI images remain under review.

## Work order and completion criteria

| Order | Work | Verified so far | Completion criteria |
| --- | --- | --- | --- |
| 1 | Payment approvals | Reproduced another block when an empty amount field exposes a currency symbol above the bill review. The reader distinguishes that field from the final amount and checks the balance, fee, button price and currency. All 141 payment and permission tests passed. Electron recorded one simulated click and zero network requests. | Verified on the installed bases. Mac, Debian and both Docker architectures contain the same server bundle. Mobile clients use the payment check on their paired base. Five synthetic amount tests run automatically when the reader changes on macOS and Linux ARM64 and AMD64. Reintroducing the empty-field bug in a local copy caused the expected failure. |
| 2 | iPhone reconnection to Linux | **Verified on the physical iPhone.** On Wi-Fi, the draft survived 76 s away (152 ms to authenticate) and 301 s plus a Debian restart (5.35 s). With build 2611302352 and Debian 0.1.0-16, the user switched to cellular. The same phone reported two returns after 63 and 69 s, authenticating on the first attempt in 732 and 633 ms. SQLite recorded one copy of the control message from iPhone. | Wi-Fi and cellular walkthrough complete. Times measure authentication. The last run used the Linux receipt after Xcode lost its Wi-Fi connection. |
| 3 | One chat, trunk and branches | All 18 tree tests passed, covering two successive corrections, ambiguous cues that need a third message, returning to earlier context, manual selection and creating just one branch. | The iPhone simulator paired to Debian reproduced a focused branch draft appearing in the trunk. The fix separates drafts, preserves conversation privacy rules and ties acknowledgements to the original send. All 1,414 UI tests pass. The visual walkthrough passed with two distinct drafts, returning to the trunk and reopening the branch. After 75 seconds backgrounded, the simulator returned with Debian offline, kept the draft and delivered exactly one message when the base recovered. |
| 4 | Debian server and containers | All four 0.1.0-19 packages passed fresh installation and upgrade from -18 on Debian 13 ARM64 and AMD64. Both paired bases retained their identities and keys. Both container images passed synthetic payment and sign-in launcher tests, crash recovery and offline restore. All four Ubuntu packages were downloaded and checked against their manifests. | Review tunnel module identifiers and upstream OCI layers before publishing binaries. |
| 5 | Linux desktop and terminal-hosted Mac | GTK passed pairing, chat and draft recovery. GNOME passed capture and input. KDE passed tests with two virtual displays at 100% and 150%. The macOS daemon started before graphical login. The terminal-mac guest booted and Faro reported its permissions. | Connect, rescale and disconnect two physical monitors. In the macOS guest, grant Screen Recording and Accessibility, capture the screen, perform an action and verify its result with a second capture. |
| 6 | Platform distribution | The Mac, iPad and physical iPhone have build 2612010200. After Xcode regained access, the iPhone was updated, the installed build was read back and Faro launched. Cellular recovery was tested on the preceding build, 2611302352. Android 66 upgraded over 65 in the emulator. Seven packages contain the same production UI entry point. Ten local artifacts cover desktop, mobile, standalone server and container releases. | Move the remaining Electron Framework credits into notices before notarization. Verify physical Android, personal iOS signing with another account and Gatekeeper on another Mac. Provide both iOS distribution profiles and verify purchase and restore in Apple Sandbox before TestFlight. |

## Claude Code

Subscription sign-in opens the official client on Mac or Linux. The terminal server provides `faro-server claude login`. The mobile client can open Claude Code sessions. Faro chat has its own provider settings.

The local suites passed 4,168 server, 1,414 UI and 734 desktop tests. All five platform CI jobs passed, followed by both Ubuntu jobs that check the installed launcher.

## Mobile distribution

Faro Mobile needs **your own running, reachable Faro base** on Mac or Linux. The welcome screen, first screenshot for each size and opening lines of the store listing explain this requirement.

The App Store edition for iPhone and iPad will be free to download. Its **seven-day trial** begins after you connect the base and choose to start it. At the end, an optional **US$4.99 lifetime purchase** at the local storefront price supports the project and keeps the store client available. You confirm the purchase, can restore it with the same account and keep your history on the base. The simulator covered expiration, purchase, restoration and refund.

The GitHub iOS/iPadOS edition will remain free for personal signing. Android will be free and distributed exclusively on GitHub. Each mobile download still needs an anonymous check after publication.

A clean Android build revealed that Gradle could omit native license notices. Generating notices is now part of the variant, and packaging checks their presence inside the APK. Preparing a community checkout verifies the origins, versions and integrity of client dependencies. All three rebuilt Android tunnel libraries match the private distribution. Upstream tunnel dependencies contain nine personal GitHub handles on Android and eight on iOS outside the notices. [Community builds](docs/mobile-source.md)

The public revision contains 664 files verified against an anonymous GitHub download. That download built the APK and the IPA for personal signing. All 53 UI and license files in each mobile edition and the three native Android libraries matched the candidates. Fresh Pixel 7, iPhone 17 Pro and 13-inch iPad Pro simulators showed that a Mac or Linux base is required. The lock checks rejected a modified npm integrity hash and an edited Go module file, and restored a missing Go checksum file.

The two Linux tunnel executables also built from the public source. Both matched the ARM64 and AMD64 container binaries byte-for-byte. The Mac build matched all 15 Mach-O sections and the Go module metadata of the installed tunnel.

## Building Faro Server and the Linux desktop

Docker previously included 12 of 13 synthetic local files. The fixed filter excluded all 13. An automated test checks the inputs to the server and the separate guest desktop build. Both images were rebuilt for ARM64 and AMD64 on Debian. All four images matched the candidate filesystem layers. On each architecture, the guest opened an editor, saved Unicode text once and recovered the chat after a restart. Each server image passed five synthetic payment amount tests with networking disabled. The installed contents and permissions matched across all four Debian packages. The server package’s estimated installed size varied by 12 KiB per architecture.

Of the 404 outstanding first-party files in the previous review, 403 are on GitHub. The connector catalogue is the only tracked file under `server/src` and `server/mcp` missing from the download. The anonymous download verified 373 npm dependencies and built the Proton connector. Proton completed the MCP handshake and listed twelve mail tools using synthetic settings on both ARM64 and AMD64 with networking disabled.

A private rehearsal added the catalogue to the same source. The resulting images matched all 114 files in `/opt/faro`, including the tunnel, SQLite, Proton and the license notices. With the catalogue absent, the compiler reports the missing file. Preparation also rejected changes to a package origin, integrity hash, installation path and the manifest. Two concurrent preparations produced the same result.

## Release dependencies

The remaining catalogue work must preserve each connector’s version, provenance and configuration. Private tests verified the original Telegram, Trello and Spotify projects without account credentials. The release gate is to start and pair a Linux base built entirely from an anonymous download.

- **GitHub Actions.** The public build-context check passed. GitHub billing stopped this change’s private matrix before any steps ran. The previous full run used 4 min 27 s on ARM64 and 5 min 41 s on AMD64, with a 45-minute limit per job. The lab verified both architectures.
- **Apple.** TestFlight requires the matching app and extension distribution profiles, catalogue access and on-device Sandbox checks. The institutional support contact and URL for the listing still need confirmation.
- **Package privacy.** Outstanding reviews cover an embedded credit in Mac third-party executables, tunnel module paths and third-party OCI image layers. Check the exact file users will receive, its signature, legal notices and SHA-256 for each channel.
- **Interface.** The Mac notification counter above 99 has a tested fix. On a simulated iPhone, each of the three sections responded at the center of its button. Four distinct lighthouse drawings rendered in motion. Still mode kept the original drawing visible. The controls had no gradients and measured at least 44 points tall. Verification of the iOS Reduce Motion preference on physical hardware remains open, along with notifications without personal keys while mobile is closed and per-conversation browser windows.

When a test completes or a channel becomes available, update the corresponding row and remaining criterion in both languages. Mark a local candidate as published after verifying its download from the destination channel. [Engineering plan](docs/plataformas.md) · [Desktop research](docs/escritorios-investigacion.md) · [Build instructions](docs/building.md) · [Changelog](CHANGELOG.md)
