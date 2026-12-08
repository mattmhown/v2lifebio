# Life Bio v2 — Setup and Deployment Guide

A step-by-step guide to getting Life Bio running and installed on your
iPhone. Work through the parts in order and tick each box as you go.
Every part ends with a quick test, so you know it worked before you move on.

Throughout this guide:

- **`bio.example.com`** stands for your website (where the app lives).
- **`api.example.com`** stands for the HTTPS address of your server
  (the droplet), which passes requests to the backend.

Replace both with your real addresses.

---

## How the pieces fit together

```
iPhone (Safari / Home Screen app)
   │  HTTPS
   ▼
Website  bio.example.com      ← the app files + api.php (checks your access token)
   │  HTTPS, with the shared secret
   ▼
Server   api.example.com      ← Apache passes /v1/ to the backend
   │  local only (127.0.0.1:8787)
   ▼
Backend  (FastAPI service "life-bio-api")
   │
   ▼
Supabase database
```

Voice never goes through your server. During a session the iPhone talks
straight to xAI (Live mode) or AssemblyAI (Record mode), using short-lived
passes the backend hands out. Your permanent API keys stay on the server.

---

## Which situation are you in?

| Situation | What to do |
|---|---|
| **A.** Brand-new Supabase project | Follow every part in order. Skip Part 7. |
| **B.** Your Supabase project still holds the **v1** archive | Follow every part in order. Part 2 has one extra first step. Do Part 7 to bring your v1 sessions across. |
| **C.** v2 is **already running** and you're updating it | Go straight to [Updating later](#updating-later). |

---

## Part 1 — Gather your accounts and keys

You need four accounts. Collect the values below into a password manager
before you start; later parts ask you to paste them in.

- [ ] **Supabase** (database): from **Project Settings → API**:
  - the **Project URL** (`https://xxxx.supabase.co`)
  - the **secret key** (server-only; never put it in the app)
- [ ] **xAI** (Live voice with Rubi): an **API key** from console.x.ai.
  In xAI Console → Team settings → Data & Privacy, turn on **Zero Data
  Retention**.
- [ ] **AssemblyAI** (Record mode and turning transcripts into moments):
  an **API key** from your AssemblyAI dashboard.
- [ ] **A droplet** (a small Ubuntu 22.04 or 24.04 server) and **a web host
  that runs PHP** (with the cURL extension) for the website. Both need
  HTTPS: iPhone microphones only work on secure pages.

Now make two new random secrets. On any Mac or Linux terminal:

```bash
openssl rand -hex 32    # → SHARED SECRET  (website ↔ server)
openssl rand -hex 16    # → ACCESS TOKEN   (you ↔ website)
```

- [ ] **Shared secret**: lets the website prove to the server that it's
  allowed to call the backend.
- [ ] **Access token**: what you type on your iPhone to unlock the app.
  It must be at least 15 characters.

### Where every secret goes

| Secret | Goes in | Setting name |
|---|---|---|
| Supabase Project URL | server `.env` | `SUPABASE_URL` |
| Supabase secret key | server `.env` | `SUPABASE_SECRET_KEY` |
| xAI API key | server `.env` | `XAI_API_KEY` |
| AssemblyAI API key | server `.env` | `ASSEMBLYAI_API_KEY` |
| Shared secret | server `.env` **and** website `api-config.php` | `BACKEND_SHARED_SECRET` / `shared_secret` |
| Access token | website `api-config.php` (and typed once on each device) | `access_token` |

The shared secret must be **exactly the same** in both places.

---

## Part 2 — Set up the database (Supabase)

Open your project's **SQL Editor** in Supabase. For each file below, open
it from this repository, copy its **whole** contents, paste them into a new
query and press **Run**.

- [ ] **Situation B only, do this first:** run
  `sql/000_preserve_v1_as_legacy.sql`. It moves your v1 tables, untouched,
  into a hidden `legacy` area. Nothing is deleted.
- [ ] `sql/001_schema.sql`: creates the tables
- [ ] `sql/002_views_and_rpcs.sql`: creates search and the other functions
- [ ] `sql/003_seed_eras_and_arcs.sql`: adds your 10 life eras and 6 core
  storylines
- [ ] `sql/004_updated_at_and_open_era.sql`: final touches

**Test it:** paste this into a new query and press **Run**:

```sql
select jsonb_array_length(get_bootstrap_payload() -> 'eras') as eras,
       jsonb_array_length(get_bootstrap_payload() -> 'arcs') as arcs;
```

You should see **10** eras and **6** arcs.

> **Optional, full checks:** `sql/verify_phase1.sql` holds the complete
> acceptance tests. The SQL Editor only shows the result of the *last*
> statement in a run, so highlight **one block at a time** (each starts with a
> `-- =====` line) and press **Run**, comparing with its `-- EXPECT:` comment.
> Finish with the **Cleanup** block at the bottom to remove the test rows.

---

## Part 3 — Install the backend on the server

