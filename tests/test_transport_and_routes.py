"""Regression tests for transport and route defects found in the v2 audit.

Every test runs the real backend against an in-process fake Supabase
(httpx.MockTransport), so no network or database is needed.
"""

import asyncio
import json
import socket
import threading
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi.testclient import TestClient

from backend import db as dbm
from backend import main
from backend.config import settings
from backend.dossier import TIER1_CAP, build_life_spine, tokenize

SECRET = "test-shared-secret"
HEADERS = {"X-Life-Bio-Service": SECRET}
SESSION_ID = "6f9d2f5e-1111-4a5b-8c9d-123456789abc"


@pytest.fixture()
def secret():
    previous = settings.backend_secret
    object.__setattr__(settings, "backend_secret", SECRET)
    yield
    object.__setattr__(settings, "backend_secret", previous)


@pytest.fixture()
def client(secret, monkeypatch):
    async def no_connect():
        return None

    monkeypatch.setattr(main.db, "connect", no_connect)
    with TestClient(main.app, raise_server_exceptions=False) as test_client:
        yield test_client
    dbm.db().client = None


def use_transport(handler):
    dbm.db().client = httpx.AsyncClient(
        base_url="http://supabase.test/rest/v1/",
        transport=httpx.MockTransport(handler),
    )


# ------------------------------------------------------------ db.py


def test_request_without_timeout_uses_client_default():
    """F-05: timeout=None must not disable the client's default timeout."""
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(4)
    port = server.getsockname()[1]
    accepted = []
    threading.Thread(
        target=lambda: accepted.append(server.accept()), daemon=True
    ).start()

    async def run():
        database = dbm.Database()
        database.client = httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{port}/rest/v1/",
            timeout=httpx.Timeout(0.5),
        )
        try:
            await asyncio.wait_for(database.request("POST", "eras"), 5)
        finally:
            await database.client.aclose()

    with pytest.raises(dbm.DatabaseError) as raised:
        asyncio.run(run())
    assert raised.value.status == 502
    server.close()


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_remote_protocol_error_is_a_handled_database_error(method):
    """F-06: a stale HTTP/2 socket surfaces as DatabaseError(502)."""
    calls = []

    def drop(request):
        calls.append(request.method)
        raise httpx.RemoteProtocolError("Server disconnected", request=request)

    async def run():
        database = dbm.Database()
        database.client = httpx.AsyncClient(
            base_url="http://supabase.test/rest/v1/",
            transport=httpx.MockTransport(drop),
        )
        await database.request(method, "eras")

    with pytest.raises(dbm.DatabaseError) as raised:
        asyncio.run(run())
    assert raised.value.status == 502
    assert len(calls) == (2 if method == "GET" else 1)


def test_route_returns_502_not_500_on_protocol_error(client):
    def drop(request):
        raise httpx.RemoteProtocolError("Server disconnected", request=request)

    use_transport(drop)
    assert client.get("/v1/sessions", headers=HEADERS).status_code == 502


# ------------------------------------------------------------ guard


def test_non_ascii_service_header_is_401_not_500(client):
    """L-01: compare_digest on str raises TypeError for non-ASCII input."""
    response = client.get(
        "/v1/sessions", headers={"X-Life-Bio-Service": "café".encode()}
    )
    assert response.status_code == 401


# ------------------------------------------------------------ moments


def test_patching_eras_leaves_arc_links_untouched(client):
    """F-07: an era-only PATCH must send p_arc_ids = null."""
    rpc_bodies = []

    def handler(request):
        if request.url.path.endswith("/rpc/set_moment_links"):
            rpc_bodies.append(json.loads(request.content))
            return httpx.Response(200, json={"era_count": 1, "arc_count": 1})
        return httpx.Response(200, json={"id": SESSION_ID, "eras": [], "arcs": []})

    use_transport(handler)
    era = "e5a00000-0000-4000-8000-000000000001"
    response = client.patch(
        f"/v1/moments/{SESSION_ID}", headers=HEADERS, json={"era_ids": [era]}
    )
    assert response.status_code == 200, response.text
    assert rpc_bodies == [{
        "p_moment_id": SESSION_ID,
        "p_era_ids": [era],
        "p_arc_ids": None,
    }]


def test_unusable_query_returns_empty_without_rpc(client):
    """F-14: 'Jo' or stopwords must not return a chronological dump."""
    calls = []

    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(200, json=[{"id": "unrelated"}])

    use_transport(handler)
    for q in ("Jo", "the and"):
        response = client.get("/v1/moments", headers=HEADERS, params={"q": q})
        assert response.json() == []
    assert calls == []


def test_tokenizer_keeps_unicode_letters():
    assert tokenize("Zoë and José, the Jo") == ["zoë", "josé"]


# ------------------------------------------------------------ sessions


def session_row(status):
    return {
        "id": SESSION_ID,
        "status": status,
        "transcript": [{"i": 0, "speaker": "user", "text": "hello"}],
    }


def test_repeated_commit_is_idempotent(client):
    """F-18: a double-tapped Commit must not raise an error."""
    def handler(request):
        if request.url.path.endswith("/rpc/get_bootstrap_payload"):
            return httpx.Response(200, json={"eras": [], "arcs": []})
        return httpx.Response(200, json=session_row("committed"))

    use_transport(handler)
    response = client.post(
        f"/v1/sessions/{SESSION_ID}/commit",
        headers=HEADERS,
        json={"summary": "s", "moments": [], "era_proposals": [],
              "baseline_era_refs": []},
    )
    assert response.status_code == 200, response.text
    assert response.json()["already_committed"] is True


