# Life Bio v2 — Audit against the Refactor Plan and v1

**Baseline:** the refactor plan (`refactorupgrade_plan.txt`) plus v1 (`bio-life/life-archive`).
**Audited:** `v2lifebio` at `078521e` (branch `claude/eager-noether-33tg5p`).
**Method:** every section of the plan was compared with the v2 SQL, backend and frontend files. v1 was used wherever the plan says to keep, edit or retain something. The backend test suite was run (46 passed). Nothing has been changed.

Severity: **High** = a feature, workflow or safeguard the plan or v1 requires is missing or broken. **Medium** = visible behaviour differs from the plan. **Low** = small difference, or an intentional deviation with a stated reason.

"Origin" says which commit introduced the deviation:
`c02a37f` = the original v2 build (Vibe agent).
`3544116`, `486d91f`, `0b2fd18`, `23e8153` = later fix sessions.

---

## 1. Verdict

| Layer | Followed the plan? | Summary |
|---|---|---|
| SQL (schema, views, RPCs, seed) | **Yes, closely** | All 6 tables, views, 5 RPCs and the seed match the plan. One real deviation: era 10 was changed from "Ages 35–38" to an open-ended "Ages 35–present". The rest are additions. |
| Backend (FastAPI, dossier, extraction) | **Mostly** | It is stateless, the dossier tiers and 7,200-char cap are correct, extraction and anchor rules are correct, and `db.py` hardening is done. Several **plan-required routes were deleted** (era CRUD, session transcript edit) because the new frontend had no buttons for them. |
| Frontend | **No** | The plan said *edit* v1's `index.html` and *retain* the core proofing/CRUD workflows and the design system. Instead the whole page and app shell were rewritten. v1 pages, components and workflows were removed, and several items the plan explicitly lists were never built. |
| Process | **No** | It was not a surgical refactor inside the existing repo. All 5 phases landed in one commit, so the Phase 0 voice gate could not have been run before the Live code was written. Three "keep as-is" files were changed. |

**On "the plan enforced these deviations":** the plan *did* instruct some UI changes, listed in §5 below. It did **not** instruct:

- the new page layouts and new navigation
- removing the memory detail view, era editor, transcript corrections, install card or "Resume audio"
- replacing the v1 capture console, focus picker or memory cards

Those were the developer's choice. The plan's wording was "surgical refactor", "Edit index.html", "retaining … core proofing/CRUD workflows" and "Preserve the existing Nocturne Brass design system".

---

## 2. Frontend findings

### 2a. Plan items that were NOT implemented

| # | Plan ref | Plan says | v2 does | Evidence | Sev | Origin |
|---|---|---|---|---|---|---|
| F1 | §6.3 Search | Filters: free text, **Era dropdown**, Arc pills, Turning Points toggle | No Era filter anywhere in Search | `index.html:578-659`; `runSearch()` never sends `era_id` (`js/app.js:1170`) | High | c02a37f |
| F2 | §6.3 Listening Room | **Sanctuary mode**, **Local Recovery heartbeat**, Interrupt, headphones toggle, 10:00 timer | No Sanctuary mode and no recovery heartbeat. Timer, Interrupt and headphones toggle exist | `index.html:309-393`; "sanctuary" appears 0 times | High | c02a37f |
| F3 | §4.2 Path A, §6.3 | The Live screen *immediately* shows 4–5 **one-tap** suggestion cards. Tapping one calls `prepare-live` and starts | The Live screen has **no** suggestion cards. They sit on Home, and tapping one only pre-fills the lobby form; you still have to press Start | `index.html:228-307`; `lobbyStartFromTopic()` `js/app.js:1537` | High | c02a37f |
| F4 | §6.3 Lobby | A "What's on your mind today?" input, a brass **"Start open-ended with Rubi"** button, and a collapsible "Target an Era, Arc, or Moment" picker | A two-way toggle ("Open conversation" / "Aim at a topic") and one "Start the listening room" button. The Moment target only lists the ≤8 "thin stubs", so any other memory cannot be targeted and there is no search | `index.html:238-306` | Medium | c02a37f |
| F5 | §6.3 "Smart Topic Lobby (Live **& Record**)" | Record gets the same lobby | Record has only a free-text "optional prompt". You cannot target an era, arc or moment | `index.html:397-424`; `prepare-record` is called with no body (`js/app.js:595`) | Medium | c02a37f |
| F6 | §6.3 2D Atlas | "…launch targeted sessions directly into any **Era, Arc, or Era × Arc cell**" | Grid cells, era rows and arc rows have no start action. The Atlas cannot launch anything | `index.html:509-518` (no `@click`) | High | c02a37f |
| F7 | §6.3 Dynamic greeting | Replace the hardcoded "Matt" in `timeGreeting` with `owner_name` | `timeGreeting` (Good morning / afternoon / evening) was deleted and replaced with new copy, "Good to see you, {name}." | `index.html:164`; `greetingName` `js/app.js:267` | Low | c02a37f |
| F8 | §6.2.5 | Show the crimson Interrupt button **while Rubi's playback is active** | Interrupt is shown for the whole call. It uses `btn-danger`, not v1's `btn-interrupt` | `index.html:353-361` | Low | c02a37f |
| F9 | §6.3 Proofing Studio | Live Eras + Arcs chips, Turning Point toggle, verified anchors | Implemented. **However**, the "Eras baselined by this session" picker was dropped: `baseline_era_refs` is sent unchanged and can't be reviewed | `index.html:862-1050`; `baseline_era_refs` appears 0 times in markup | Medium | c02a37f |