Connect to your droplet over SSH and run these commands one block at a time.

> **Upgrading from v1 on the same droplet?** v1 used the same service name
> (`life-bio-api`) and port (8787). Stop it first with
> `sudo systemctl stop life-bio-api`. The steps below replace its settings.

**3.1 Install Python and get the code**

```bash
sudo apt update
sudo apt install -y python3 python3-venv git rsync
cd ~
git clone https://github.com/mattmhown/v2lifebio.git
cd v2lifebio
```

(The repository is private, so git will ask you to sign in. Use your
GitHub username and a personal access token.)

**3.2 Copy the backend into place**

```bash
sudo useradd -r -s /usr/sbin/nologin lifebio      # "already exists" is fine
sudo mkdir -p /opt/life-bio
sudo rsync -a backend/ /opt/life-bio/backend/
sudo python3 -m venv /opt/life-bio/backend/venv
sudo /opt/life-bio/backend/venv/bin/pip install -r /opt/life-bio/backend/requirements.txt
```

**3.3 Fill in the settings file**

```bash
sudo cp /opt/life-bio/backend/.env.example /opt/life-bio/backend/.env
sudo nano /opt/life-bio/backend/.env
```

Replace every `CHANGE_ME` using the table in Part 1, and set your
`OWNER_NAME` and `OWNER_BIRTH_YEAR`. Leave everything else as it is. Save
with **Ctrl+O, Enter**, then exit with **Ctrl+X**.

> **Tip:** `CANONICAL_GLOSSARY_JSON` (optional) teaches the transcripts your
> local names. If you use it, keep it on one line and wrap the whole value in
> single quotes: `CANONICAL_GLOSSARY_JSON='{"Wantirna": "suburb"}'`.

Then lock the folder down so only the service can read it:

```bash
sudo chown -R lifebio:lifebio /opt/life-bio
sudo chmod 600 /opt/life-bio/backend/.env
```

**3.4 Run it as a service** (it starts on boot and restarts if it crashes)

```bash
sudo nano /etc/systemd/system/life-bio-api.service
```

Paste this in, then save and exit:

```ini
[Unit]
Description=Life Bio API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=lifebio
Group=lifebio
WorkingDirectory=/opt/life-bio
EnvironmentFile=/opt/life-bio/backend/.env
ExecStart=/opt/life-bio/backend/venv/bin/uvicorn backend.main:app --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=3
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now life-bio-api
```

**Test it:**

```bash
curl -s http://127.0.0.1:8787/health
```

You should see `{"ok":true}`. If you don't, look at the log with
`sudo journalctl -u life-bio-api -n 50`.

---

## Part 4 — Give the server an HTTPS address

The website needs to reach the backend over HTTPS. Point a DNS **A record**
for `api.example.com` at your droplet's IP address, then:

> **Already done for v1?** If your v1 droplet already forwards
> `https://…/v1/` to port 8787, skip to the test at the end of this part.

```bash
sudo apt install -y apache2 certbot python3-certbot-apache
sudo a2enmod proxy proxy_http headers
sudo nano /etc/apache2/sites-available/life-bio-api.conf
```

Paste this, using your real address:

```apache
<VirtualHost *:80>
    ServerName api.example.com
    ProxyPreserveHost On
    ProxyPass        /v1/ http://127.0.0.1:8787/v1/
    ProxyPassReverse /v1/ http://127.0.0.1:8787/v1/
</VirtualHost>
```

```bash
sudo a2ensite life-bio-api
sudo systemctl reload apache2
sudo certbot --apache -d api.example.com     # adds HTTPS; answer its questions
```

If the droplet uses the `ufw` firewall, also run `sudo ufw allow 'Apache Full'`.
Don't open port 8787: the backend only listens on the server itself.

**Test it** (from any computer):

```bash
curl -s https://api.example.com/v1/bootstrap
```

You should see `{"detail":"Service authentication required"}`. That's the
right answer: it shows the request reached the backend, and that the
backend turns away anyone without the shared secret.

---

## Part 5 — Put the app on your website

Upload with your host's **File Manager** or an SFTP app. You need the
`frontend/` folder from this repository on your computer.

- [ ] Upload **everything inside `frontend/` except the `crazy` folder**
  into your site's web root (often called `public_html`). You should end up
  with `index.html`, `styles.css`, `sw.js`, `js/`, `vendor/`, `assets/` and
  the rest at the top level.
- [ ] Upload `frontend/crazy/api.php` into the web root as `api.php`.
- [ ] Make a copy of `frontend/crazy/api-config.example.php`, name it
  `api-config.php`, and fill it in:

  ```php
  <?php

  return [
      'droplet_url'   => 'https://api.example.com',   // your server address from Part 4
      'shared_secret' => 'PASTE THE SHARED SECRET',   // same as BACKEND_SHARED_SECRET
      'access_token'  => 'PASTE THE ACCESS TOKEN',    // at least 15 characters
  ];
  ```

  Upload it into the web root next to `api.php`, and set its permissions to
  **600**.

