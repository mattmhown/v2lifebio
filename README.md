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
   native ES modules, native CSS, Apache Basic Auth → `api.php` cURL proxy,
   single FastAPI service, Supabase via PostgREST only. No npm/Vite, no
   pgvector, no vector database.

---

## Domain model

- **Eras** — 10 contiguous non-overlapping life periods (1988–2026), seeded
  once, never topic buckets.
- **Arcs** — 6 Core Arcs (`family`, `friendships`, `relationships`,
  `career`, `beliefs`, `health`) plus owner-creatable `storyline` arcs.
- **Moments** — atomic first-person ("I") memories, M:N linked to eras
  (`moment_eras`, 0 links valid for timeless material) and arcs
  (`moment_arcs`); turning points flagged with `is_turning_point`.

Exactly 6 tables (`eras`, `arcs`, `sessions`, `moments`, `moment_eras`,
`moment_arcs`), 3 views (`era_index`, `arc_index`, `moment_index`) and 5
RPCs (`get_bootstrap_payload`, `search_moments_hybrid`, `save_session`,
`set_moment_links`, `commit_extraction`). Chapters, themes, discovery
targets, owner profile, entities and the rest of the synthesis layer are
explicitly deferred to a future version.

---

## Repository layout

```
sql/
  001_schema.sql             6 tables, pg_trgm, generated search columns
  002_views_and_rpcs.sql     3 views + 5 RPCs (hybrid FTS+trigram search)
  003_seed_eras_and_arcs.sql 10 eras + 6 core arcs (deterministic UUIDs)
  verify_phase1.sql          acceptance tests A1–A9
backend/
  config.py                  env-driven Settings (no CATEGORIES enum)
  db.py                      hardened PostgREST transport (httpx[http2])
  dossier.py                 deterministic ≤7,200-char tiered accumulator
  prompts.py                 Rubi live prompt + extraction rules + tool
  models.py                  strict Pydantic v2 schemas (extra="forbid")
  main.py                    26 stateless routes
  sanitise.py                shared anchor verification + extraction filter
  xai.py                     ephemeral client-secret minting (server-only)
  assemblyai.py              record token mint + offline extraction only
  requirements.txt
  .env.example
  phase0/                    Grok Voice 3.0 validation harness (run first)
  scripts/reseed_v2.py       chronological legacy replay CLI
frontend/
  index.html                 zero-build Vue 3 template (v2 views)
  styles.css                 Nocturne Brass design system + v2 additions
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
    api.php                  Apache Basic Auth → FastAPI cURL proxy
    api-config.example.php
    htaccess.example
data/legacy/                 archived v1 CSV exports (read-only inputs)
tests/                       pytest: dossier ceiling, anchors, extraction
```

---

## Deployment

### 1. Supabase

Run the SQL files in order in the Supabase SQL editor:

1. `sql/001_schema.sql`
2. `sql/002_views_and_rpcs.sql`
3. `sql/003_seed_eras_and_arcs.sql`
4. `sql/verify_phase1.sql` (acceptance checks; expect all PASS)