### 2b. v1 changed or removed WITHOUT instruction

The plan said to retain core proofing/CRUD workflows and edit `index.html` in place.

| # | v1 had | v2 has | Sev | Origin |
|---|---|---|---|---|
| F10 | `index.html` **edited in place** (plan §2.2) | A full rewrite. All v1 page structures replaced | High | c02a37f |
| F11 | 5-tab nav: Story · Live · Record · Search · Atlas | 7 tabs: adds **Proofing** and **Sessions**; "Live" renamed "Lobby". Neither tab is in the plan | High | c02a37f |
| F12 | Life Story page: time greeting, suggested-conversation card, **"Your eras" timeline** (open/edit each era), **"People, events and perspective"** grid, **Recent sessions** | Two promo cards, a list of topic cards and a "thin places" list. Era timeline, theme grid and recent sessions are gone | High | c02a37f |
| F13 | **Memory detail sheet**: provenance tags, body, date/people/places/tags, verified source quotes, **Related entries**, "Add detail (Live / Record)", Edit, **Original session**, Delete | No read view. Memories open straight into an edit form, with no related memories, no link to the source session, and no way to start a session about a memory | High | c02a37f |
| F14 | **Era editor**: New era, edit title/years/**description**/baseline, Delete era | None. The plan (§1.2) says era descriptions "remain editable as chapters fill in", but in v2 they cannot be edited at all. Only the baseline status can be set | High | c02a37f (backend routes removed later in 0b2fd18) |
| F15 | Proofing: **transcript corrections** ("Save corrections"), **+ Memory** (manual add), **+ Era** proposal, editable proposals, collapsible memory cards, tag-chip inputs | Raw transcript is read-only. No manual add of a memory or era proposal. Proposals can only be removed. People/places/tags are comma-separated text boxes | High | c02a37f |
| F16 | **Capture console** component: timer, safety strip, animated medallion, captions panel, Sanctuary toggle, "Dismiss failed setup" | A plain card with a turn list | High | c02a37f |
| F17 | **Focus picker** component (segment tabs, era list, theme list, memory search, trust strip "No audio stored", large Start button) | A plain form with dropdowns. The plan says to replace the picker's *content* with the lobby, not to discard the v1 component and look | Medium | c02a37f |
| F18 | Search: recessed search bar, **search as you type**, results shown on open, memory-card grid | A form with a Search button. Empty until pressed. Changing an arc pill or the Turning Points toggle doesn't re-run the search. Plain list | Medium | c02a37f |
| F19 | iOS **"Resume audio"** when a call or Siri interrupts the AudioContext; wake lock re-acquired on `visibilitychange` | Both missing. A phone call mid-session leaves audio dead with no recovery button | High | c02a37f |
| F20 | Install-to-Home-Screen card, stacked toasts, **Esc closes sheets**, background scroll lock when a sheet is open | All removed (single toast banner only) | Low | c02a37f |
| F21 | Era/theme focus sheet: tap an era or theme on Home → list its memories → Interview or Record | Gone | Medium | c02a37f |

### 2c. Styling defects

