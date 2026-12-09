# Life Bio v2 — setup guide

Four parts, in this order: the database, the backend on the droplet, the
app on the web host, then turning your v1 conversations into v2 moments.
The backend runs on the system Python, with no virtualenv, as root, from
`/root/life-bio`. Every droplet command below assumes you are logged in
as root.

---

## What you need first

| Item | Where it comes from |
|---|---|
| Supabase project URL and secret key | The same project v1 used. Copy `SUPABASE_URL` and `SUPABASE_SECRET_KEY` from the v1 droplet's `/opt/life-archive/backend/droplet/.env`. v2 sends the key exactly as v1 did. |
| AssemblyAI API key | Same as v1 (`ASSEMBLYAI_API_KEY` in that file). |
| xAI API key | New for v2 (Grok Voice). From the xAI console. |
| Droplet | Ubuntu or Debian with systemd and **Python 3.10 or newer** (Ubuntu 22.04 ships 3.10, 24.04 ships 3.12). The HTTPS vhost that forwarded `/v1/*` to `127.0.0.1:8787` for v1 works unchanged. |
| Web host | Apache with PHP and the cURL extension, over HTTPS. |

---

## 1. Supabase

### 1.1 The live project is already set up

These migrations have been applied to the v1 project, in this order:

| Migration | What it did |
|---|---|
| `v2_000_preserve_v1_as_legacy` | Moved every v1 table, view and function, unchanged, into a private `legacy` schema: 10 sessions, 55 entries, 6 eras, 68 entry-era links, 6 discovery targets. Nothing was deleted. |
| `v2_001_schema` | The six v2 tables. |
| `v2_003_seed_eras_and_arcs` | 10 eras and 6 core arcs. |
| `life_bio_004_updated_at_and_open_era` | `updated_at` triggers; the latest era runs to the present. |
| `v2_002_views_and_rpcs_refresh` | The current views and functions (re-applied 9 Dec 2026). |
| `v2_005_import_legacy_transcripts` | Your v1 raw transcripts, imported as v2 sessions (see 1.2). |

The live schema has been checked against a database built from this
repository's `sql/` files. Tables, columns, constraints, indexes,
triggers, all 8 functions, all 4 views and the era/arc seed rows match.

To check it yourself, run this in the Supabase SQL editor. It only reads:

```sql
select
  (select count(*) from eras)                          as eras,          -- 10
  (select count(*) from arcs)                          as arcs,          -- 6
  (select count(*) from sessions where status='saved') as saved_sessions,-- 8 until you process them
  (select count(*) from moments)                       as moments,       -- 0 until you commit
  (select count(*) from legacy.sessions)               as v1_sessions,   -- 10
  (select count(*) from legacy.entries)                as v1_entries;    -- 55
```

### 1.2 What came across from v1

- **Imported:** the 8 committed v1 conversations (5 Dec 2026), as v2
  sessions with status `saved`. Each keeps its original id and its start
  and end times. Each turn keeps its speaker, its exact words and its
  interrupted flag. Only surrounding whitespace is trimmed, and empty
  turns are dropped. v1's discovery and interview sessions both become
  `live`. The v1 focus becomes the session topic and storyline:
  family → Family, work → Career & Business, beliefs → Beliefs & Identity,
  people → Relationships.
- **Not imported, still in `legacy.sessions`:** one discarded v1 session
  with no turns, and one unfinished session from 6 Dec whose only owner
  line is a greeting.
- **Not copied:** v1's 55 entries. v2 makes its moments again from the
  transcripts (part 4). The v1 entries stay readable in `legacy.entries`.

Note that v1 can no longer run against this database: its tables now live
in `legacy`.

### 1.3 Setting up a different project from scratch

Run these files in the SQL editor, in order:

1. `sql/000_preserve_v1_as_legacy.sql`, only if the project still holds v1.
2. `sql/001_schema.sql`. Run it once; it creates tables.
3. `sql/002_views_and_rpcs.sql`
4. `sql/003_seed_eras_and_arcs.sql`
5. `sql/004_updated_at_and_open_era.sql`
6. `sql/005_import_legacy_transcripts.sql`

Files 002 to 005 are safe to run again. 005 never duplicates or
overwrites a session, even one you have already processed or committed.

Do **not** run `sql/verify_phase1.sql` against your real archive. It
writes test rows and changes era states before deleting them. Run it on
a scratch project or a local Postgres.

---

## 2. Backend on the droplet (system Python, no venv, as root)

### 2.1 Stop v1

v2 uses the same service name and port as v1.

```bash
systemctl stop life-bio-api
```

Leave `/opt/life-archive` where it is.

