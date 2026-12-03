<p align="right"><b>English</b> · <a href="privacy.es.md">Español</a></p>

# Privacy

- Your base stores conversations, memory and routines in SQLite and keeps rotating local backups. Faro.app uses
  `~/Library/Application Support/Faro`. Standalone Faro Server on macOS uses `~/Library/Application Support/Faro Server/data`.
  On Linux the default is `~/.local/share/faro`, or `$XDG_DATA_HOME/faro` when you set it. Docker Compose stores the base
  in the `data` volume and its encryption key in `keys`. The optional isolated desktop has its own `desktop-home` volume.
- The base's HTTP service listens on loopback. Paired phones and tablets reach it through the private tunnel.
  iPhone and iPad protect pairing credentials in the Keychain. Android encrypts the pairing record with a key held by
  Android Keystore. The client can also keep unfinished messages locally so you can return to a draft. It keeps up to
  50 drafts for up to 30 days and excludes incognito conversations.
- Time Machine, APFS snapshots and other backup tools can retain older copies of that folder, including an incognito
  conversation backed up while it was open. Forgetting, ending an incognito chat and *Erase everything* clean Faro's
  working data and its own managed backups; they cannot erase copies already held by those external tools. Faro does
  not exclude your data from Time Machine. You control exclusions and retention in your backup tool.
- Luum Labs operates no service that receives your conversations and uses no advertising, telemetry or analytics in Faro.
  The iPhone and iPad app declares no tracking or collection by its publisher.
- The App Store edition asks Apple for products and transactions associated with your purchasing account. Faro verifies the transaction on the device and keeps the cutoff for its notification extension there. Conversations and tasks stay on your base. The free GitHub edition works without consulting your purchases.
- The following features contact external services when used.
  - The model provider you choose receives the request. A model hosted on your own base can process it there.
  - your balance, when the chat shows what is left for the model: Faro asks OpenRouter (`GET /key`, and `GET /credits`
    only if that key says nothing) or DeepSeek (`GET /user/balance`), with your key, and only if the agent you are
    talking to thinks with that provider. The request carries no message and no memory. It is made when the chat opens or
    you change the agent or its model, when a turn ends, when your providers or caps change or the connection to your base
    comes back, never on a timer, and at most once in about 90 seconds unless you press refresh in the lamp's sheet; if it
    fails, nothing is shown. The other providers' balances come with the answers you already asked for, or Faro adds up what it spent itself;
  - In ordinary chats, the configured search providers and the public indexes Faro selects for the topic can receive the search terms.
    When searching a specific Reddit community, Faro may send the topic name to Spanish Wikipedia to look up its English equivalent. Threads and comments come from the index or archive identified in the result.
    In incognito chats and with a local model, Faro sends those terms only to DuckDuckGo when it needs a search engine.
    A local model can also consult selected sections of the Swift 6.4 manual on the Mac. When they cover the question, the search works offline.
    When Faro opens an external source, its publisher receives the requested URL.
  - your memories (to index them) and memory searches, through Venice or OpenAI **only when that is your main agent's
    own provider** (never through another provider you did not choose for Faro, never for incognito chats, and never
    when you use a model on your Mac or turn on *Search by meaning on this Mac*);
  - your voice when you dictate, through Groq, Venice or OpenAI if you have connected one, unless dictation is set to
    Parakeet (installing it does that) or to the Mac's own recognition; and the text Faro reads aloud, through Venice or
    OpenAI if you have connected one, unless you chose the Mac's voices, or through Groq if you chose its voice (it
    reads English only). Never for incognito chats or agents on a model on your Mac: those use the Mac's own dictation
    and voices;
  - the description of an image you ask Faro to create, through Venice or OpenAI (or a local server you set up);
  - the sites and services you ask Faro to use, and the connectors you add;
  - Tailscale coordinates the private connection between your iPhone, iPad or Android device and the base.
    If you enable Apple push notifications, the base sends Apple the device's push token, a generic alert and an encrypted
    payload. The paired iPhone or iPad can decrypt the notice for the lock screen.
  - downloads you ask for: the dictation and local semantic-search (`bge-m3`) models from Hugging Face, Proton Mail Bridge and, if you say yes, Proton's
    command-line tools for Pass and Drive, `uv` for Python connectors;
  - the installed app's check for a new version on GitHub, whose signature is verified with a key the app carries.
- Standalone Faro Server keeps stored credentials encrypted. Its default key file on macOS and Linux is
  `~/.config/faro/server.key`. Back it up privately and separately from the base data. [Server storage and recovery](plataformas.md)
- In the installed Mac desktop app, your API keys, passwords and cards are in one encrypted file whose key the macOS Keychain
  releases only to Faro's signed app. While you develop (`npm run app`) they are in a plain `secrets.dev.json` file
  (readable only by you) in `~/Library/Application Support/Faro Dev`, separate from the installed app, on port 47822 by default. The installed app imports a leftover development secrets file in its own data folder into encrypted storage, verifies the write, then removes the plaintext file. For everyday use, install the [downloaded app](../README.md#get-faro) or [build it yourself](building.md#for-everyday-use).
- *Settings › Your data* exports a copy of what Faro keeps about you (your conversations, memory, routines, standing
  instructions, the Bitácora, payments, what you approved and the labels of your Cofre; never a password or card
  number), or erases it. Erasing also empties plugins' data folders; your passwords and cards, the model and your paired
  devices stay.

## Locked-screen access and uninstalling

*Settings › This Mac › Use the Mac with the screen locked* is optional and asks for administrator approval. It
installs a root service, its installer, a shield and watchdog in `/Library/Application Support/Faro/LockedUse`, a
LaunchDaemon and an authorization plug-in. It saves and extends the `system.login.screensaver` authorization rule;
FileVault's boot login is unchanged. Remove protected access in that same settings panel before deleting Faro.app.
Dragging the app to the Trash does not remove these system components. If the app is already gone, run:

```bash
sudo "/Library/Application Support/Faro/LockedUse/FaroLockInstaller" recover
```

This restores the saved rule and removes Faro's installed components. If recovery reports an error, keep the
installation intact and reinstall the same signed Faro version for its recovery panel. Do not delete the plug-in or
reset the authorization database by hand. [Exact paths and recovery](../native/locked-use/README.md#removal-and-recovery).

The data folder, **Faro Safe Storage** Keychain item, login item and optional stay-running supervisor are separate
from Faro.app. [Their removal and retained backups](../SECURITY.md#uninstalling-faro).
