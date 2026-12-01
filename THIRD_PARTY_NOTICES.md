# Third-party notices

Faro's own code and assets are licensed under the GNU Affero General Public License v3.0 only (see `LICENSE.md`), with
the additional terms of its section 7 in [`NOTICE.md`](NOTICE.md): a modified version that you share needs its own
name and icon. The
components below are bundled into Faro, adapted into its code, or downloaded by it when you ask, and keep their own
licenses. Trademarks and logos belong to their owners and are used only to identify the corresponding product or
service.

**Where the license texts are.** This repository is source only for now. When you build Faro, each npm package's license
is in its folder under `node_modules/`. The interface's build writes `THIRD_PARTY_LICENSES.md` (the name, version,
license and full text of each package bundled into it) next to Faro's `LICENSE.md`, `NOTICE.md`, `TRADEMARKS.md` and
this file, so the Mac app and the iPhone and iPad app both carry them. The Mac app you build also carries, in
`Contents/Resources`: the same four files; a `THIRD_PARTY_LICENSES.md` that `scripts/licenses.mjs` writes from what that
build holds (the packages bundled into the app's code, the server and the Proton connector, the ones copied whole, the
ones inlined in Actual Budget's bundle, and the private tunnel's Go modules and Go runtime); Electron's license (`LICENSE-electron`) and the notices of Chromium and
its components (`LICENSES.chromium.html`); Node's `LICENSE` (which lists Node's own bundled components); the sherpa-onnx,
ONNX Runtime and llama.cpp licenses and the notices of what each compiles in (`server/licenses`); the GPL-3.0 text next to the
Proton Pass extension (`proton-pass/LICENSE`); Cua Driver's license and its pinned crate notices
(`bin/LICENSE-cua-driver.md`, `bin/THIRD_PARTY-cua-driver.txt`); and open-computer-use's license. The iPhone and
iPad app also carries `THIRD_PARTY_LICENSES-ios.md`, which `mobile/scripts/ios-licenses.sh` writes before it is built:
the full texts of its native parts (Capacitor for iOS and the plugins whose Swift code it compiles in, Apache Cordova's
iOS code with its NOTICE, and TailscaleKit: libtailscale, the Go modules inside it and the Go runtime, with their
PATENTS grants).

The Android APK carries `assets/public/THIRD_PARTY_LICENSES-android.md`. It includes the native Capacitor plugins, the Go runtime and modules embedded in each packaged tunnel library, and the Maven coordinates, license texts and notices of the Android runtime libraries selected by Gradle. [Mobile notice sources](mobile/licenses/README.md)

## Bundled in the Mac app

