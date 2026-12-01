<p align="right"><b>English</b> · <a href="how-it-works.es.md">Español</a></p>

# How it works

```mermaid
flowchart LR
  subgraph phone["iPhone or iPad"]
    ios["Faro for iPhone and iPad<br/>same interface, Capacitor shell"]
    enclave["Secure Enclave key<br/>Face ID signatures"]
  end

  subgraph tunnel["Private tunnel, your tailnet"]
    tsnet["faro-tsnet<br/>embedded Tailscale node"]
  end

  subgraph mac["Your Mac"]
    subgraph app["Faro.app, Electron"]
      ui["Window, menu bar, quick panel<br/>Logbook, Faro, Money"]
      browser["Agents' browser<br/>own Chromium, own cookies"]
      vault["Vault<br/>encrypted, key in the Keychain"]
    end
    server["Faro server, Node<br/>127.0.0.1 only"]
    gate["Permission gate<br/>tiers, rules, approvals"]
    db[("SQLite<br/>memory, chats, routines")]
    macctl["macctl and Cua Driver<br/>your apps, by accessibility"]
    box["Sandbox<br/>terminal, plugins, local MCP"]
  end

  subgraph outside["Outside"]
    models["Model provider<br/>or a model on your Mac"]
    web["Websites and connected services"]
  end

  ios <--> tsnet
  enclave -.-> ios
  tsnet <--> server
  ui <--> server
  server <--> db
  server --> gate
  gate --> browser
  gate --> macctl
  gate --> box
  gate --> vault
  vault -- "fills the field" --> browser
  vault -- "fills the field" --> macctl
  server <--> models
  browser --> web
```

The model proposes, the gate decides, and the Vault fills in what the model must not see.

<details>
<summary><b>The detailed map</b></summary>

```
iPhone, iPad (Capacitor + the same UI) ── TailscaleKit ─────┐
  Secure Enclave key, Face ID                               ▼
Mac: Faro.app (Electron)                          faro-tsnet (tsnet: its own node, "faro-mac", in your tailnet)
 ├─ window (React; paper and ink), menu bar, ⌥Space panel   │  proxy that adds the tailnet identity of the device
 ├─ Touch ID or owner authentication (faro-auth)            ▼
 ├─ secrets: one encrypted file, its key in the Keychain
 ├─ agents' browser (Chromium, its own cookies, public internet only)
 └─ Faro server (Node, 127.0.0.1) ◄─────────────────────────┘
     ├─ agents: a loop with tools; a main agent and specialists; delegation through a broker
     ├─ providers: DeepSeek · Venice · Groq · Anthropic · OpenAI · ChatGPT · Google Gemini · xAI Grok · OpenRouter · OpenCode Zen · local
     ├─ voice: dictation (Groq Whisper, Venice, OpenAI, a local server, on-device macOS, Parakeet on the Mac) and speech (Venice, OpenAI, Groq in English, a local server, the Mac's voices)
     ├─ images: Venice, OpenAI or a local server
     ├─ memory: profile + memories (FTS5 + embeddings) + reflection in the background + skills
     ├─ permission gate: risk tiers, rules, approvals with Face ID / Touch ID
     ├─ routines, planned checks and initiative (off / suggest / act), quiet hours
     ├─ vault: passwords and cards the agents never see
     ├─ macctl (Swift) + Cua Driver: using the Mac's apps through accessibility
     ├─ Apple apps (JXA): Mail, Contacts, Notes, Shortcuts, Reminders, Messages (reading, and sending iMessages)
     ├─ calendar: Faro's own, importing from Apple Calendar
     ├─ Proton Mail, through Proton Mail Bridge
     ├─ MCP: any server (stdio, HTTP or SSE) and a gallery of connectors
     ├─ plugins: skills and JavaScript tools in a sandbox (agents can write them)
     ├─ sandbox (Seatbelt): the terminal, plugins and local MCP servers
     └─ money: bank feeds, read-only, and Actual Budget
```

</details>