| # | Finding | Evidence | Sev |
|---|---|---|---|
| F22 | The appended v2 CSS **overrides v1 rules**, so even reused v1 pieces look different | `styles.css:4083-4239` redefine `.session-list`, `.session-row`, `.session-copy`, `.summary-meta`, `.anchor-verify`, `.anchor-quote`, `.toast-error` | Medium |
| F23 | `.field-row` is used for every side-by-side field group (lobby, moment editor, proofing) but **has no CSS rule**, so those fields stack unstyled | 0 rules for `.field-row` | Medium |
| F24 | Live status pills `session-connecting`, `session-active` and `session-dropped` have no styles | 0 rules each | Low |
| F25 | The v1 design system is otherwise intact: lines 1–3775 of `styles.css` are byte-identical to v1. The v2 markup just doesn't use most of it | `diff` | — |

### 2d. Smaller frontend bugs

| # | Finding | Sev |
|---|---|---|
| F26 | Record and Live share one `lobby.topicDirective` field, so typing in one pre-fills the other | Low |
| F27 | Saving a moment edit doesn't refresh the Search results list | Low |
| F28 | v2 uses IndexedDB `life-bio-v2`, so any unsaved **v1** local recovery (`life-bio` DB) on the phone at cutover is never offered | Low |
| F29 | The storyline arc form has no description field (the API supports one) | Low |

### 2e. Frontend items implemented as the plan specifies

- **`api.js`:** two IndexedDB stores, `session_meta` (written once, no tokens) and `session_turns` (one row per final turn). §6.2.2 ✓
- **`audio-capture.js`:** `pcm-worklet.js` reused; dual biquad low-pass at 7000 Hz (Record) and 11000 Hz (Live), Q 0.707; wake lock. §6.2.1 ✓
- **`grok-live.js`:**
  - `Promise.all([dossier, activeResponseDone])` before `function_call_output` + `response.create`
  - cumulative `.updated` transcripts; user turns de-duplicated by `item_id`
  - half-duplex mic gating; Interrupt sends `response.cancel` and marks the turn `stopped_early`
  - headphones barge-in on `speech_started`

  §6.2.3–6.2.5 ✓ (code review only; needs the Phase 0 on-device run to confirm)
- **Disconnect recovery:** timer frozen; "Reconnect & continue" and "Finish & save now"; `reconnect-live` with the last 8 turns. §6.2.6 ✓
- **`aai-record.js`:** 50 ms / 800-sample zero-padded flush, then `ForceEndpoint` + `Terminate`, waiting up to 8 s for `Termination`. §6.2.7 ✓
- **`sw.js`:** every module in `APP_SHELL_CRITICAL`, bumped `CACHE_NAME`, `SKIP_WAITING` update banner. §6.2.8 ✓
- **Plan-mandated UI that is present:** 10:00 timer (warn 2:00, danger 0:30), Pin drawer removed, Turning Point toggles, Arc chips, anchor verified / not-found markers, storyline arc create/edit/delete, Era × Arc grid.

---

## 3. Backend / API findings

| # | Plan ref | Plan says | v2 does | Evidence | Sev | Origin |
|---|---|---|---|---|---|---|
| B1 | §5.3 | `GET/POST/PATCH/DELETE /v1/eras` + `POST /v1/eras/{id}/baseline` | Only `/baseline` exists. Create, edit and delete were **deleted as "unused"** | `git show 0b2fd18 -- backend/main.py` removes `eras_index`, `create_era`, `update_era`, `delete_era` and models `EraCreate`, `EraPatch` | High | 0b2fd18 |
| B2 | §5.3 | `PATCH /v1/sessions/{id}` — save summary or transcript spelling corrections | **Deleted as "unused"** (it had just been given a 409 guard in 3544116) | Same commit removes `edit_session`, `SessionPatch` | High | 0b2fd18 |
| B3 | §1.2 "Relationship — Auto-Derived Now" | Connections derived from shared era/year, arc, people and places | Nothing derives or returns related moments. `GET /v1/moments/{id}` returns the bare row. v1's "Related entries" has no v2 equivalent | `main.py` `moment_detail` | Medium | c02a37f |
| B4 | §5.3 | `GET /v1/arcs`; core arcs protected "unless explicitly forced" | No `GET /v1/arcs` (arcs come only via bootstrap). Force-delete removed. `POST /v1/arcs` still accepts `kind: "core"` | `main.py:939-980` | Low | 0b2fd18 |
| B5 | §5.3 | `prepare-record` body `{topic_directive?, era_id?, arc_id?, moment_id?}` | Takes **no body**. The focus is only attached at `/finish` | `main.py:462` | Low | 0b2fd18 |
| B6 | §5.3 | `/v1/bootstrap` returns `narrative_pov` and `max_session_seconds` | Both missing (adds `owner_name`, `thin_stubs`, `pending_sessions`) | `main.py:315-319` | Low | c02a37f |
| B7 | §5.3 | Record token `max_session_duration_seconds=600` | 720 (600 + 120 s headroom, deliberate) | `assemblyai.py` `SESSION_CAP_HEADROOM_SECONDS` | Low | 0b2fd18 |
| B8 | §5.4.1 | Canonical people/places "merged with `CANONICAL_GLOSSARY_JSON`" | Not merged. The glossary is sent separately in the extraction rules. Code comment: merging mislabelled suburbs as people | `main.py:576-580` | Low (justified) | 3544116 |
| B9 | §5.4.2 | Each moment maps to **1+** arcs | Not enforced (0 arcs allowed) | `prompts.py` ARCS rule; `sanitise.py` | Low | c02a37f |
| B10 | §4.3 | Each tier stops as soon as the next item doesn't fit, and overflow spills to the next tier | Tier 2 keeps trying *later, smaller* matches after one doesn't fit, so rank order can be skipped | `dossier.py` `build_dossier` loop | Low | c02a37f |
| B11 | §4.2 Path B | Rubi opens with "We've got ten minutes. What's on your mind today…?" and reads **3–4** ideas | The prompt says "never remind him of the clock" and offers "at most three" ideas | `prompts.py` | Low | c02a37f |
| B12 | §3.2 `commit_extraction` | Raise an error if already committed | The RPC raises, but the route now returns success (`already_committed: true`) — idempotent by design | `main.py:768-801` | Low (benign) | 3544116 |

