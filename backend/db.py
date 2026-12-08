"""Supabase access through PostgREST.

The droplet is the only database client. It calls
https://<project_ref>.supabase.co/rest/v1/ with the secret key, which
the gateway maps to the service role. The browser never receives that
key, and the API never relays live audio.

v2 hardening: HTTP/2 transport, a 30s default timeout with per-call
overrides (the dossier endpoint enforces 3.0s), DatabaseError(502) on
any httpx.HTTPError (never an unhandled 500), and one retry of
idempotent GETs when a stale keep-alive socket drops.
"""

import json
from datetime import date, datetime
from typing import Any
from uuid import UUID

import httpx

from .config import settings


class DatabaseError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _json_default(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (date, UUID)):
        return str(value)
    raise TypeError(f"Cannot encode {type(value).__name__}")


def _error_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        payload = None

    if isinstance(payload, dict):
        message = payload.get("message") or payload.get("hint")
        if message:
            return str(message)

    text = response.text.strip()
    if text:
        return text[:500]
    return f"Supabase HTTP {response.status_code}"


class Database:
    def __init__(self) -> None:
        self.client: httpx.AsyncClient | None = None

    async def connect(self) -> None:
        if not settings.supabase_url or not settings.supabase_secret_key:
            raise RuntimeError(
                "SUPABASE_URL and SUPABASE_SECRET_KEY are not configured"
            )

        base = settings.supabase_url.strip().rstrip("/")
        if base.endswith("/rest/v1"):
            base = base[: -len("/rest/v1")]

        self.client = httpx.AsyncClient(
            base_url=base + "/rest/v1/",
            http2=True,
            timeout=httpx.Timeout(30.0),
            headers={
                "apikey": settings.supabase_secret_key,
                "Authorization": f"Bearer {settings.supabase_secret_key}",
                "Accept": "application/json",
            },
        )

    async def close(self) -> None:
        if self.client is not None:
            await self.client.aclose()
            self.client = None

    def _http(self) -> httpx.AsyncClient:
        if self.client is None:
            raise RuntimeError("Supabase client is not initialised")
        return self.client

    async def request(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        body: Any = None,
        prefer: str | None = None,
        single: bool = False,
        timeout: float | None = None,
        idempotent: bool = False,
    ) -> Any:
        headers: dict[str, str] = {}
        if single:
            headers["Accept"] = "application/vnd.pgrst.object+json"
        if prefer:
            headers["Prefer"] = prefer
        if body is not None:
            headers["Content-Type"] = "application/json"

        content = None
        if body is not None:
            content = json.dumps(body, default=_json_default).encode()

        # An explicit None would DISABLE every timeout in httpx; fall back
        # to the client's 30 s default instead.
        request_timeout = (
            httpx.Timeout(timeout)
            if timeout is not None
            else httpx.USE_CLIENT_DEFAULT
        )

        # A stale keep-alive socket drops before the request is sent, so
        # retrying is safe for anything that does not change state. Read-only
        # RPCs (get_bootstrap_payload, search_moments_hybrid) are POSTs to
        # PostgREST but are idempotent, and they are exactly the calls that
        # must not fail a bootstrap or a mid-call dossier lookup.
        attempts = 2 if (method == "GET" or idempotent) else 1

        for attempt in range(attempts):
            try:
                response = await self._http().request(
                    method,
                    path,
                    params=params,
                    content=content,
                    headers=headers,
                    timeout=request_timeout,
                )
                break
            except httpx.RemoteProtocolError as error:
                # Stale keep-alive socket drop: idempotent calls retry once.
                # A bare `raise` here would escape the sibling handler below
                # as an unhandled 500, so surface it as a handled 502.
                if attempt + 1 >= attempts:
                    raise DatabaseError(
                        502,
                        f"Supabase transport error: {type(error).__name__}",
                    ) from error
            except httpx.HTTPError as error:
                # Transport failures surface as handled 502s — type name
                # only, never URLs, headers, or bodies.
                raise DatabaseError(
                    502,
                    f"Supabase transport error: {type(error).__name__}",
                ) from error

        if response.status_code == 406 and single:
            try:
                payload = response.json()
            except ValueError:
                payload = None
            if (
                isinstance(payload, dict)
                and payload.get("code") == "PGRST116"
            ):
                return None

        if response.is_error:
            raise DatabaseError(
                response.status_code,
                _error_message(response),
            )

        if response.status_code == 204 or not response.content:
            return None

        return response.json()

    async def fetch(
        self,
        table: str,
        *,
        params: dict | None = None,
        timeout: float | None = None,
    ) -> list[dict]:
        rows = await self.request(
            "GET", table, params=params, timeout=timeout
        )
        return rows or []

    async def fetchrow(
        self,
        table: str,
        *,
        params: dict | None = None,
        timeout: float | None = None,
    ) -> dict | None:
        return await self.request(
            "GET",
            table,
            params=params,
            single=True,
            timeout=timeout,
        )

    async def insert(
        self,
        table: str,
        body: dict,
        *,
        ignore_duplicates: bool = False,
        timeout: float | None = None,
    ) -> list[dict]:
        prefer = "return=representation"
        params = None
        if ignore_duplicates:
            prefer += ",resolution=ignore-duplicates"
            params = {"on_conflict": "id"}

        rows = await self.request(
            "POST",
            table,
            params=params,
            body=body,
            prefer=prefer,
            timeout=timeout,
        )
        if not rows:
            return []
        if isinstance(rows, dict):
            return [rows]
        return rows

    async def update(
        self,
        table: str,
        body: dict,
        *,
        params: dict,
        timeout: float | None = None,
    ) -> list[dict]:
        rows = await self.request(
            "PATCH",
            table,
            params=params,
            body=body,
            prefer="return=representation",
            timeout=timeout,
        )
        return rows or []

    async def delete(
        self,
        table: str,
        *,
        params: dict,
        timeout: float | None = None,
    ) -> list[dict]:
        rows = await self.request(
            "DELETE",
            table,
            params=params,
            prefer="return=representation",
            timeout=timeout,
        )
        return rows or []

    async def rpc(
        self,
        name: str,
        args: dict | None = None,
        *,
        timeout: float | None = None,
        idempotent: bool = False,
    ) -> Any:
        """Call a Postgres function. Pass idempotent=True only for a
        function that changes nothing, so a dropped socket can be retried
        once (never for save_session or commit_extraction)."""
        return await self.request(
            "POST",
            f"rpc/{name}",
            body=args or {},
            prefer="return=representation",
            timeout=timeout,
            idempotent=idempotent,
        )


database = Database()


async def connect() -> None:
    await database.connect()


async def close() -> None:
    await database.close()


def db() -> Database:
    return database
