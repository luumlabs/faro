<p align="right"><b>English</b> · <a href="features.es.md">Español</a></p>

# What Faro does, in detail

- **It reads what you hand it, and it listens.** Attach a PDF, a Word document, a spreadsheet or a photo. Hold to talk
  and hear the answer. Press <kbd>⌥</kbd> <kbd>Space</kbd> anywhere on the Mac for a quick question. When a table, a
  chart or a few slides say it better, that is what you get.
- **It shows its work.** Faro puts a picture in the chat to show how it did a step, to compare a before and an after,
  or to explain something: what its browser or your Mac showed, a picture already in the chat, or one from a safe link
  or file. Charts come as bars, lines, pies and more, plus hierarchies, calendars, 2×2 matrices and flow diagrams. Slides
  have layouts for a picture with points, cards, steps, before and after, a callout, a gallery and links, and a slide
  that asks you to choose lets you answer in your own words on the slide.
- **It tells you what is left for the model.** A small lamp in the chat's header shows, for the model you are using,
  what is left of your balance or quota where the provider says so (Faro asks OpenRouter and DeepSeek; Venice sends it
  with its answers), what is left of your own caps, or what Faro has spent today and this month. When nothing says,
  nothing is made up. What is asked, and when, is in [privacy](privacy.md).