**Backend items implemented as the plan specifies:**

- **Stateless:** no `active_sessions`, history dicts or locks. Only the allowed `processing` set.
- **`db.py`:** HTTP/2, per-call timeout, `HTTPError` → `DatabaseError(502)`, one GET retry on `RemoteProtocolError`.
- **`xai.py`:** ephemeral secret with 300 s expiry.
- **`assemblyai.py`:**
  - `chat()` removed
  - streaming token is product-restricted
  - extraction uses `kimi-k3.1-pro`, `reasoning_effort=high`, a strict JSON schema and `json-repair`
- **`config.py` and `.env.example`:** every variable in §5.1.
- **Dossier:** Tier 1–4 caps, 90-char era descriptions, 600-char bodies, 14-day uncommitted notes that skip greeting turns, and a hard 7,200 cap (stress test with 50 moments, 10 eras, 15 arcs).
- **Suggestions:** all five rules.
- **Live routes:**
  - `prepare-live` mints the secret and builds the dossier concurrently
  - `reconnect-live` sends no greeting and replays the last 8 turns
  - `/v1/archive/dossier` has a 3.0 s RPC timeout and a graceful fallback
- **Session routes:** `finish` uses `save_session`; `process`, `commit` and `discard` have their guards.
- **Moments:** list, read, patch (with `set_moment_links`) and delete.
- **Extraction:**
  - first-person POV, years from birth year + age
  - canonical spellings vs verbatim quotes
  - era and arc refs checked against the live tables
  - anchors verified whitespace-normalised and case-insensitive against the cited **user** turn, with `session_id` stamped
- **`reseed_v2.py`:** the 8 committed sessions oldest first, original UUIDs and timestamps, mode and focus remapping, interactive commit, anchor re-verification, optional storyline arcs.
- **Tests:** 46 pass.

---

## 4. SQL findings

| # | Plan ref | Plan says | v2 does | Sev | Origin |
|---|---|---|---|---|---|
| S1 | §3.3 seed | Era 10 = **"Ages 35–38", 2023–2026** (10 contiguous eras 1988–2026) | Renamed **"Ages 35–present"** with `end_year` NULL (seed file and migration `004`) | Medium | 0b2fd18 |
| S2 | §3.2 search | Non-strict mode: archive-wide search with 1.5× / 2.25× boosts | Also returns moments *linked* to the target era/arc with no text match (+1 score) | Low (extension) | 0b2fd18 |
| S3 | §3.2 `set_moment_links` | Atomically *replaces* both link sets | A NULL array leaves that set untouched | Low (extension) | 3544116 |
| S4 | §3.1 | No unique era span | Adds a unique `(start_year, end_year)` index. `commit_extraction` reuses an existing era with the same span | Low | c02a37f / 0b2fd18 |
| S5 | §3 "3 views" | 3 views | 4 views (adds `session_index`), `pending_sessions` in bootstrap, RLS + revoked anon grants, `updated_at` triggers (`004`), v1 tables moved to schema `legacy` (`000`), `pgcrypto` not created (built-in `gen_random_uuid`) | Low (additions) | various |