### 2.2 System packages

```bash
apt update
```

```bash
apt install -y python3 python3-pip rsync git
```

```bash
python3 --version
```

The version must be 3.10 or newer.

### 2.3 Get the code onto the droplet

```bash
git clone https://github.com/mattmhown/v2lifebio.git /root/v2lifebio
```

Check out the branch you merged into, then copy the backend and the
legacy data (used only by the replay script in 4.2):

```bash
mkdir -p /root/life-bio
```

```bash
rsync -a --delete --exclude '.env' --exclude '__pycache__' /root/v2lifebio/backend/ /root/life-bio/backend/
```

```bash
rsync -a /root/v2lifebio/data/ /root/life-bio/data/
```

### 2.4 Python packages, installed system-wide

On Ubuntu 23.04+ and Debian 12+ (Ubuntu 24.04 droplets included):

```bash
python3 -m pip install --break-system-packages --ignore-installed -r /root/life-bio/backend/requirements.txt
```

Both flags are needed there:

- Without `--break-system-packages`, pip stops with
  `externally-managed-environment`. That is its standard refusal to
  install outside a virtualenv; the flag says you mean it.
- Without `--ignore-installed`, pip then fails part-way with
  `Cannot uninstall typing_extensions ... RECORD file not found. Hint:
  The package was installed by debian`. The backend needs newer copies
  of a few libraries apt already installed (`typing_extensions`, `h11`),
  and pip can't remove apt's copies. The flag makes it install its own
  copies beside them instead.

Everything goes into `/usr/local/lib/python3.X/dist-packages/`. apt's
packages stay installed and untouched, but the `/usr/local` copies take
precedence, which is fine on a droplet dedicated to this app. The
`Running pip as the 'root' user` warning at the end is expected.

On older systems (Ubuntu 22.04, Debian 11) neither flag is needed:

```bash
python3 -m pip install -r /root/life-bio/backend/requirements.txt
```

Check it worked:

```bash
python3 -c "import fastapi, uvicorn, httpx, dotenv, pydantic; print('pydantic', pydantic.VERSION)"
```

It must print pydantic 2.x.

### 2.5 The `.env` file

```bash
cp /root/life-bio/backend/.env.example /root/life-bio/backend/.env
```

```bash
nano /root/life-bio/backend/.env
```

| Variable | Value |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | Copy from the v1 `.env`. |
| `BACKEND_SHARED_SECRET` | A new random string, for example from `openssl rand -hex 32`. The same value goes in `api-config.php` (part 3). |
| `XAI_API_KEY` | Your xAI key. |
| `ASSEMBLYAI_API_KEY` | Copy from the v1 `.env`. |
| `OWNER_NAME`, `OWNER_BIRTH_YEAR`, `NARRATIVE_POV` | `Matt`, `1988`, `first_person` unless you want otherwise. |
| `CANONICAL_GLOSSARY_JSON` | Optional. Uncomment the example line and edit it; keep it on one line. |

Leave the other values at their defaults.

Then make it readable by root only:

```bash
chmod 600 /root/life-bio/backend/.env
```

### 2.6 Check it starts, before systemd

```bash
cd /root/life-bio && python3 -c "import backend.main; print('backend imports OK')"
```

### 2.7 The systemd unit

This replaces v1's unit file of the same name:

```bash
tee /etc/systemd/system/life-bio-api.service > /dev/null <<'EOF'
[Unit]
Description=Life Bio API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
# The backend is a package (relative imports): run it from /root/life-bio.
WorkingDirectory=/root/life-bio
# No EnvironmentFile: the backend loads backend/.env itself, so the service
# and the scripts in part 4 read the same file with the same parser.
ExecStart=/usr/bin/python3 -m uvicorn backend.main:app --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=3
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
EOF
```

If the `python3` you checked in 2.2 is not `/usr/bin/python3` (check
with `command -v python3`), put that path in `ExecStart`.

```bash
systemctl daemon-reload
```

```bash
systemctl enable --now life-bio-api
```

### 2.8 Check the backend

```bash
curl -s http://127.0.0.1:8787/health
```

Expect `{"ok":true}`. Then an authenticated call that reaches Supabase.
Replace `YOUR_SHARED_SECRET` with your `BACKEND_SHARED_SECRET`:

```bash
curl -s -H "X-Life-Bio-Service: YOUR_SHARED_SECRET" http://127.0.0.1:8787/v1/bootstrap | python3 -c "import json,sys; d=json.load(sys.stdin); print(len(d['eras']), 'eras,', len(d['arcs']), 'arcs,', len(d['pending_sessions']), 'sessions to process')"
```

