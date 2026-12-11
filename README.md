# Life Bio v2 — Private Oral-History Autobiography PWA

Life Bio captures 10-minute spoken sessions (iOS Safari standalone PWA +
desktop web) and turns them into a human-proofed, verbatim-anchored
autobiography stored in Supabase PostgreSQL. The owner speaks with **Rubi**,
a restrained interviewer grounded in a fixed-budget dossier of the owner's
own recorded memories.

This repository is the **clean-slate v2 rebuild** around the River
Biographical Model (`Eras`, `Arcs`, `Moments`). The v1 repository
(`mattmhown/bio-life`) is preserved read-only as a reference.

---

## Architectural invariants (enforced everywhere)

1. **Zero stored audio, zero backend audio relay.** Live audio streams
   browser → `wss://api.x.ai/v1/realtime` (grok-voice-3.0) directly using a
   short-lived server-minted client secret. Record audio streams browser →
   `streaming.assemblyai.com` with a product-restricted temporary token.
   No audio is ever stored, proxied, or persisted; permanent API keys never
   reach the browser.
2. **Transcript durability outranks everything.** `POST /v1/sessions/finish`
   → `save_session` never rejects because a referenced era/arc/moment was
   deleted: `sessions.focus_era_id`, `focus_arc_id`, `focus_moment_id` are
   soft references (no foreign keys) and `save_session` silently intersects
   `recalled_moment_ids` against existing moments.
3. **100% stateless FastAPI during live calls.** No in-memory session
   state, no per-session locks. Every route is a pure function of its
   request plus Supabase; a restart mid-call breaks nothing.
4. **Hard constant context ceiling ≤ 7,200 chars (~1,800 tokens).** The
   deterministic tiered accumulator in `backend/dossier.py` packs Tier 1
   (Life Spine ≤ 1,800), Tier 2 (Deep Matches ≤ 2,600), Tier 3 (Peripheral
   Index ≤ 1,800) and Tier 4 (Disambiguation & Uncommitted Notes ≤ 1,000).
   Zero live summarisation LLM calls.
5. **Strict verbatim provenance.** Every anchor is
   `{"session_id": "<uuid>", "turn": <int>, "quote": "<exact substring>"}`
   verified whitespace-normalised, case-insensitive against the cited raw
   `user` turn (server-side in `backend/sanitise.py`, re-verified in the
   Proofing Studio UI).
6. **Zero-build solo-owner simplicity.** Vendored Vue 3 production bundle,
   native ES modules, native CSS, `api.php` cURL proxy,
   single FastAPI service, Supabase via PostgREST only. No npm/Vite, no
   pgvector, no vector database.

---

## Domain model

- **Eras** — 10 contiguous non-overlapping life periods (1988–present; the
  latest era is open-ended), seeded once, never topic buckets.
- **Arcs** — 6 Core Arcs (`family`, `friendships`, `relationships`,
  `career`, `beliefs`, `health`) plus owner-creatable `storyline` arcs.
- **Moments** — atomic first-person ("I") memories, M:N linked to eras
  (`moment_eras`, 0 links valid for timeless material) and arcs
  (`moment_arcs`); turning points flagged with `is_turning_point`.

Exactly 6 tables (`eras`, `arcs`, `sessions`, `moments`, `moment_eras`,
`moment_arcs`), 4 views (`era_index`, `arc_index`, `moment_index`,
`session_index`) and 5
RPCs (`get_bootstrap_payload`, `search_moments_hybrid`, `save_session`,
`set_moment_links`, `commit_extraction`). Chapters, themes, discovery
targets, owner profile, entities and the rest of the synthesis layer are
explicitly deferred to a future version.

---

## Repository layout

