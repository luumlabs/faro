<p align="right"><b>English</b> · <a href="README.es.md">Español</a></p>

<p align="center">
  <img src="desktop/build/icon.png" width="112" height="112" alt="An ink-drawn lighthouse with a terracotta half-sun above the shore">
</p>

<h1 align="center">Faro</h1>

<p align="center">
  <b>A personal assistant that lives on your Mac or Linux base. Bring the same conversation to your iPhone, iPad or Android phone.</b><br>
  Faro remembers the thread of a conversation and asks permission for the actions you choose.
</p>

<p align="center">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-AGPL--3.0-CDA855?style=flat-square" alt="License: AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Linux%20%C2%B7%20iPhone%20%C2%B7%20iPad%20%C2%B7%20Android-444039?style=flat-square" alt="macOS and Linux bases, iPhone, iPad and Android clients">
</p>

Your base keeps your conversations and memory. Faro handles mail and calendar, reaches your budget through connectors like YNAB and PocketSmith, and can work in an isolated desktop. On a Mac it can also browse and use your apps in the background. Chat on the computer or connect from your phone over a private Tailscale tunnel.

## Before you install Faro Mobile

You need **your own Faro base, running and reachable**. On an Apple silicon Mac, the Faro app is your base. On a Debian PC, open **Faro Base**, connect to Tailscale and choose **Pair a device**. Scan the QR with an iPhone, iPad or Android phone to open the same chat. On this branch, you can operate Faro Server from a Mac terminal, a Debian server or a Linux container. The GitHub clients stay free indefinitely. [Install on Mac](docs/building.md) · [Faro Server for Mac](docs/plataformas.md#run-faro-server-from-a-mac-terminal) · [Install on Linux and pair your phone](docs/plataformas.md#pair-from-the-debian-desktop)

The planned App Store edition gives you seven free days once you connect your base and choose to start the trial. After that, a **one-time US$4.99 lifetime purchase** supports Faro, at your storefront’s local price. Android will be distributed exclusively through GitHub. [Roadmap](ROADMAP.md)

## Get Faro

First choose where your conversations will live. The [releases](https://github.com/luumlabs/faro/releases) list the installers available for each version.

| Device | Installation |
| --- | --- |
| Apple silicon Mac | If the release includes a Mac ZIP, open it and move Faro to Applications. You can also [build the signed app](docs/building.md#for-everyday-use) or [run the standalone server](docs/plataformas.md#run-faro-server-from-a-mac-terminal). |
| Debian PC | Install the `faro-server` and `faro-base-desktop` packages for your architecture. Open **Faro Base** to chat or pair a phone. [Desktop setup](docs/plataformas.md#pair-from-the-debian-desktop) |
| Linux server or container | On Debian, install the [server package](docs/plataformas.md#install-faro-server-on-debian). For containers, [start the base with Docker Compose](docs/plataformas.md#start-the-base-with-docker-compose). |
| iPhone or iPad | Download `Faro-Mobile-GitHub.ipa`, the free edition. [Install the IPA over USB from Linux, Mac or Windows](docs/building.md#install-the-github-ipa) · [Build with Xcode](docs/building.md#build-with-xcode) · [First launch on iPhone](docs/capturas-mobile/iphone-mediano-base-en.png) · [iPad](docs/capturas-mobile/ipad-base-en.png) |
| Android | Download `Faro-Android.apk` from GitHub and open it on the phone. To update, install the new APK over the previous version to keep your pairing. [Android client](docs/plataformas.md#build-and-verify-faro-on-android) |

## What makes Faro different

- **Just Faro — no multi-agent clutter.** One assistant across everything: your day, browsing, Mac automation, mail
  and memory, without juggling separate agents.
- **One continuous chat with a branch for each topic.** The trunk keeps your conversation in order. When you
  mention another subject, Faro checks subsequent clues against your history before switching context. Say
  “I meant the garden” to correct it, or open a branch to stay on that topic. Each branch keeps its own context, compaction and cache.
- **Living memory & daily user dossier.** Beyond flat notes, Faro maintains a bi-temporal knowledge graph with hybrid
  search (FTS5 + local `bge-m3` embeddings + Personalized PageRank) and daily background consolidation that organizes
  your preferences, people and projects with explicit evidence. Inspect or edit your dossier anytime in *Settings › What
  Faro knows about you* — and ask it to forget something to scrub it across memories, dossier nodes, summaries and
  branch titles.
- **It browses for you**, in its own browser. Watch live, take control (for a CAPTCHA or login), and hand it back.
- **It uses your Mac's apps** in the background via Accessibility while your mouse and keyboard stay yours. `Esc` stops
  it at once.
- **It pays only with your yes.** Pay now with Face ID or Touch ID, or pre-authorize a purchase with a cap and end
  date. Passwords and cards live in an encrypted Vault that the model never sees.
- **Your money, through your budgeting app.** Connect YNAB or PocketSmith, each with its own official sign-in, and ask
  Faro about your budget in the chat; Faro has no money screen of its own. Answers can come as interactive hand-drawn
  charts or slides, and articles open in an in-chat reader.
- **Works while you're away.** Routines, follow-ups and a calm morning Logbook of what needs your hand, what happened
  and what's coming today.
- **Private by design.** No account, no telemetry, any model (including fully local models on your Mac).

## Security model

- **Every action is graded by risk.** Your chosen mode and rules decide what asks first; paying, storing secrets and
  widening permissions require Face ID or Touch ID.
- **The model never sees your secrets.** Passwords and card numbers are filled by the Vault only on matching domains;
  verification codes go straight into the field that requested them.
- **Untrusted content cannot give orders.** Web pages, emails and files are treated strictly as data, never
  instructions.
- **No public ports.** The server listens on the base’s loopback interface. Your paired iPhone, iPad or Android device connects through your private Tailscale tunnel.

Read more: [security model](docs/security-model.md) · [privacy](docs/privacy.md) · [how it works](docs/how-it-works.md)
· [features](docs/features.md) · [reporting a vulnerability](SECURITY.md)

## Pick a model

Faro works with the model you choose on first launch or anytime in *Settings › AI model*.

| Provider | How you connect it |
|---|---|
| Anthropic, OpenAI, Google Gemini, DeepSeek, Venice, Groq, xAI Grok | An API key (or official OAuth sign-in where supported) |
| ChatGPT | Sign in with your ChatGPT account |
| OpenRouter | Sign in with your account, or paste a key |
| Local on your Mac | Ollama, LM Studio or llama.cpp — nothing leaves your Mac |

In **Settings → AI model → Anthropic**, select **Sign in to Claude Code** to use your subscription in the official client installed on the base. From a terminal on the base, you can also run `faro-server claude login`. Open `claude` in your working directory. To continue on mobile, enter `/remote-control` in that session and select **Open my Claude Code sessions** in Faro. Faro chat uses the API key you configure separately. [Installation](https://code.claude.com/docs/en/setup) · [Mobile access](https://code.claude.com/docs/en/remote-control)

You can set a daily or monthly spending cap and connect over 50 external tools through MCP. Prompt caching layout per
provider is documented in [docs/models.md](docs/models.md).

## Build from source

The Apple desktop app runs on Apple silicon Macs with macOS 14 or later. The iPhone and iPad client requires iOS or iPadOS 18.1 or later. Building these apps uses a Mac with macOS 15.6 or later, Xcode 26 or later, Node 26 and Go 1.27.3 or later. [Build the Apple apps](docs/building.md)

To build Faro Server on Linux, follow the [Debian and Docker guide](docs/plataformas.md#install-faro-server-on-debian). The [Android build guide](docs/plataformas.md#build-and-verify-faro-on-android) covers the SDK, tunnel and APK. To build the project’s JavaScript from the repository root, install the dependencies from the lockfile.

```bash
npm ci
npm run build
```

## FAQ

<details>
<summary><b>Which computer needs to stay on?</b></summary>

The computer you chose as your base. This can be your Mac, your Linux PC or the server running Faro in a container. Your phone needs that base running and reachable to send messages and receive replies.

</details>

<details>
<summary><b>What data leaves my base?</b></summary>

A remote model provider receives the request you send it. A local model can process it on the base. The tunnel, connectors, dictation and notifications can contact their respective services according to your settings. [Privacy by feature](docs/privacy.md)

</details>

<details>
<summary><b>Can Faro spend money on its own?</b></summary>

Never without an explicit Face ID or Touch ID approval: a single payment confirmation, a pre-authorized errand with a
strict cap and expiry date, or a store you explicitly trusted with limits.

</details>

<details>
<summary><b>Which languages are supported?</b></summary>

English and Spanish.

</details>

## Thanks

Faro is built on open source work including Electron, React, Vite, Capacitor, Tailscale, the Model Context Protocol
SDK, llama.cpp, node-llama-cpp, sherpa-onnx, Cua Driver, open-computer-use and Hermes Agent. Every
component and its license are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## License

[AGPL-3.0-only](LICENSE.md), © 2026 Luum Labs, with additional terms on Faro's name and icon in [`NOTICE.md`](NOTICE.md)
([`TRADEMARKS.md`](TRADEMARKS.md) explains them in plain words). Contributions are covered by
[`CONTRIBUTING.md`](CONTRIBUTING.md).
