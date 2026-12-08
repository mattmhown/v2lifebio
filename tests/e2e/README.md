# Frontend end-to-end check

`run.js` serves `frontend/` from a local static server, mocks `api.php`
(fixtures in `mock.js`) and replaces `WebSocket` with a scripted fake for
Grok Voice and AssemblyAI. It then drives the app in headless Chromium at
phone width (390 px) and desktop width, and prints one PASS/FAIL line per
check. Exit code 0 means every check passed with no console errors.

```
node tests/e2e/run.js
```

It needs Node 18+ and Playwright with Chromium installed (for example
`npm i -g playwright && npx playwright install chromium`). Screenshots of each
screen are written to `tests/e2e/shots/`, which is git-ignored.

## What it covers

- Home, Search, Atlas (Era × Arc matrix), the Smart Topic Lobby for Live
  and Record, Proofing, the recovery banner, and the private-archive splash.
- Live: socket URL and subprotocol, the `session.update` shape, the
  half-duplex mic rule (including Resume after an audio interruption),
  cumulative partials, deduplicated finals, deadlock-free tool continuation,
  Interrupt with late events dropped, drop → Reconnect & Continue, a timer
  that stays frozen while dropped or interrupted, and Finish waiting for the
  owner's last words.
- Record: binary 50 ms frames, a formatted final that replaces the
  unformatted one, a pagehide partial replaced by its final with no
  duplicate, and ForceEndpoint + Terminate.
- Recovery: `session_meta` holds only the plan's fields, and turns are
  appended and cleared after save. When IndexedDB is unavailable, the owner
  sees one warning.
- Request bodies sent to the mocked API (`prepare-live`, `reconnect-live`,
  `finish`, `commit`, moment `PATCH`).

## What it does not prove

- The fake sockets follow the event shapes the drivers were written
  against. They are not recordings of the real xAI or AssemblyAI services. A
  real Grok Voice session and a real AssemblyAI session still need to run,
  ideally with their raw event logs kept and replayed here.
- The service worker is blocked during the run.
- No iOS Safari: the plan's iOS Safari standalone-PWA test (including airplane
  mode mid-call) has to be run by hand on a phone.
- No real Supabase or FastAPI: the backend has its own pytest suite in
  `tests/`.