```
sql/
  001_schema.sql             6 tables, pg_trgm, generated search columns
  002_views_and_rpcs.sql     4 views + 5 RPCs (hybrid FTS+trigram search)
  003_seed_eras_and_arcs.sql 10 eras + 6 core arcs (deterministic UUIDs)
  004_updated_at_and_open_era.sql  updated_at triggers, open-ended latest era
  005_import_legacy_transcripts.sql  v1 raw transcripts → v2 sessions (saved)
  verify_phase1.sql          acceptance tests A1–A13 (scratch DB only)
backend/
  config.py                  env-driven Settings (no CATEGORIES enum)
  db.py                      hardened PostgREST transport (httpx[http2])
  dossier.py                 deterministic ≤7,200-char tiered accumulator
  prompts.py                 Rubi live prompt + extraction rules + tool
  models.py                  strict Pydantic v2 schemas (extra="forbid")
  main.py                    19 stateless /v1 routes + /health
  sanitise.py                shared anchor verification + extraction filter
  xai.py                     ephemeral client-secret minting (server-only)
  assemblyai.py              record token mint + offline extraction only
  requirements.txt
  .env.example
  phase0/                    Grok Voice 3.0 validation harness (run first)
  scripts/reseed_v2.py       chronological legacy replay CLI
frontend/
  index.html                 zero-build Vue 3 template (v2 views)
  styles.css                 v1 Nocturne Brass design system, kept whole,
                             + v2 additions (incl. the phone bottom dock)
  sw.js                      atomic APP_SHELL_CRITICAL cache, SKIP_WAITING
  manifest.json, pcm-worklet.js, vendor/vue.global.prod.js, assets/
  js/
    api.js                   api() proxy wrapper + delta IndexedDB recovery
    audio-capture.js         shared mic graph, dual biquad, 50ms framing
    grok-live.js             Live driver (tool continuation, barge-in, VAD)
    aai-record.js            Record driver (ForceEndpoint/Terminate, 8s wait)
    app.js                   Vue application (Lobby, Listening Room, Atlas,
                             Search, Proofing Studio, Sessions)
  crazy/
    api.php                  FastAPI cURL proxy (adds the shared secret)
    api-config.example.php
data/legacy/                 archived v1 CSV exports (read-only inputs)
tests/                       pytest: dossier ceiling, anchors, extraction
  e2e/                       Playwright run of the frontend on a mocked API
```

---

## Deployment

Step-by-step instructions, including the state of the live project and
how to turn the imported v1 conversations into moments, are in
[SETUP.md](SETUP.md). This section is the short version.

### 1. Supabase

On a project that still holds the v1 schema, first run
`sql/000_preserve_v1_as_legacy.sql`: it moves every v1 table, view and
function, unchanged, into a `legacy` schema the Data API does not expose,
freeing the `sessions` / `eras` names for v2. No row is deleted.

Run the SQL files in order in the Supabase SQL editor:

1. `sql/001_schema.sql`
2. `sql/002_views_and_rpcs.sql`
3. `sql/003_seed_eras_and_arcs.sql`
4. `sql/004_updated_at_and_open_era.sql`
5. `sql/005_import_legacy_transcripts.sql` (copies the 8 committed v1
   raw transcripts into `sessions` as `saved`; skips any already there)

`sql/verify_phase1.sql` holds the acceptance checks (expect all PASS).
Run it on a scratch project or a local Postgres, never on the live
archive: it writes test rows and changes era states while it runs.

Upgrading a database that already ran 001–003: re-run
`sql/002_views_and_rpcs.sql` (every statement is `create or replace`),
then run `sql/004_updated_at_and_open_era.sql`. 002–005 are all safe to
re-run.

Then process the 8 imported sessions oldest first, either in the app
(Extract session → review → Save to archive) or with
`backend/scripts/reseed_v2.py`, an interactive
extract → review → commit loop (requires `SUPABASE_URL`,
`SUPABASE_SECRET_KEY`, `ASSEMBLYAI_API_KEY` in `backend/.env`).

### 2. FastAPI droplet service

System Python 3.10+, no virtualenv, run as root from `/root/life-bio`:

```
mkdir -p /root/life-bio
rsync -a --exclude '.env' --exclude '__pycache__' backend/ /root/life-bio/backend/
rsync -a data/ /root/life-bio/data/
python3 -m pip install --break-system-packages --ignore-installed -r /root/life-bio/backend/requirements.txt
# Ubuntu 22.04 / Debian 11: drop both flags (SETUP.md 2.4 explains them)
cp /root/life-bio/backend/.env.example /root/life-bio/backend/.env
# fill in real values, then:
chmod 600 /root/life-bio/backend/.env
```

`/etc/systemd/system/life-bio-api.service` (based on the proven v1 unit):

```
[Unit]
Description=Life Bio API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
# The backend is a package (relative imports): run it from the repo root.
WorkingDirectory=/root/life-bio
# No EnvironmentFile: the backend loads backend/.env itself.
ExecStart=/usr/bin/python3 -m uvicorn backend.main:app --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=3
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

```
systemctl daemon-reload
systemctl enable --now life-bio-api
curl -s http://127.0.0.1:8787/health
```

The service listens on loopback only. Only `api.php` (with the shared
secret header) ever talks to it.

### 3. Apache web root

`api.php` checks an **access token** before it forwards anything:

- `api-config.php` holds `access_token`. If it is empty or `CHANGE_ME`,
  `api.php` answers `503 ACCESS_NOT_CONFIGURED` for every request.
- Open the app as `https://SITE/?token=<access_token>` and save that page
  to the iPhone Home Screen. The token stays in the URL, so the icon
  keeps it. Every API call sends it as `api.php?token=...`. A missing or
  wrong token gets `403 ACCESS_DENIED` and nothing reaches the droplet.
- No token in the URL, or a wrong one: the app shows Access Denied.
- To rotate, change `access_token` in `api-config.php` and re-save the
  Home Screen icon with the new URL.

Layout on the web host:

```
/var/www/life-bio/            ← frontend/ contents (index.html, js/, …)
/var/www/life-bio/api.php     ← frontend/crazy/api.php (copied to web root)
/var/www/life-bio/api-config.php  ← from api-config.example.php, real values
```

- Copy `frontend/` to the web root.
- Copy `frontend/crazy/api.php` to the web root as `api.php`.
- Copy `api-config.example.php` → `api-config.php`; set `droplet_url` to
  the HTTPS origin that reverse-proxies to `127.0.0.1:8787` and
  `shared_secret` to exactly `BACKEND_SHARED_SECRET` from the droplet
  `.env`. Set `access_token` to a random string (for example
  `openssl rand -hex 8`).
- Enable `mod_proxy`, `mod_proxy_http`, `mod_headers`,
  `mod_rewrite`; the droplet origin vhost must forward
  `https://DROPLET_ORIGIN/v1/*` to `http://127.0.0.1:8787/v1/*`.
- Serve everything over HTTPS (microphones and `AudioWorklet` are
  secure-context only; iOS standalone PWAs require HTTPS).

---

## Configuration

All configuration is environment-driven (`backend/.env.example`):

