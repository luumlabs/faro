<p align="right"><b>English</b> · <a href="security-model.es.md">Español</a></p>

# Security model

An agent that acts for you is only worth having if you can trust it with your things. Faro is built on one idea:
**the model decides what to do, but it never holds what is valuable, and it never has the last word on money.** The
server on your Mac enforces that in code, whatever the model says.

## What the model sees, and what it never sees

| The model sees | The model never sees |
|---|---|
| What you write and the documents you attach | Your passwords and your card numbers |
| The pages, emails and app windows it reads to do the job | One-time codes you type into a page yourself |
| The memories that matter for this message | A password you write in the chat as a password: it goes to the Vault and leaves the conversation |
| Your balances and transactions, only as far as you allow | Your bank credentials, API keys and sign-in tokens |
| The names of your saved accounts: label, site, username, last four digits | What a password manager's page shows: hidden from what it reads, and no screenshots there |

With a cloud model, the left column travels to the provider you chose. With a model on your Mac, nothing leaves it.

Faro spots a password in the chat on your Mac, without asking a model, by how it is written: a label such as
"password:", or an email with the password on the next line. A password mentioned in passing, without either, reaches
the model like any other text. The sure way is to save it in *Settings › Passwords and cards*.

## The Vault

Your passwords and cards live in the Vault: one encrypted file whose key the macOS Keychain releases only to Faro's own
signed app. The model knows an account by its name, its site and its username, never by its secret. When a page asks
you to sign in, the Vault fills the field itself, and only if the site is the one the account was saved for, the field
is the right kind of field, and the permission gate allowed it. Nothing reads the value back. This works in Faro's own
browser, and also when Faro drives Chrome or Safari on your Mac: there the helper checks the page's origin again right
before typing, accepts https only, and does not type if the page changed.

What a page hides stays hidden. A value masked in a reading cannot be typed later, whole or piece by piece. On a
password manager's page the agent gets no screenshots at all, because pixels cannot be masked.

Paying follows the same pattern. Faro asks for an authorization with the exact total; it is good once, for 20 minutes,
on that site only. Then the Vault fills the card.

## Permissions by tier

Every action with an effect is described by the server, not by the model, as an action with a risk tier:

| Tier | Examples | Automatic (default) | "Ask me first" |
|---|---|---|---|
| 0 · look | search, read pages, see balances, look at an app | does it | does it |
| 1 · reversible | type into a form, create a reminder, press in an app | does it, and logs it | does it, and logs it |
| 2 · leaves your hands | send a message or a form, delete, the terminal, sensitive apps | does it | asks you |
| 3 · money | pay | asks you, with Face ID or Touch ID | asks you, with Face ID or Touch ID |
| 3 · credentials | sign in with the Vault | does it | asks you, with Face ID or Touch ID |

- **Automatic** is the default: Faro gets things done and shows a card only for money, for Faro's own secrets through
  the terminal, and for a few things that are always yours to decide: a change to your Apple Calendar, letting one
  agent reach another's work, any action of a connector you added (Faro's own Proton connector is the exception), and
  a CAPTCHA, which Faro hands to you. What is delicate or unclear, the agent is asked to settle with one sentence in
  the chat when you give the errand ("shall I send it now, or show it to you first?"); that is the agent following you,
  not a lock. **Ask me first** is one switch away.
- **"Show me first" is yours to say, any time.** Faro prepares it, shows it to you whole and waits for your word. That
  is the agent following you, not a lock: reading, searching and preparing go on meanwhile.
- **Standing instructions** are kept in your own words ("always show me work emails"). Every agent reads them, and you
  can see and remove them in Settings.
- **Rules** allow, ask or block a kind of action or one tool, per agent, and optionally only on one site, store or app,
  under an amount per purchase and within a budget per day, week or month. A "never" always wins. Between allowing and
  asking, the most specific rule wins; on a tie, Faro asks.
- **A purchase authorized ahead** ("find it, and if it is under 60, buy it") shows one card right then, with what, the
  maximum, the currency and until when (30 days at most). With your yes, Faro pays once, within the maximum, and the
  total has to be on the payment page.
- **With nobody in front, Faro only looks.** A background pass may read, and may tell you or ask you. It does not send,
  delete, pay or reorganize your things unless a rule of yours allows exactly that.

## Face ID and Touch ID, only where it counts

Faro does not ask you to prove who you are in order to get work done. Proof is kept for money and secrets: paying,
saving a password or a card, connecting a model's key, raising the spending cap, connecting a bank or letting Faro see
more of your money, and exporting or erasing everything. On the iPhone and iPad that proof is Face ID (or Touch ID); on
the Mac it is Touch ID, or macOS's own owner authentication (an Apple Watch or your login password) when the Mac has no
Touch ID. It is never a plain OK button. One rule sits under all of it: narrowing what Faro may do is free from
anywhere; widening it is yours to prove.

## A private tunnel, not a public door

- Each app carries its own Tailscale node (`tsnet` on the Mac, TailscaleKit on the iPhone and iPad). You sign in to
  your Tailscale account once on each; you do not need the Tailscale app, and nothing is exposed to the internet: no
  Funnel, no Serve.
- The Mac's node lets through only devices that belong to your own Tailscale user. Other users and tagged devices are
  refused. Neither node uploads logs to Tailscale.
