#!/usr/bin/env python3
"""Read-only smoke test for a deployed Life Bio v2.

Backend checks (run on the droplet):

    python3 smoke_test.py

Add the web host to also check api.php, the access gate and the app shell:

    python3 smoke_test.py https://SITE ACCESS_TOKEN

Nothing is written to the archive. The two prepare calls mint short-lived
xAI and AssemblyAI tokens, which proves both keys work; no session is
created. Secrets are read from the backend .env and never printed.
"""

from __future__ import annotations

import os
import re
import sys

import httpx
from dotenv import dotenv_values

ENV_PATH = os.environ.get("LIFE_BIO_ENV", "/root/life-bio/backend/.env")
BACKEND = os.environ.get("LIFE_BIO_BACKEND", "http://127.0.0.1:8787")

results: list[bool] = []


def check(name: str, ok: bool, detail: str = "") -> bool:
    results.append(bool(ok))
    mark = "PASS" if ok else "FAIL"
    print(f"  {mark}  {name}" + (f"  ({detail})" if detail else ""))
    return bool(ok)


def safe_json(response: httpx.Response):
    try:
        return response.json()
    except ValueError:
        return None


def backend_checks(secret: str) -> None:
    print(f"\nBackend at {BACKEND}")
    auth = {"X-Life-Bio-Service": secret}
    with httpx.Client(base_url=BACKEND, timeout=30) as c:
        try:
            r = c.get("/health")
        except httpx.HTTPError as exc:
            check("backend is listening", False, type(exc).__name__)
            print("  Start it with: systemctl restart life-bio-api, then "
                  "read journalctl -u life-bio-api -n 50 --no-pager")
            return
        check("GET /health", r.status_code == 200
              and safe_json(r) == {"ok": True}, f"HTTP {r.status_code}")

        r = c.get("/v1/bootstrap")
        check("refuses a call with no service header",
              r.status_code == 401, f"HTTP {r.status_code}")
        r = c.get("/v1/bootstrap",
                  headers={"X-Life-Bio-Service": "wrong-" + secret[:2]})
        check("refuses a wrong service header",
              r.status_code == 401, f"HTTP {r.status_code}")

        r = c.get("/v1/bootstrap", headers=auth)
        boot = safe_json(r) or {}
        if not check("GET /v1/bootstrap reaches Supabase",
                     r.status_code == 200 and isinstance(boot, dict)
                     and "eras" in boot, f"HTTP {r.status_code}"):
            print("  Check SUPABASE_URL and SUPABASE_SECRET_KEY, then "
                  "journalctl -u life-bio-api -n 50 --no-pager")
            return
        eras, arcs = boot.get("eras", []), boot.get("arcs", [])
        pending = boot.get("pending_sessions", [])
        check("10 seeded eras", len(eras) >= 10, f"{len(eras)} eras")
        check("6 core arcs", len(arcs) >= 6, f"{len(arcs)} arcs")
        print(f"  info  {len(pending)} sessions waiting to be processed")

        r = c.get("/v1/eras", headers=auth)
        check("GET /v1/eras", r.status_code == 200
              and len(safe_json(r) or []) == len(eras),
              f"HTTP {r.status_code}")
        r = c.get("/v1/arcs", headers=auth)
        check("GET /v1/arcs", r.status_code == 200
              and len(safe_json(r) or []) == len(arcs),
              f"HTTP {r.status_code}")

        r = c.get("/v1/sessions", params={"limit": 100}, headers=auth)
        sessions = safe_json(r) or []
        counts: dict[str, int] = {}
        for s in sessions:
            counts[s.get("status", "?")] = counts.get(s.get("status", "?"), 0) + 1
        check("GET /v1/sessions", r.status_code == 200 and sessions,
              ", ".join(f"{v} {k}" for k, v in sorted(counts.items()))
              or f"HTTP {r.status_code}")

        if sessions:
            oldest = sessions[-1]
            r = c.get(f"/v1/sessions/{oldest['id']}", headers=auth)
            detail = safe_json(r) or {}
            turns = detail.get("transcript") or []
            check("oldest session has its raw transcript",
                  r.status_code == 200 and len(turns) > 0,
                  f"{len(turns)} turns")

        r = c.get("/v1/moments", params={"q": "family"}, headers=auth)
        check("moment search runs", r.status_code == 200
              and isinstance(safe_json(r), list),
              f"{len(safe_json(r) or [])} results"
              if r.status_code == 200 else f"HTTP {r.status_code}")

        r = c.post("/v1/archive/dossier", json={"topic": "family"},
                   headers=auth)
        body = safe_json(r) or {}
        check("dossier lookup (Rubi's tool)", r.status_code == 200
              and isinstance(body.get("dossier_text"), str),
              f"HTTP {r.status_code}")

        r = c.post("/v1/sessions/prepare-live", json={"open_ended": True},
                   headers=auth, timeout=60)
        body = safe_json(r) or {}
        check("prepare-live: xAI key works, prompt builds",
              r.status_code == 200 and body.get("token")
              and len(body.get("instructions", "")) > 1000,
              f"{body.get('model')}, {len(body.get('instructions', ''))} "
              "chars of instructions" if r.status_code == 200
              else f"HTTP {r.status_code}: {str(body)[:200]}")

        r = c.post("/v1/sessions/prepare-record", json={}, headers=auth,
                   timeout=60)
        body = safe_json(r) or {}
        check("prepare-record: AssemblyAI key works",
              r.status_code == 200 and (body.get("stt") or {}).get("token"),
              f"HTTP {r.status_code}" if r.status_code != 200
              else (body.get("stt") or {}).get("model", ""))