Expect `10 eras, 6 arcs, 8 sessions to process`. Logs:

```bash
journalctl -u life-bio-api -f
```

---

## 3. The app on the web host

1. Deploy `frontend/` into a clean web root, for example with
   `rsync -a --delete`, so no v1 files are left behind.
2. Copy `frontend/crazy/api.php` to the web root as `api.php`.
3. Copy `frontend/crazy/api-config.example.php` to the web root as
   `api-config.php`, then set:
   - `droplet_url`: the HTTPS origin that forwards `/v1/*` to the droplet
     (the same one v1 used);
   - `shared_secret`: exactly the droplet's `BACKEND_SHARED_SECRET`;
   - `access_token`: a new random string, for example from
     `openssl rand -hex 8`.
4. Make `api-config.php` readable only by the web server user (`600`).
5. Open `https://SITE/?token=<access_token>`. On the iPhone, delete the
   old Home Screen icon and add this URL again.

Check from anywhere that the gate holds. Without the token, the answer
must be `403 ACCESS_DENIED`:

```bash
curl -i "https://SITE/api.php?path=/v1/bootstrap"
```

### 3.1 Smoke test everything

`backend/scripts/smoke_test.py` checks the backend, both API keys, the
access gate and the app shell, without writing anything. On the droplet:

```bash
python3 /root/life-bio/backend/scripts/smoke_test.py https://SITE ACCESS_TOKEN
```

Leave off the two arguments to check the backend alone. Every line
should say `PASS`.

---

## 4. Turn the 8 v1 conversations into moments

Each session needs one extraction, a review, then a commit. Work oldest
first: names and places then build up in the order you told them. Use
either way below, or both; neither ever commits a session twice.

### 4.1 In the app

On the home screen, **Recent sessions** lists the eight imported
conversations as **Transcript saved**, newest first. Start with the oldest
at the bottom (5 Dec, "Life map overview"):

1. Open it and press **Extract session**, then wait while it structures
   the transcript.
2. On the **Archive extraction** tab, read each era, arc and moment. Every
   quote shows **Verified · Turn N** when it was found word for word in
   that turn of the transcript. A quote that wasn't is flagged with a
   warning and a **Remove quote** button.
3. Fix or remove anything wrong, then press **Save to archive**. (If the
   reading is poor, **Discard** it and extract again; the transcript is
   never touched.)

Repeat for the other seven, oldest to newest, so later sessions can build
on the eras and arcs the earlier ones set up.

### 4.2 From the command line

The replay script runs the same eight interactively, oldest first. For
each one it prints the draft and how many quotes the extractor produced,
kept and dropped:

```bash
cd /root/life-bio && python3 backend/scripts/reseed_v2.py
```

At each session, answer `c` to commit, `r` to re-extract, `s` to skip or
`q` to stop. Run it again to resume; committed sessions are skipped.

---

## 5. Updating later

```bash
cd /root/v2lifebio && git pull
```

```bash
rsync -a --delete --exclude '.env' --exclude '__pycache__' /root/v2lifebio/backend/ /root/life-bio/backend/
```

```bash
python3 -m pip install --break-system-packages --ignore-installed -r /root/life-bio/backend/requirements.txt
```

On Ubuntu 22.04 or Debian 11, drop both flags (see 2.4). Then restart:

```bash
systemctl restart life-bio-api
```

When an update changes `sql/002_views_and_rpcs.sql`, run that file again
in the SQL editor. New numbered SQL files run once, in order.

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| pip says `externally-managed-environment`, or `Cannot uninstall ... installed by debian` | Use the 2.4 command with both `--break-system-packages` and `--ignore-installed`. |
| `ModuleNotFoundError: No module named 'backend'` | `WorkingDirectory` must be `/root/life-bio`, not `/root/life-bio/backend`. |
| `ModuleNotFoundError` for fastapi, uvicorn and so on | The packages went to a different Python. Repeat 2.4 with the same `python3` that `ExecStart` uses. |
| `address already in use` on port 8787 | v1 is still running. `systemctl stop life-bio-api`, then start it again. |
| Supabase `401` or `403` in the journal | Wrong `SUPABASE_URL` or `SUPABASE_SECRET_KEY`. Copy them again from the v1 `.env`. |
| `/v1/*` answers `401` | The `X-Life-Bio-Service` header doesn't match `BACKEND_SHARED_SECRET`, so `api-config.php` and `.env` disagree. |
| The app says Access Denied | The URL has no `?token=`, or a wrong one. |
| `api.php` answers `503 ACCESS_NOT_CONFIGURED` | `access_token` in `api-config.php` is empty or still `CHANGE_ME`. |