- You pair a device by scanning a one-time code, valid for 10 minutes. The device then creates a P-256 key in its
  Secure Enclave, bound to Face ID; what you approve from it is a signature over the exact action. A device token
  unused for 90 days expires.
- Notices with the app closed are optional and use your own Apple push key. Faro sends straight to Apple, with no
  relay; Apple carries a generic line and ciphertext, sealed with a key only your Mac and your device hold.

## What Faro reads cannot give it orders

- Pages, emails, attached documents and connector answers are information, not authority. A conversation that read
  any of them is marked, and from then on only your own words can become facts about you.
- After reading outside content, the agent does not open an address it put together itself: a path or a query it
  wrote could carry your data to someone else's site. It opens links exactly as they came from outside (your words, a
  search result, a page, an email), the home page of a site that came up (in Automatic, of any site), any page of
  your own sites (one Faro opened for you before reading anything from outside, one with a login in the Vault, one
  where you took control) and the Actual Budget Faro runs for you. When it turns an address down, the agent is told
  what it can open instead.
- Faro's web tools and its own browser reach the public internet only. Every address and every redirect is resolved
  and refused if it points at your Mac or your local network. The one exception is the Actual Budget server Faro runs
  for you on your Mac.
- The terminal, the plugins and local connectors run inside the macOS sandbox (Seatbelt), and without it nothing runs.
  The Keychain and Faro's own database and secrets are closed to them in every mode. The one exception is Faro's own
  Proton connector, which can use the Keychain, where Proton's official tools keep their sessions. Plugins and
  connectors, and the terminal in "Ask me first", are also kept out of `~/.ssh`, your mail, your messages and your
  browsers' profiles. Connectors made by others (npx, uvx, any program) are also kept out of the files where your own
  tools keep tokens (`~/.npmrc`, your shell's startup files and history, other assistants' folders, other clouds'
  command-line tools, password managers and chat apps) and out of the copies Faro makes of the files it uploads to a
  web page. When they have network (local connectors always do), they can also reach your local network. Local
  connectors, and the terminal in Automatic, can also reach other services on your Mac (Proton Mail Bridge, a local
  database), never Faro's own server.
- In Automatic the terminal works across your home folder and can open apps and script them (macOS asks you the first
  time Faro scripts each app): that is the choice that mode makes.
- Faro's app tools never drive the Keychain, password managers and authenticators, Proton Mail Bridge, the security
  panes of System Settings, or Faro itself. That list binds those tools, not the terminal in Automatic.
- The installed app checks its own files before it runs: anything changed, missing or added since it was built, and Faro
  does not start (`/Applications/Faro.app/Contents/MacOS/Faro --faro-self-check` prints the result). It refuses to start
  with any other command-line switch (debugging ones included) and ignores every `FARO_*` variable.

<details>
<summary><b>The fine print</b>: signatures, tokens, payments, plugins</summary>

- **Signatures.** Approving from the iPhone signs `faro-approval:v2:<id>:<decision>:<action hash>:<rule limits>`. A
  change made from the iPhone that widens what Faro may do signs `faro:<METHOD> <path>:v1`, a one-use nonce and the
  SHA-256 of the request body, so a card number or a bank token is signed without being written anywhere. On the Mac,
  the proof unlocks a token that only Electron's main process holds.
- **"Always" on a card** creates the rule from the action itself (its site, app and currency); only the money limits
  are yours to choose. Paying without asking needs a rule tied to one exact site.
- **Outside content and rules.** In "Ask me first", once a task has read a page, an email or a connector answer, a
  broad rule for tier 2 or above is not enough and Faro asks anyway. Only rules bounded by a money limit, or by the site
  for a payment or a password, still apply. The same holds for every background pass, in either mode. Saving a memory
  or a note for the agent becomes tier 2.
- **Tokens.** Electron hands the tokens to the server and to the window over IPC, never in arguments or environment
  variables, and every restart comes with new ones. The agents' browser has a token of its own that is useless for the
  API. Electron's fuses keep `Faro.app` from being used as a plain Node or debugged through `NODE_OPTIONS`; cookies on
  disk are encrypted.
- **Payments.** `payment_authorize` (tier 3, with the exact total) creates the 20-minute, single-use authorization for
  that site. With it the agent can fill the card and press "Pay" on a page that shows that total; without it, that
  button is tier 3. Every payment goes into the ledger.
- **Network.** The server answers only to Faro's own origins (CORS). The iPhone arrives through `faro-tsnet`, which
  adds the device's identity and strips forged headers. Every call needs the desktop's token or a paired device's
  token.
- **Plugins.** Each tool runs in its own Node process under Node's permission model, inside the sandbox: it reads only
  its folder, writes only to `data/`, cannot start programs and has network (never your Mac) only if the plugin
  declares it. A tool with network counts as sending data out (tier 2).
- **Agents among themselves.** One agent reaches another's memory, artifacts or boards only through a broker, with a
  grant from you. Sensitive memories (health, money and the like) stay with the main agent unless you say otherwise.
- **Mac helper.** Cua Driver is taken only from the exact release Faro was tested with, as its publisher signed it, and
  signed again with the rest of Faro. `macctl` starts it as its own child and talks to it over pipes: there is no
  socket for another program to slip into.

</details>