def web_checks(site: str, token: str) -> None:
    site = site.rstrip("/")
    print(f"\nWeb host at {site}")
    with httpx.Client(timeout=30, follow_redirects=True) as c:
        api = f"{site}/api.php"
        r = c.get(api, params={"path": "/v1/bootstrap"})
        check("api.php refuses a call with no token",
              r.status_code == 403
              and (safe_json(r) or {}).get("code") == "ACCESS_DENIED",
              f"HTTP {r.status_code}")
        r = c.get(api, params={"path": "/v1/bootstrap", "token": "x" + token})
        check("api.php refuses a wrong token", r.status_code == 403,
              f"HTTP {r.status_code}")

        r = c.get(api, params={"path": "/v1/bootstrap", "token": token})
        boot = safe_json(r) or {}
        ok = check("api.php -> droplet -> Supabase", r.status_code == 200
                   and isinstance(boot, dict) and len(boot.get("eras", [])) >= 10,
                   f"HTTP {r.status_code}")
        if not ok:
            print(f"  answer: {r.text[:300]}")
            print("  401: shared_secret in api-config.php differs from "
                  "BACKEND_SHARED_SECRET. 502/504: droplet_url is wrong "
                  "or the droplet's HTTPS vhost isn't forwarding /v1/*.")

        r = c.get(f"{site}/sw.js")
        shell = re.findall(r"'(\./[^']*)'",
                           r.text.split("APP_SHELL_OPTIONAL")[0]) \
            if r.status_code == 200 else []
        m = re.search(r"CACHE_NAME = '([^']+)'", r.text)
        check("sw.js is served", r.status_code == 200 and bool(shell),
              m.group(1) if m else f"HTTP {r.status_code}")
        missing = []
        for path in shell:
            rr = c.get(f"{site}/{path[2:]}")
            if rr.status_code != 200:
                missing.append(f"{path} {rr.status_code}")
        check(f"every app-shell file is served ({len(shell)})", not missing,
              "; ".join(missing))

        r = c.get(f"{site}/api-config.php")
        leaked = "shared_secret" in r.text or "access_token" in r.text
        check("api-config.php does not leak its contents", not leaked,
              f"HTTP {r.status_code}")


def main() -> int:
    if not os.path.exists(ENV_PATH):
        print(f"No .env at {ENV_PATH}. Set LIFE_BIO_ENV to its path.")
        return 2
    secret = (dotenv_values(ENV_PATH).get("BACKEND_SHARED_SECRET") or "").strip()
    if not secret:
        print(f"BACKEND_SHARED_SECRET is empty in {ENV_PATH}.")
        return 2

    backend_checks(secret)
    if len(sys.argv) >= 3:
        web_checks(sys.argv[1], sys.argv[2])
    else:
        print("\n(Web host skipped. Add: https://SITE ACCESS_TOKEN)")

    failed = results.count(False)
    print(f"\n{len(results) - failed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
