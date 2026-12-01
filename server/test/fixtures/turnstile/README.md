# Turnstile / human-verification fixture

Cloudflare's **official test keys** (only valid on `localhost`/`127.0.0.1`) and deterministic stand-ins for the tests of
the human-verification fix. Nothing here
solves a real challenge, reads a token or evades a detection: the fixture only reproduces the *shape* of a gated page.

## Official keys

| Page | Sitekey | Behaviour | Expected verdict |
|---|---|---|---|
| `pass.html` | `1x00000000000000000000AA` | always passes | `clear` (evidence: no barrier, no challenge frame) |
| `fail.html` | `2x00000000000000000000AB` | always fails | `blocked` or `unknown`, **never** `clear` |
| `interactive.html` | `3x00000000000000000000FF` | forces an interactive challenge | the user's case: a human must tap the checkbox |

The pages load `https://challenges.cloudflare.com/turnstile/v0/api.js` exactly as a site does; the only local part is
where the outcome is written. `keys.ts`/`page.ts` are the single source of truth used by the tests.

## Automated tests (no network, no Electron)

```bash
cd server
node --test test/turnstile-fixture.test.ts
node --test test/challenge-verdict.test.ts test/challenge-session.test.ts test/challenge-flow.test.ts
cd ../desktop
node --test test/challenge-geometry.test.ts
```

- `simulated/gated.html` is a Cloudflare-shaped interstitial (`Additional Verification Required`, `Ray ID`) with the
  challenge frame on a **second loopback origin**, i.e. a real cross-origin iframe (OOPIF in Chromium).
- `simulated/challenge-frame.html` is a checkbox widget that posts a one-use token to the parent, like the real one.
- `simulated/protected.html` (destination, no markers) and `simulated/blocked.html` (the visible `600010` error family)
  cover the `clear` and `blocked` verdicts.
- `serve.ts` starts the two origins on `127.0.0.1` for a test; it refuses path traversal and never leaves the machine.

## Live half (opt-in, needs network)

```bash
FARO_TURNSTILE_LIVE=1 node --test test/turnstile-fixture.test.ts   # only checks the official client is reachable
```

## Manual run with a real browser / real iPhone (required for what simulation cannot prove)

1. Serve this folder (`python3 -m http.server 8099 --bind 127.0.0.1` inside `fixtures/turnstile/`).
2. In Faro's agent browser, open `http://127.0.0.1:8099/interactive.html` (the gate allows `127.0.0.1` in dev/test
   mode only; on a packaged build use the app's test harness `npm run test:browser -w desktop` instead).
3. Ask the agent to continue; when it hands the control over, take it from the iPhone.
4. **Expected geometry:** while you solve it, rotating the phone, opening the keyboard or resizing the Safari chrome must
   **not** move or re-lay out the page: the stream letterboxes, the screenshot keeps the same page geometry. Taps still
   land where you touch.
5. Tap the checkbox with the official `3x…FF` key; press «Listo, sigue».
6. **Expected verdict:** the chat says the challenge was *not* confirmed (`unknown`) unless the page itself yields real
   evidence (`cf_clearance`, barrier gone, or the URL re-checked). It never says «verificado» from the tap alone.
   With `pass.html` the barrier is absent from the start; with `fail.html` the page shows its error and the verdict must
   be `blocked`/`unknown`.
7. Repeat 5 times; a tap started in one display generation and delivered in another must be discarded (the page does not
   receive a click at the wrong place) and the phone says the page moved.

### Is the CDP attach to the challenge iframe necessary? (measurement)

Evidence already in the tree (asserted by
`desktop/test/manual-oopif-input.test.ts`):

- On a page whose challenge widget is an **out-of-process iframe** (Turnstile always is), the root
  `webContents.sendInputEvent` is delivered to the parent's `<iframe>` element; the child document receives **zero**
  events (`desktop/test/manual-oopif-input.test.ts`: only the child CDP session receives `mousePressed/Released`, and the
  root gets no native events).
- So the CDP attach is **necessary** for correct OOPIF delivery, not an optional optimisation. The human path keeps it
  as short as possible: it is acquired per gesture and released when the gesture ends (`releases === 1`), never held
  between «Tomar el control» and the tap, and a same-process page never attaches it (that test asserts
  `selections === 0` and `calls.length === 0`).
- The new freeze/hit-test code does **not** add a second attach: pages without out-of-process frames get the cheap
  confirmation without any debugger; pages with them are confirmed by the same `pointerTarget` the native route already
  needed.

What cannot be proven without a physical iPhone + real Cloudflare page: whether Cloudflare *accepts* the token from this
embedded browser, and whether the CDP attach influences that decision. The protocol above measures it with the official
keys; no result here claims it beforehand.