**Test it:** visit `https://bio.example.com/api.php?path=/v1/bootstrap` in a
browser. You should see `Access token required.` with `ACCESS_DENIED`. The
website is up and refusing requests that don't carry the token.

---

## Part 6 — Open the app and install it on your iPhone

- [ ] In **Safari** on your iPhone, open
  `https://bio.example.com/?token=YOUR_ACCESS_TOKEN`.
  The app loads and removes the token from the address bar.
- [ ] Tap **Share → Add to Home Screen**.
- [ ] Open **Life Bio** from the Home Screen. The installed app keeps its own
  storage separate from Safari, so it shows a lock screen once: type your
  access token and tap **Unlock**.
- [ ] Start a short **Record** session, allow the microphone, say a sentence,
  then **Finish & save**. The app opens the Proofing Studio and starts
  extracting; usually within a minute the moments are ready to review.
- [ ] Start a short **Live** session from the **Lobby**. Rubi should answer.

You're done. Use the bottom dock to move between Story, Lobby, Record,
Atlas, Search, Proofing and Sessions.

---

## Part 7 — Bring your v1 sessions across (Situation B only)

This replays your 8 saved v1 transcripts, oldest first. For each one you
review the extracted moments and choose to commit, skip or quit. Run it on
the droplet:

```bash
cd ~/v2lifebio
sudo rsync -a data/ /opt/life-bio/data/
sudo chown -R lifebio:lifebio /opt/life-bio/data
cd /opt/life-bio
sudo -u lifebio backend/venv/bin/python backend/scripts/reseed_v2.py
```

Answer its prompts as it goes. It checks every quote against the original
transcript before it finishes.

---

## Updating later

Before you deploy, it's worth running the checks from the repository root
on your computer: `python3 -m pytest -q`.

**1. Database:** if the update adds or changes files in `sql/`, run them in
the Supabase SQL Editor. For the audit-fix update (PR #4) on a database
that already ran 001–003:

- [ ] re-run `sql/002_views_and_rpcs.sql`
- [ ] run `sql/004_updated_at_and_open_era.sql`

Both are safe to run more than once.

**2. Backend:** on the droplet:

```bash
cd ~/v2lifebio && git pull
sudo rsync -a --delete --exclude .env --exclude venv --exclude __pycache__ backend/ /opt/life-bio/backend/
sudo /opt/life-bio/backend/venv/bin/pip install -r /opt/life-bio/backend/requirements.txt
sudo chown -R lifebio:lifebio /opt/life-bio
sudo systemctl restart life-bio-api
curl -s http://127.0.0.1:8787/health      # → {"ok":true}
```

**3. Website:** upload the changed files from `frontend/`, as in Part 5
(never the `crazy` folder, and don't overwrite your `api-config.php`).

> **Important:** every time you change anything in `frontend/`, change the
> `CACHE_NAME` line at the top of `sw.js` to a new value (for example bump
> `-r4` to `-r5`). The app keeps its files offline; a new `CACHE_NAME` is
> how it learns there's a new version. Without it, your iPhone keeps
> showing the old app.

Next time you open the app, a **New version ready** banner appears. Tap
**Reload & update** when you're not in a session.

---

## If something goes wrong

| What you see | What it means | Fix |
|---|---|---|
| `ACCESS_NOT_CONFIGURED` | `access_token` in `api-config.php` is missing or under 15 characters | Set a longer token (Part 1) |
| The lock screen, or `ACCESS_DENIED` | The token on the device doesn't match `api-config.php` | Type the token again on the lock screen |
| `Service authentication required` inside the app | The shared secret differs between `api-config.php` and `.env` | Make them identical, then `sudo systemctl restart life-bio-api` |
| "The private archive backend could not be reached." | The website can't reach the server | Check `droplet_url`, then run the tests in Parts 3 and 4 |
| Other errors mentioning Supabase or HTTP 502 | The server can't reach Supabase, or a key is wrong | Check `SUPABASE_URL` and `SUPABASE_SECRET_KEY`, then `sudo journalctl -u life-bio-api -n 50` |
| A blank page or an `api.php` error 500 | PHP can't read `api-config.php`, or the cURL extension is off | Try permissions **640**; ask your host to enable PHP cURL |
| No microphone prompt | The page isn't on HTTPS | Use the `https://` address |
| The iPhone still shows the old app after an update | `CACHE_NAME` wasn't changed | Change it in `sw.js` and upload `sw.js` again |
| "Nothing was said, so nothing was saved." | You finished a session without speaking | Nothing to fix; empty sessions are skipped on purpose |

**Changing the access token:** edit `access_token` in `api-config.php`.
Every device then shows the lock screen until you type the new token.

**Where the logs are:** `sudo journalctl -u life-bio-api -f` shows the
backend live. Stop watching with **Ctrl+C**.