Then run `backend/scripts/reseed_v2.py` once to replay the 8 committed
legacy sessions chronologically with an interactive
extract → review → commit loop (requires `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `ASSEMBLYAI_API_KEY` in `backend/.env`).

### 2. FastAPI droplet service

```
sudo useradd -r -s /usr/sbin/nologin lifebio
sudo mkdir -p /opt/life-bio/backend
sudo rsync -a backend/ /opt/life-bio/backend/
cd /opt/life-bio/backend
python3 -m venv venv
venv/bin/pip install -r requirements.txt
cp .env.example .env      # fill in real values; chmod 600 .env
```

`/etc/systemd/system/life-bio-api.service` (based on the proven v1 unit):

```
[Unit]
Description=Life Bio API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=lifebio
Group=lifebio
WorkingDirectory=/opt/life-bio/backend
EnvironmentFile=/opt/life-bio/backend/.env
ExecStart=/opt/life-bio/backend/venv/bin/uvicorn main:app --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=3
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

```
sudo systemctl daemon-reload
sudo systemctl enable --now life-bio-api
curl -s http://127.0.0.1:8787/health
```

The service listens on loopback only. Only `api.php` (with the shared
secret header) ever talks to it.

### 3. Apache web root + Basic Auth

Layout on the web host:

```
/var/www/life-bio/            ← frontend/ contents (index.html, js/, …)
/var/www/life-bio/api.php     ← frontend/crazy/api.php (copied to web root)
/var/www/life-bio/api-config.php  ← from api-config.example.php, real values
/home/ACCOUNT/private/life-bio.htpasswd
```

- Copy `frontend/` to the web root.
- Copy `frontend/crazy/api.php` to the web root as `api.php`.
- Copy `api-config.example.php` → `api-config.php`; set `droplet_url` to
  the HTTPS origin that reverse-proxies to `127.0.0.1:8787` and
  `shared_secret` to exactly `BACKEND_SHARED_SECRET` from the droplet
  `.env`.
- Adapt `htaccess.example` into `/var/www/life-bio/.htaccess`:
  `AuthType Basic` + `AuthUserFile /home/ACCOUNT/private/life-bio.htpasswd`
  + `Require valid-user`, deny `api-config.php`, dotfiles, `.env`, logs,
  and `.sql`.
- Create the password file:
  `htpasswd -c /home/ACCOUNT/private/life-bio.htpasswd matt`
- Enable `mod_auth_basic`, `mod_proxy`, `mod_proxy_http`, `mod_headers`,
  `mod_rewrite`; the droplet origin vhost must forward
  `https://DROPLET_ORIGIN/v1/*` to `http://127.0.0.1:8787/v1/*`.
- Serve everything over HTTPS (microphones and `AudioWorklet` are
  secure-context only; iOS standalone PWAs require HTTPS).

---

## Configuration

All configuration is environment-driven (`backend/.env.example`):

- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `BACKEND_SHARED_SECRET`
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
cd tests && python3 -m pytest test_dossier.py test_extraction_sanitisation.py -q
python3 -c "import backend.main"      # 26 routes, imports cleanly
node --check frontend/js/*.js frontend/sw.js frontend/pcm-worklet.js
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
      permissions 600; `.htaccess` denies config/dotfiles
- [ ] `sw.js` `CACHE_NAME` bumped (`life-bio-v2-2026-12-07-r1`) and
      `APP_SHELL_CRITICAL` lists every ES module
- [ ] `.env` on droplet contains `XAI_API_KEY` + `ASSEMBLYAI_API_KEY`;
      browser never receives either key

## End-to-end verification checklist

Desktop (Chrome/Safari):
- [ ] Basic Auth prompt appears; app boots past splash; `/v1/bootstrap`
      returns 10 eras, ≥6 arcs, matrix, recent sessions
- [ ] Smart Topic Lobby: open conversation and targeted topic both start
- [ ] Live: Rubi greets, speaks, captions render; tool call
      `load_topic_context` fires once per topic with no stall (deadlock
      check); Interrupt stops playback mid-sentence and marks the turn
      `INTERRUPTED`; headphones barge-in cancels playback on speech
- [ ] 10:00 timer warn at 2:00 and danger pulse at 0:30; auto-finish at 0
- [ ] Simulate drop (kill network): console freezes timer, offers
      Reconnect & Continue / Finish & Save Now; both work; transcript
      survives a full page reload via IndexedDB recovery banner
- [ ] Record mode: pure transcription; final words survive (50 ms flush +
      ForceEndpoint/Terminate, no AssemblyAI error 3007)
- [ ] Proofing Studio: extraction appears, anchors show VERIFIED against
      raw turns, broken anchor highlights crimson and can be removed;
      commit writes moments; Atlas matrix fills
- [ ] Search: `Churnside` fuzzy-matches `Chirnside Park`; arc pills and
      Turning Points toggle filter; moment editor saves, links, deletes

iOS Safari (standalone PWA):
- [ ] Add to Home Screen launches standalone with correct status bar
- [ ] No focus zoom on inputs (16px floor); no rubber-band breakage
- [ ] Microphone permission prompt; audio audibly clean (no aliasing,
      no feedback echo with speaker-on half-duplex gating)
- [ ] Background the app mid-session (pagehide): timer freezes, recovery
      banner on return, Reconnect & Continue resumes without greeting
- [ ] Service worker update banner appears after deploy; update applies
      only when no session is active