- `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `BACKEND_SHARED_SECRET`
- `XAI_API_KEY`, `XAI_REALTIME_MODEL=grok-voice-3.0`, `XAI_REALTIME_VOICE`
- `ASSEMBLYAI_API_KEY`, record + extraction model settings
- `MAX_SESSION_SECONDS=600`, `OWNER_NAME`, `OWNER_BIRTH_YEAR=1988`,
  `NARRATIVE_POV=first_person`, optional `CANONICAL_GLOSSARY_JSON`

Deleted from v1 and gone from v2: every `CARTESIA_*` variable, the
`CATEGORIES` enum, all live-session state machinery, `discovery.py`,
`cartesia.py`, and `assemblyai.chat()`.

---

## Verification

```
python3 -m pytest -q                  # from the repo root
python3 -c "import backend.main"      # 25 /v1 routes + /health
node --check frontend/js/*.js frontend/sw.js frontend/pcm-worklet.js
node tests/e2e/run.js                 # frontend on a mocked API (see tests/e2e/README.md)
node tests/e2e/driver.js              # grok-live.js alone, fake socket and mic
```

---

## Cutover checklist (v1 → v2)

v2 was built clean-slate, so the legacy deletions are already reflected in
this tree. Confirm none of the following exist before go-live:

- [ ] No `backend/cartesia.py`, no `CARTESIA_*` anywhere
      (`grep -ri cartesia backend/ frontend/ sql/` → no hits)
- [ ] No `backend/discovery.py`, no `CATEGORIES` enum
- [ ] No `active_sessions` / `state["lock"]` / `prune_active_sessions` /
      `remember_preparation` / `validate_finish_context` / `/v1/sessions/{id}/reply*` / `/pin`
- [ ] No legacy monolithic `frontend/app.js`; `js/` modules only
- [ ] No Pin drawer, `parent_entry_id`, or discovery-target code
- [ ] `frontend/crazy/api.php` deployed to web root; `api-config.php`
      permissions 600
- [ ] `access_token` set in `api-config.php`; `curl -i https://SITE/api.php?path=/v1/bootstrap`
      without `token=` returns `403 ACCESS_DENIED`
- [ ] `sw.js` `CACHE_NAME` bumped (`life-bio-2026-12-11b-v2-river`) and
      `APP_SHELL_CRITICAL` lists every ES module
- [ ] `.env` on droplet contains `XAI_API_KEY` + `ASSEMBLYAI_API_KEY`;
      browser never receives either key

## End-to-end verification checklist

Desktop (Chrome/Safari):
- [ ] App boots past splash; `/v1/bootstrap`
      returns 10 eras, ≥6 arcs, matrix, recent and pending sessions
- [ ] Smart Topic Lobby: open-ended, typed topic, and the Era / Arc /
      Moment buttons (always visible, none selected by default) all start
- [ ] Sheets: action buttons sit on the sheet's bottom edge; no sheet
      scrolls sideways, even with a long era title
- [ ] Life Story: the Memory Map (gold card, gold filled squares) sits
      first, and a gap opens Live aimed at it; era cards show no summary or
      pencil, and the era sheet pins the full summary under its title;
      arc cards centre icon, title, then count and status on one line
- [ ] Atlas holds only Core arcs and Storyline arcs
- [ ] Live: Rubi greets, speaks, captions render; tool call
      `load_topic_context` fires once per topic with no stall (deadlock
      check); talking over Rubi stops her playback and marks her turn
      `INTERRUPTED`; the mic is never held, on speaker or headphones
- [ ] 10:00 timer warn at 2:00 and danger pulse at 0:30; at 0:30 a
      bell chimes once, a "30 seconds left" toast shows and Rubi wraps up
      at her next turn;
      auto-finish at 0
- [ ] Simulate drop (kill network): console freezes timer, offers
      Reconnect & Continue / Finish & Save Now; both work; transcript
      survives a full page reload via IndexedDB recovery banner, whose
      Save now saves it directly (Record recoveries offer only Save now)
- [ ] Record mode: pure transcription; final words survive (50 ms flush +
      ForceEndpoint/Terminate, no AssemblyAI error 3007)
- [ ] Proofing Studio: extraction appears, anchors show VERIFIED against
      raw turns, broken anchor highlights crimson and can be removed;
      commit writes moments; the Memory Map on Life Story fills
- [ ] Search: `Churnside` fuzzy-matches `Chirnside Park`; arc pills and
      Turning Points toggle filter; moment editor saves, links, deletes

iOS Safari (standalone PWA):
- [ ] Add to Home Screen launches standalone with correct status bar
- [ ] Bottom dock (phone widths) reaches Story, Live, Search and Atlas
      (Record is hidden from the dock for now); hidden during a live capture
- [ ] No focus zoom on inputs (16px floor); no rubber-band breakage
- [ ] Microphone permission prompt; audio audibly clean (no aliasing,
      full duplex on the loudspeaker relies on browser echo cancellation)
- [ ] Background the app mid-session (pagehide): timer freezes, recovery
      banner on return, Reconnect & Continue resumes without greeting
- [ ] Service worker update banner appears after deploy; update applies
      only when no session is active