- **It brings you files from your Mac.** Ask for a photo, a video, a sound or a document and Faro looks for it with
  Spotlight and in your Photos library, newest first, by words, kind and how recent. It hands it to you in the chat: a
  photo shows as itself (an iPhone's HEIC too), a video plays there and opens big, a sound plays in its row, and you
  can save any of them, or share it from the iPhone or the iPad. It never looks in Faro's own data, your keys, your
  mail, your browsers or hidden folders.
- **A specialist when a theme keeps coming up.** When you keep bringing Faro the same theme (travel, cooking, a hobby
  of yours), it offers you once a specialist agent for it: a card in the Logbook with its hand-drawn emblem (which then
  goes with it in your team), what it would use and its instructions. *Create* makes exactly that agent and opens its
  chat; *No, thanks* is never asked again for that theme. Faro looks once a day while you are away, only at what you
  wrote in your chats with it (never an incognito chat, nor what a page or a mail said), and its one small model call
  counts in what it spends by itself.
- **Short chat titles.** Faro gives each chat a short title after its first answer and changes it only when the topic
  really changes. Rename a chat in the sessions sheet, on the Mac, the iPhone or the iPad, and Faro leaves the name
  alone. What you asked it to forget, and anything from an incognito chat, never reaches a title.

## Long jobs and handing over control

- **Progress that survives.** While Faro works on something long, the chat shows the step it is on, what is done and
  what is left. A short summary of it (the goal, what is done and pending, the last step it checked) is kept with the
  chat, so it survives a long conversation's summaries and a restart.
- **Messages while it works.** What you write while Faro works reaches it at its next step, never ahead of a step you
  have to approve. Several messages in a row are answered together in one turn, with their attachments, also after a
  restart.
- **Handing over control.** When you take the browser or the Mac, or Faro hands it to you (a CAPTCHA, a code), a hold
  you forget does not stay for ever. A strip with *Return control* shows while you hold it, and after 10 minutes without
  activity it says you have held it for a while. A browser hold nobody touched for 30 minutes is given back by itself;
  a Mac hold is given back after 15 minutes without activity, once you have not touched the keyboard or mouse for a
  minute (never while you may be using the Mac). Neither says the job was done. A hold in one chat does not freeze the
  others.

## Voice, images, plugins and connections

- **Hold to talk**, in the conversation or in the <kbd>⌥</kbd> <kbd>Space</kbd> panel. The app records, the server
  transcribes with the engine you chose, and the result is sent as a message. Answering out loud is a setting, off
  until you turn it on, and every answer has a "Listen" button.
- **Engines.** Faro picks one from what you have connected. To dictate: Groq, Venice, OpenAI, a local
  OpenAI-compatible server (whisper.cpp, speaches) or macOS's on-device recognition (`native/voice`). To speak: Venice
  (Kokoro), OpenAI, a local server (Kokoro-FastAPI) or the Mac's own voices; and Groq (Orpheus), in English only and
  only if you choose its voice.
- **Dictation on the Mac.** In *Settings › How I work* you can install the Parakeet model (670 MB): what you say is
  transcribed on your Mac and never leaves it, and the iPhone and iPad use it too. It understands Spanish and English,
  and other European languages, with punctuation, and tells the language by itself. An older model, SenseVoice
  (240 MB; English, Chinese, Japanese, Korean and Cantonese, no Spanish), keeps working where it is installed. Faro
  downloads only each model's pinned files, checks each one's size and SHA-256, and runs every take in a process of its
  own, boxed and without network.
- **Images**: `image_generate` with Venice, OpenAI or a local server. Charts, tables and slides are drawn by the
  interface.
- **Attachments**: PDF, Word and similar (`.docx`, `.doc`, `.odt`, `.rtf`), spreadsheets (`.xlsx`, `.csv`, `.tsv`),
  text and saved web pages, next to photos. Programs and compressed files are refused; nothing in a file is ever run.
  A document counts as outside content, even when you attached it.
- **Plugins** (`<data>/plugins/<name>/plugin.json`): instructions the agents read, plus tools in JavaScript. Agents
  write them with `plugin_create`. Faro ships with "Clima" (weather) and "Resumen de la mañana" (the morning brief).
- **Connections**: a gallery of more than 50 services (`server/src/services/connectors.json`). Those with OAuth and
  dynamic registration connect in one click: Faro registers itself, you sign in in your browser, and the tokens are
  kept in Faro's secret store and refreshed. Others take a key, or an OAuth client you create. Any MCP server can be
  added by address. For Python connectors Faro downloads one pinned version of `uv` and checks it against the checksum
  it carries.
- **Proton**: connected by talking. Faro downloads and verifies Proton Mail Bridge (pinned hash, signature,
  notarization), installs it only after your yes, and pins Bridge's certificate. If you say yes, it also downloads
  Proton's command-line tools for Pass and Drive, checked against the hashes it carries. Your Proton password never
  touches Faro.
- **Apple apps** (`server/src/tools/apple.ts`): searching, reading, drafting and sending mail (in "Ask me first" the
  approval card shows the recipients, the subject and the whole text; in Automatic, if you did not say whether to send
  it now or show it to you first, the agent is asked to check with you in the chat: that is the agent following you,
  not a lock), contacts by name ("mum"), notes, Shortcuts, reading the
  Messages history (it needs Full Disk Access) and sending an iMessage. When macOS refuses a permission, the error says
  which switch to turn on.
- **Money**: bank data arrives through SimpleFIN (United States and Canada), Enable Banking or GoCardless (Europe and
  the UK; GoCardless only for accounts that already exist), Pluggy (Brazil) or Akahu (New Zealand), read-only. It is
  stored encrypted, and you decide whether Faro sees nothing, balances only, or balances and transactions. Actual Budget
  installs in one click, in a container engine you already run or inside Faro's sandbox, and opens in a window beside
  the chat. When Faro reviews your movements and cannot settle one, it waits longer each time before trying that one
  again, stops after three tries that settle nothing and says the review needs attention, and starts again when a new
  movement arrives, you answer or you press *Review now*.
- **The Vault**: search your saved accounts by name or kind and edit one (a new password, the user, the sites, the
  agents allowed) without the saved secret ever being shown. On the iPhone and iPad Face ID signs the change, and a
  phone cannot widen which agents may use an entry.

## Memory

1. **A profile** of what Faro knows about you, always in the prompt. It is rebuilt at night from confident facts,
   without a model call. Corrections update their generated lines while preserving sections you wrote.
2. **Memories**: atomic, with a kind, an importance and an origin (you said it, Faro observed it or Faro inferred it).
   When available, Faro keeps the supporting source and words. Repeating a source is not new evidence; missing
   historical provenance is not guessed. Recall is hybrid: SQLite FTS5 plus embeddings from your main agent's own
   provider when it offers them (bge-m3 on Venice, text-embedding-3-small on OpenAI, or bge-m3 in your own Ollama on
   this Mac), or from **Search by meaning on this Mac** (*Settings › AI model*, a free 635 MB bge-m3 model running
   inside Faro with nothing leaving the Mac), weighed by relevance, importance, confidence and age, five at most. Your
   memories are never sent to a secondary provider you did not choose for Faro. When a cloud embedding provider has no
   credit, refuses the key or has no key left to send, Faro pauses it (an hour, then longer, up to a day), tells you
   once in the Logbook, and uses the Mac's model if you turned it on or searches by words meanwhile.
   Explicit authentication answers are excluded from learning and automatic memory or skill recall;
   original records remain available for owner administration.
3. **Reflection**: a while after a conversation goes quiet, a background pass turns what is new into memories, an
   episode (what happened, what is still open), lessons for the agent's notebook and follow-ups. Only your own words
   are recorded as your statements; observations and inferences are distinguished from them.
4. **Skills**: each agent's own procedures, which it writes, improves, merges and archives as it works.
   Manage them in the conversation: “Show your archived skills”, “Restore X”, “Show what changed in X” or
   “Undo that change in X”. Faro uses retained history; incompatible later edits are preserved and explained. Faro
   keeps them short: past 8 KB a skill is advised to move its detail to `references/` (saving is never refused). The
   weekly pass that archived what nobody used, merged duplicates and trimmed repeated lines is off, because it could
   rewrite a skill you taught.
5. **Compaction** of long conversations into a running summary. Faro can look up retained tool results when needed,
   under the same privacy and forgetting rules. Action references identify attempts; success still needs evidence.
6. **Forgetting, for real**: one list names every place that may repeat what Faro learned, and forgetting cleans them
   all. Your own messages stay yours to delete. Archiving keeps a skill for later; restoring or undoing a change
   does not reverse an explicit request to forget its contents.