**SQL items implemented as the plan specifies:**

- **Tables:** all 6, every column and check constraint, generated `search_tsv` / `search_trgm`, and the indexes. `focus_*` columns are soft references with no foreign keys.
- **Views:** `era_index`, `arc_index`, `moment_index`.
- **`get_bootstrap_payload`:**
  - ordering as specified
  - the Era × Arc matrix
  - 12 recent sessions without transcript or extraction
  - up to 8 thin stubs under 220 characters
- **`search_moments_hybrid`:** OR-joined tsquery, trigram matching at 0.45 or above, strict vs boosted modes.
- **`save_session`:** idempotent; nulls deleted focus targets; intersects recalled ids with live moments.
- **`commit_extraction`:**
  - row lock
  - era proposals mapped by `temp_id`
  - `session_id` stamped on each anchor
  - links checked against live eras and arcs
  - baselines set
  - returns `{committed, created_moment_ids}`
- **Seed:** eras 1–9 and the 6 core arcs exactly as written.

---

## 5. What the plan DID instruct for the UI

These are legitimate changes, to be applied **inside** the v1 layout:

- Topic lobby (suggestion cards + "What's on your mind?" + open-ended start + Era/Arc/Moment target) replaces the v1 focus picker's *content*, for Live and Record.
- Arcs (6 core + storylines) replace the 5 hardcoded categories/themes everywhere: Home grid, Search pills, proofing chips, editor.
- Turning Point becomes a toggle on moments and a Search filter, not a category.
- Atlas gains the Era × Arc grid and a Storyline Arcs section with create/edit, and can launch sessions from any era, arc or cell.
- Listening Room: 10-minute timer (warn 2:00, danger 0:30), Interrupt Rubi, headphones barge-in toggle, Reconnect / Finish on a drop. **Keep** Sanctuary mode and the recovery heartbeat. **Remove** the mid-call Pin / "Add context" drawer.
- Greeting uses `owner_name`.
- `sw.js` lists the new modules; `app.js` splits into ES modules.

---

## 6. Process and plan-level deviations

| # | Plan says | What happened | Sev | Origin |
|---|---|---|---|---|
| P1 | "Surgical refactor **inside the existing repository**" | A new repository with a new layout (`life-archive/backend/droplet/app` → `backend/`), so the deploy paths change (`/opt/life-archive/backend/droplet` → `/opt/life-bio/backend`) | Medium | c18e9b1 / c02a37f |
| P2 | §7 "Execute **strictly one phase at a time**. Do not skip Phase 0" | All five phases landed in one commit (`c02a37f`). The Phase 0 harness exists (`backend/phase0/`) but there is no recorded result, and the Live driver was written before the gate could pass | High | c02a37f |
| P3 | §2.2: `api.php`, `api-config.example.php` and `manifest.json` are **"Keep as-is"**; §1.3 invariant 6 "Apache Basic Auth + api.php proxy"; §7 Phase 5 "leaving api.php untouched" | The original build removed `api.php`'s Basic-Auth guard ("chosen no-auth-guard variant"). `3544116` deleted `htaccess.example` and `assets/.htaccess` ("by design decision pending review"). `486d91f` / `23e8153` added a `?token=` access token in the URL. `manifest.json` lost `start_url`. **Confirm whether you asked for this.** If not, note:<br>• a URL token ends up in server logs and browser history<br>• the static app is now publicly reachable<br>• the old `.htaccess` also blocked direct access to `api-config.php` and `.env` / `.sql` / `.log` files | High | c02a37f → 23e8153 |
| P4 | §7 Phase 2 acceptance: "commit retains an Era or Storyline Arc created *after* the session was recorded"; "restarting Uvicorn between prepare-live / dossier / finish produces zero errors" | Neither has a test. The dossier ceiling test exists | Medium | c02a37f |
| P5 | §7 Phase 4 iOS acceptance runs (airplane mode, reconnect, open-ended tool call, 2-minute Record) | No evidence in the repo; can't be verified from code | Medium | — |

---

## 7. Counts

| Area | High | Medium | Low |
|---|---|---|---|
| Frontend | 12 | 8 | 8 |
| Backend | 2 | 1 | 9 |
| SQL | 0 | 1 | 4 |
| Process | 2 | 3 | 0 |