def test_finish_accepts_clock_skew(client):
    """F-20: ended_at before started_at is clamped, never a 422."""
    sent = []

    def handler(request):
        if request.url.path.endswith("/rpc/save_session"):
            sent.append(json.loads(request.content))
        return httpx.Response(200, json={"id": SESSION_ID, "status": "saved"})

    use_transport(handler)
    response = client.post(
        "/v1/sessions/finish",
        headers=HEADERS,
        json={
            "session_id": SESSION_ID,
            "mode": "record",
            "started_at": "2026-01-01T10:00:00Z",
            "ended_at": "2026-01-01T09:59:00Z",
            "transcript": [{"speaker": "user", "text": "hi"}],
        },
    )
    assert response.status_code != 422, response.text
    assert sent and sent[0]["p_ended_at"] == sent[0]["p_started_at"]


def test_prepare_record_url_carries_v1_stream_parameters(client, monkeypatch):
    """F-10: the v1-proven speech_model / sample_rate / silence params."""
    async def token(_kind):
        return "tok"

    monkeypatch.setattr(main.aai, "mint_token", token)
    response = client.post("/v1/sessions/prepare-record", headers=HEADERS)
    assert response.status_code == 200, response.text
    url = urlparse(response.json()["stt"]["websocket_url"])
    query = {key: values[0] for key, values in parse_qs(url.query).items()}
    assert url.netloc == "streaming.assemblyai.com"
    assert query == {
        "sample_rate": "16000",
        "encoding": "pcm_s16le",
        "speech_model": settings.aai_record_model,
        "mode": "max_accuracy",
        "min_turn_silence": str(settings.aai_record_min_turn_silence_ms),
        "max_turn_silence": str(settings.aai_record_max_turn_silence_ms),
    }


# ------------------------------------------------------------ dossier


def test_life_spine_never_exceeds_tier1_and_keeps_core_arcs():
    """F-23: the eras->arcs newline is budgeted; arcs truncate, not drop."""
    longest = 0
    for title_length in range(60, 170, 7):
        eras = [
            {"title": "T" * title_length, "description": "d" * 120,
             "start_year": 1980 + i, "end_year": 1981 + i}
            for i in range(10)
        ]
        for arc_length in range(1, 900, 11):
            spine = build_life_spine(
                eras, [{"title": "A" * arc_length, "kind": "core"}]
            )
            longest = max(longest, len(spine))
    assert longest <= TIER1_CAP

    eras = [
        {"title": "T" * 150, "description": "", "start_year": 1980 + i,
         "end_year": 1981 + i}
        for i in range(10)
    ]
    arcs = [{"title": "Family", "kind": "core"}] + [
        {"title": f"Storyline {i} " + "x" * 30, "kind": "storyline"}
        for i in range(30)
    ]
    spine = build_life_spine(eras, arcs)
    assert len(spine) <= TIER1_CAP
    assert "Core: Family" in spine


# ------------------------------------------------------------ audit fixes


def test_session_index_is_paged_and_clamped(client):
    """F3: the Sessions ledger pages through session_index."""
    seen = []

    def handler(request):
        seen.append(request.url)
        return httpx.Response(200, json=[])

    use_transport(handler)
    response = client.get(
        "/v1/sessions", headers=HEADERS, params={"limit": 500, "offset": -3}
    )
    assert response.status_code == 200, response.text
    assert seen[0].path.endswith("/session_index")
    query = dict(seen[0].params)
    assert query["limit"] == "100"
    assert query["offset"] == "0"
    assert query["order"] == "created_at.desc"


def test_target_without_usable_words_still_searches_links(client):
    """F2: an era/arc target with a stopword topic lists linked moments."""
    bodies = []

    def handler(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json=[{"id": "m1"}])

    use_transport(handler)
    era = "e5a00000-0000-4000-8000-000000000001"
    rows = asyncio.run(main.search_matches("the", era, None))
    assert rows == [{"id": "m1"}]
    assert bodies[0]["p_query"] == ""
    assert bodies[0]["p_tokens"] == []
    assert bodies[0]["p_era_id"] == era
    assert bodies[0]["p_strict_filter"] is False

    bodies.clear()
    assert asyncio.run(main.search_matches("the", None, None)) == []
    assert bodies == []


@pytest.mark.parametrize(
    ("existing", "status"),
    [({"kind": "core"}, 400), (None, 404)],
)
def test_delete_arc_refuses_core_and_missing(client, existing, status):
    """F16: one guarded DELETE; core arcs are never removed."""
    calls = []

    def handler(request):
        calls.append((request.method, dict(request.url.params)))
        if request.method == "DELETE":
            return httpx.Response(200, json=[])
        if existing is None:
            # PostgREST answers a single-object read of no rows with 406.
            return httpx.Response(406, json={"code": "PGRST116"})
        return httpx.Response(200, json=existing)

    use_transport(handler)
    response = client.delete(f"/v1/arcs/{SESSION_ID}", headers=HEADERS)
    assert response.status_code == status
    assert calls[0][0] == "DELETE"
    assert calls[0][1]["kind"] == "eq.storyline"


def test_aai_session_cap_has_headroom(monkeypatch):
    """F14: the provider cap never ends a session before the app does."""
    from backend.assemblyai import SESSION_CAP_HEADROOM_SECONDS, aai

    sent = []

    def handler(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"token": "tok"})

    monkeypatch.setattr(
        aai, "client", httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )
    previous = settings.aai_api_key
    object.__setattr__(settings, "aai_api_key", "key")
    try:
        assert asyncio.run(aai.mint_token("streaming")) == "tok"
    finally:
        object.__setattr__(settings, "aai_api_key", previous)
    assert sent[0]["max_session_duration_seconds"] == (
        settings.max_session_seconds + SESSION_CAP_HEADROOM_SECONDS
    )