| Component | How Faro uses it | License |
|---|---|---|
| [Electron](https://www.electronjs.org) 45.2.1 (includes Chromium and Node.js, with their own notices in `LICENSES.chromium.html` in the Electron distribution) | The application shell and the agents' browser | MIT |
| [Node.js](https://nodejs.org) and npm, copied into the app | Running Faro's server and the connectors, so the Mac needs nothing installed | MIT (Node's `LICENSE` lists its bundled components; npm is Artistic-2.0) |
| [electron-chrome-extensions](https://github.com/samuelmaddock/electron-browser-shell) 4.10.0, [ws](https://github.com/websockets/ws), debug, ms | Extensions in the agents' browser, sockets | MIT |
| The server's npm packages, bundled into `server/dist/main.js` (19), among them the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), [Zod](https://zod.dev), [ws](https://github.com/websockets/ws), [Ajv](https://ajv.js.org) and cross-spawn | The server: connectors, the API | MIT, ISC and BSD-3-Clause |
| The Proton connector's npm packages, bundled into `server/mcp/proton/dist/index.mjs` (about 50), among them [ImapFlow](https://github.com/postalsys/imapflow), [mailparser](https://github.com/nodemailer/mailparser), [Nodemailer](https://nodemailer.com), [pino](https://getpino.io), [html-to-text](https://github.com/html-to-text/node-html-to-text) and [linkify-it](https://github.com/markdown-it/linkify-it) | The Proton connector: mail, calendars, logs | MIT, ISC, BSD-2-Clause, BSD-3-Clause and MIT-0 (Nodemailer) |
| [ical.js](https://github.com/kewisch/ical.js) 2.2.1, bundled into the Proton connector | Reading and writing calendars | MPL-2.0 (its source is the published package) |
| [@zone-eu/mailsplit](https://github.com/zone-eu/mailsplit), bundled into the Proton connector | Parsing mail | MIT OR EUPL-1.1+; used under MIT |
| [Actual Budget](https://actualbudget.org)'s API 26.11.0 (`@actual-app/api`) and its better-sqlite3, copied into the app. Its `dist/index.js` is one bundle that inlines Actual's own `@actual-app/core` and `@actual-app/crdt` and the packages listed in the next two rows | Talking to the Actual Budget server Faro installs for you | MIT (`@actual-app/core` declares ISC; better-sqlite3 is MIT) |
| [HyperFormula](https://hyperformula.handsontable.com) 3.5.0, inlined in Actual Budget's `dist/index.js` | Spreadsheet formulas inside Actual Budget's code | GPL-3.0-only (dual-licensed by Handsontable); compatible with Faro's AGPL-3.0 (GPL-3.0 section 13 and AGPL-3.0 section 13 let the two be combined), and only in the Mac app, whose `THIRD_PARTY_LICENSES.md` carries the GPL-3.0 text. Its source is [handsontable/hyperformula at `3.5.0`](https://github.com/handsontable/hyperformula/tree/3.5.0) |
| The other packages inlined in Actual Budget's `dist/index.js` (21): `@bufbuild/protobuf`, `@rschedule/core`, `@rschedule/standard-date-adapter`, chevrotain, compare-versions, csv-parse, csv-stringify, date-fns, es-toolkit, fflate, handlebars, lru-cache, mitt, murmurhash, regexp-to-ast, sax, source-map, tiny-emitter, uuid, xml2js and xmlbuilder | Actual Budget's own code | MIT, Apache-2.0 (chevrotain), Apache-2.0 AND BSD-3-Clause (`@bufbuild/protobuf`), BSD-3-Clause (source-map), BlueOak-1.0.0 (lru-cache, sax), Unlicense (`@rschedule/*`); es-toolkit carries a NOTICE for code derived from Lodash. `@actual-app/*` and `@bufbuild/protobuf` ship no license file: their texts, from their repositories, are in `server/licenses/packages`; murmurhash's is the one in its README. The build lists them from the bundle's own source map (`server/scripts/bundled-licenses.mjs`) and writes each one's text into `THIRD_PARTY_LICENSES.md`, and fails if one is not installed |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 2.0.1 (`sherpa-onnx-node`, `sherpa-onnx-darwin-arm64`), which compiles in kaldi-native-fbank (with KISS FFT), kaldi-decoder, kaldifst, OpenFst, simple-sentencepiece, utf8proc, nlohmann/json, hclust-cpp (fastcluster), Eigen and node-addon-api | Dictation on the Mac | Apache-2.0 (text in `server/licenses/LICENSE-sherpa-onnx`); what it compiles in: Apache-2.0, MIT (utf8proc, also under the Unicode data license; nlohmann/json; node-addon-api), BSD-3-Clause (KISS FFT), BSD-2-Clause (fastcluster) and MPL-2.0 (Eigen), with every text, at the versions sherpa-onnx 2.0.1 pins, in `server/licenses/ThirdPartyNotices-sherpa-onnx.txt` |
| [ONNX Runtime](https://onnxruntime.ai) 1.28.2, inside sherpa-onnx, which compiles in protobuf, abseil, Eigen, RE2 and onnx | Running the dictation models | MIT (text in `server/licenses/LICENSE-onnxruntime`); its components and their texts are in ONNX Runtime's own `ThirdPartyNotices.txt` for that version, `server/licenses/ThirdPartyNotices-onnxruntime.txt` (Eigen: MPL-2.0) |
| [node-llama-cpp](https://github.com/withcatai/node-llama-cpp) 3.22.3 with its prebuilt [@node-llama-cpp/mac-arm64-metal](https://www.npmjs.com/package/@node-llama-cpp/mac-arm64-metal) 3.22.3, and the packages its code loads (about 80, among them [@huggingface/jinja](https://github.com/huggingface/huggingface.js), [simple-git](https://github.com/steveukx/git-js), [ipull](https://github.com/ido-pluto/ipull), [ora](https://github.com/sindresorhus/ora), [chalk](https://github.com/chalk/chalk) and [fs-extra](https://github.com/jprichardson/node-fs-extra)), copied into the app. Only the prebuilt binaries for Apple silicon: nothing is built or downloaded | Search by meaning on the Mac, in a process of its own | MIT (node-llama-cpp, Gilad S.); the packages it loads: MIT, ISC and BlueOak-1.0.0 (isexe 3), each with its text in the app's `THIRD_PARTY_LICENSES.md` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) and [ggml](https://github.com/ggml-org/ggml) (release v0.9.0, as node-llama-cpp 3.22.3 bundles them), inside the prebuilt binaries above with Metal, which compile in nlohmann/json 3.12.0, cpp-httplib 0.64.0, subprocess.h and node-addon-api | Running the search-by-meaning model | MIT, The ggml authors (text in `server/licenses/LICENSE-llama.cpp`); what they compile in: MIT (nlohmann/json, cpp-httplib, node-addon-api) and public domain (subprocess.h, the Unlicense), with every text in `server/licenses/ThirdPartyNotices-llama.cpp.txt` |
| The [Proton Pass](https://proton.me/pass) browser extension 1.43.0, unmodified, downloaded when the app is built from Google's extension service (or, once that serves a newer version, the same package from this project's release), checked against its SHA-256 (`desktop/scripts/vendor-pass.mjs`) | Signing in to Proton Pass inside the agents' browser | GPL-3.0: the text travels with it (`desktop/licenses/GPL-3.0.txt`, copied to `proton-pass/LICENSE`), and its source is [ProtonMail/WebClients at `proton-pass@1.43.0`](https://github.com/ProtonMail/WebClients/tree/proton-pass@1.43.0/applications/pass-extension); Proton Pass is a trademark of Proton AG, and Faro is not affiliated with Proton |
| [Cua Driver](https://github.com/trycua/cua) 0.47.10 (optional: taken from a `CuaDriver.app` you installed, Apple silicon code only, signed again with Faro) | Delivering clicks and keys to apps in the background | MIT, Cua AI, Inc., plus the licenses and notices of its pinned Rust dependencies (`native/cua/LICENSE-cua-driver.md` and `native/cua/THIRD_PARTY-cua-driver.txt`, both shipped beside the executable in `Resources/bin`) |
| [open-computer-use](https://github.com/iFurySt/open-computer-use) at commit `1263960a`, vendored in `native/locked-use/vendor/ocu` and modified by Faro's patches in `native/locked-use/patches` | Working with the screen locked | MIT, Copyright (c) 2026 Leo (`native/locked-use/vendor/ocu/LICENSE`, which travels with the app); Faro's patches are AGPL-3.0-only |
| `faro-tsnet`: [Tailscale](https://github.com/tailscale/tailscale) `tailscale.com` v1.104.4, the Go 1.27 runtime and the Go modules they link: `golang.org/x/{crypto,exp,net,oauth2,sync,sys,term,text,time}`, filippo.io/edwards25519, go-json-experiment/json, hdevalence/ed25519consensus, tailscale/{hujson,peercred,wireguard-go}, go4.org/{netipx,mem}, creachadair/msync, huin/goupnp, fxamacker/cbor, gaissmai/bart, mitchellh/go-ps, x448/float16, golang/groupcache, google/btree, klauspost/compress, pires/go-proxyproto, gvisor.dev/gvisor, coder/websocket | The private tunnel your iPhone and iPad use | BSD-3-Clause (Tailscale, Go and most modules; `tailscale.com` and `golang.org/x/*` add a PATENTS grant), BSD-2-Clause, MIT, Apache-2.0 (groupcache, btree, compress, go-proxyproto, go4.org/mem, gVisor) and ISC (coder/websocket) |

## Bundled in the Mac app and the iPhone and iPad app

The interface (`ui/`) is the same on the Mac, the iPhone and the iPad.

| Component | How Faro uses it | License |
|---|---|---|
| [React](https://react.dev) 19.3.1, React DOM, scheduler | The interface | MIT |
| [marked](https://marked.js.org) 18.1.3 | Rendering answers | MIT |
| [DOMPurify](https://github.com/cure53/DOMPurify) 3.4.17 | Cleaning HTML before it is shown | MPL-2.0 OR Apache-2.0; used under Apache-2.0 |
| [node-qrcode](https://github.com/soldair/node-qrcode) 1.5.4 and dijkstrajs | The pairing code | MIT |
| [jsQR](https://github.com/cozmo/jsQR) 1.4.0 | Reading the pairing code with the camera | Apache-2.0 |
| [Capacitor](https://capacitorjs.com) plugins: app, browser, core, haptics, keyboard, local-notifications, status-bar (8.x) | The bridge to iOS | MIT |

## Only in the iPhone and iPad app

| Component | How Faro uses it | License |
|---|---|---|
| [Capacitor](https://capacitorjs.com) for iOS 8.6.0 ([capacitor-swift-pm](https://github.com/ionic-team/capacitor-swift-pm)), which includes Apache Cordova's iOS code | The native shell | MIT (Capacitor); Apache-2.0 (Cordova) — NOTICE: «Apache Cordova, Copyright The Apache Software Foundation» |
| TailscaleKit, built from [libtailscale](https://github.com/tailscale/libtailscale) at commit `ac7ed43` with `tailscale.com` v1.104.1, the Go runtime and the Go modules listed in `tailscale.com`'s `licenses/apple.md` for that version, plus Faro's `faro_nologs.go` and `faro_rebind.go` | The private tunnel to your Mac | BSD-3-Clause (Tailscale, Go; with Tailscale's and Go's PATENTS grants), and BSD, MIT, Apache-2.0 or ISC for the modules; Faro's two files are AGPL-3.0-only |

WireGuard is a registered trademark of Jason A. Donenfeld.

## Adapted into Faro's code

| Component | Where | License |
|---|---|---|
| [Hermes Agent](https://github.com/NousResearch/hermes-agent), commit `74b2ed65` | The skill prompts in `server/src/skills/prompts.ts` are adapted Spanish translations of its prompts; parts of `server/src/skills` (format checks, the injection guard, fuzzy patching, the review loop, the skill tools) adapt its code | MIT, Copyright (c) 2025 Nous Research (notice [below](#hermes-agent-mit), and in the files) |

Faro also takes ideas, not code, from DeepSeek's research prototype
[`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype).

## Downloaded only when you ask

| Component | When | License |
|---|---|---|
| Parakeet TDT 0.6B v3, as post-trained by Moondream («Ultra»), in its [sherpa-onnx export](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8) (pinned revision, each file checked against its size and SHA-256) | When you install dictation with Parakeet (*Settings › How I work*) | CC-BY-4.0. Attribution: «parakeet-tdt-0.6b-v3» by NVIDIA, post-trained by Moondream, converted for sherpa-onnx; licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Faro does not change the model. |
| SenseVoice Small by FunAudioLLM, in its [sherpa-onnx export](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17) | Only where it was installed before: it is no longer offered | Its own model license (FunASR) |
| [silero-vad](https://github.com/snakers4/silero-vad) | With either dictation model | MIT |
| [bge-m3](https://huggingface.co/BAAI/bge-m3) by BAAI, as [gpustack/bge-m3-GGUF](https://huggingface.co/gpustack/bge-m3-GGUF) publishes it in llama.cpp's format (`bge-m3-Q8_0.gguf`, pinned revision, checked against its size and SHA-256) | When you turn on search by meaning on the Mac (*Settings › AI model*) | MIT. Faro does not change the model. |
| [uv](https://github.com/astral-sh/uv) (one pinned version, checked against its checksum) | When you add a connector written in Python | MIT or Apache-2.0 |
| [Proton Mail Bridge](https://github.com/ProtonMail/proton-bridge) (pinned hash, signature and notarization checked) and Proton's command-line tools for Pass and Drive | When you connect Proton and say yes to installing them | Bridge: GPL-3.0; the others: Proton's own terms |
| The [Actual Budget](https://github.com/actualbudget/actual) server | When you install Actual Budget | MIT |
| MCP connectors from the gallery, or any you add | When you add one | Each connector's own license |
| [Open-Meteo](https://open-meteo.com/) weather and geocoding data | When the Clima plugin looks up a forecast | Data: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); [API terms](https://open-meteo.com/en/terms), including non-commercial use of the free endpoint. Faro formats the data in a text forecast. |

## Used only to build and test

esbuild, TypeScript, Vite and `@vitejs/plugin-react`, `@electron/asar`, `@electron/fuses`, the Capacitor CLI, the type
definitions (`@types/*`) and Electron's download helpers are used to build and test Faro and are not part of the apps
(MIT, Apache-2.0, BSD, or MPL-2.0 for lightningcss, which Vite uses).

## Content in the screenshots and the film

The live-browsing clips in `.github/media` (`tour/navega.gif`, in English and Spanish) and the live-browsing scene of
the short film (in the release) show these pages:

- Wikivoyage: [Teide National Park](https://en.wikivoyage.org/wiki/Teide_National_Park) and
  [Tenerife](https://en.wikivoyage.org/wiki/Tenerife); Wikipedia in Spanish: [Teide](https://es.wikipedia.org/wiki/Teide)
  and [Parque nacional del Teide](https://es.wikipedia.org/wiki/Parque_nacional_del_Teide). Text by Wikivoyage and
  Wikipedia contributors (see each page's history), [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
- Photos and maps from Wikimedia Commons:
  [Echium wildpretii](https://commons.wikimedia.org/wiki/File:Echium_wildpretii.jpg) (the Teide bugloss) by Grombo,
  [Eidechsen Teide](https://commons.wikimedia.org/wiki/File:Eidechsen_Teide.jpg) (a Canary Island lizard) by Petermann,
  [Teide 2011](https://commons.wikimedia.org/wiki/File:Teide_2011.jpg) (the Llano de Ucanca and the Teide) by Daniel
  Tenerife and [España-Canarias-loc](https://commons.wikimedia.org/wiki/File:Espa%C3%B1a-Canarias-loc.svg) by
  Miguillen, all [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/);
  [Tenerife (Canary Islands) - OSM Mapnik](https://commons.wikimedia.org/wiki/File:Tenerife_%28Canary_Islands%29_-_OSM_Mapnik.svg)
  by OpenStreetMap contributors, [CC BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/); and, in the public
  domain, [Blank topographic map of the Canary Islands](https://commons.wikimedia.org/wiki/File:Blank_topographic_map_of_the_Canary_Islands.svg)
  (Mysid, derivative work by Flappiefh), [Teide 3d - version2](https://commons.wikimedia.org/wiki/File:Teide_3d_-_version2.gif)
  (Asybaris01, from NASA's SRTM data) and [Red pog](https://commons.wikimedia.org/wiki/File:Red_pog.svg) (Andux).
- Small icons in the pages: [WV-Unesco-icon-small](https://commons.wikimedia.org/wiki/File:WV-Unesco-icon-small.svg)
  (Ori~, adapted by Stefan Fussan, [CC0](https://creativecommons.org/publicdomain/zero/1.0/)), and the
  [UNESCO logo](https://commons.wikimedia.org/wiki/File:UNESCO_logo.svg) and the
  [World Heritage emblem](https://commons.wikimedia.org/wiki/File:Welterbe.svg), in the public domain on Commons and
  trademarks of UNESCO, seen only as those pages show them.
- The maps of Wikimedia Maps (Tenerife on Wikivoyage, the national park on Wikipedia): map data ©
  [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under the
  [ODbL](https://opendatacommons.org/licenses/odbl/); the map images under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), as the
  [Wikimedia Maps Terms of Use](https://foundation.wikimedia.org/wiki/Policy:Maps_Terms_of_Use) say.

Those clips and that scene of the film are offered under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), not under the AGPL. Everything else in the screenshots
and the film is made-up demo data.

## Third-party marks

Faro shows the logos of the services it works with (banks, card networks, model providers, mail, messaging and
productivity services, Apple's apps), redrawn as Faro's own drawings in its ink-and-watercolor style, in
`ui/src/art/brands.ts` and `ui/src/finanzas/marks.ts`. They are **trademarks of their owners**, shown only to identify
the service you connect to or the transaction you are looking at; Faro is not affiliated with or endorsed by any of
them. The code that draws them is Faro's and is licensed under the AGPL-3.0 like the rest. The brands they depict are
trademarks of their owners: no right to use those marks is granted, and they appear only to identify the service.

## Hermes Agent (MIT)

The adapted prompts and code listed above come from [Hermes Agent](https://github.com/NousResearch/hermes-agent),
published under this license:

```
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Faro builds both private-tunnel binaries with `ts_omit_webclient`. Tailscale’s unused embedded web client and its JavaScript/font assets are not shipped; `native/tsnet/check-no-webclient.sh` checks the resulting binaries.
