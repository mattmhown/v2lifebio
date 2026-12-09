"""Plan §7 Phase 2 acceptance criteria, as route tests.

Everything runs the real FastAPI app against an in-process fake Supabase
(httpx.MockTransport), so no network, database or voice service is used.
These cover the paths the deep audit found untested: a targeted Live
session, the mid-call dossier tool, Reconnect, commit after the taxonomy
has changed, and the statelessness the Droplet restart depends on.
"""

import asyncio
import json

import httpx
import pytest

from backend import db as dbm
from backend import main
from backend.config import settings

from .test_transport_and_routes import (  # noqa: F401  (fixtures)
    HEADERS, SESSION_ID, client, secret, use_transport,
)

ERA_ID = "e5a00000-0000-4000-8000-000000000001"
ARC_ID = "a5a00000-0000-4000-8000-000000000002"
MOMENT_ID = "c5a00000-0000-4000-8000-000000000003"
NEW_ERA_ID = "e5a00000-0000-4000-8000-000000000099"

ERA = {
    "id": ERA_ID,
    "title": "Ages 15-18",
    "start_year": 2003,
    "end_year": 2006,
    "description": "School, the first job, the Mooroolbark house.",
    "baseline_status": "pending",
    "moment_count": 2,
}
ARC = {
    "id": ARC_ID,
    "slug": "friendships",
    "title": "Friendships",
    "kind": "core",
    "sort_order": 2,
    "moment_count": 3,
    "last_moment_at": "2026-01-01T00:00:00Z",
}
MOMENT = {
    "id": MOMENT_ID,
    "title": "The night the car broke down at Chirnside Park",
    "body": "A stub of two lines.",
    "is_turning_point": False,
    "date_text": "around 2005",
    "year_start": 2005,
    "year_end": None,
    "people": ["Dave"],
    "places": ["Chirnside Park"],
    "tags": [],
    "arcs": [ARC],
    "eras": [ERA],
    "updated_at": "2026-01-01T00:00:00Z",
}

BOOTSTRAP = {
    "eras": [ERA],
    "arcs": [ARC],
    "era_arc_matrix": [{"era_id": ERA_ID, "arc_id": ARC_ID, "moment_count": 1}],
    "recent_sessions": [],
    "pending_sessions": [],
    "thin_stubs": [],
    "recent_momentum": {"era_id": ERA_ID, "arc_id": ARC_ID},
}


SINGLE_ROW = "application/vnd.pgrst.object+json"


def row_response(request, row):
    """PostgREST returns one object when the caller asks for one."""
    if request.headers.get("Accept") == SINGLE_ROW:
        if row is None:
            return httpx.Response(406, json={"code": "PGRST116"})
        return httpx.Response(200, json=row)
    return httpx.Response(200, json=[row] if row else [])


@pytest.fixture()
def voice(monkeypatch):
    """The xAI client secret, without xAI."""
    async def mint(*_args, **_kwargs):
        return "xai-ephemeral"

    monkeypatch.setattr(main.xai, "mint_client_secret", mint)


def route_handler(*, matches=None, moment=None, calls=None, eras=None):
    """One fake Supabase for the read paths a live session uses."""
    def handler(request):
        path = request.url.path
        if calls is not None:
            calls.append(path)

        if path.endswith("/rpc/get_bootstrap_payload"):
            return httpx.Response(200, json=BOOTSTRAP)
        if path.endswith("/rpc/search_moments_hybrid"):
            return httpx.Response(200, json=matches or [])
        if path.endswith("/moment_index"):
            return row_response(request, moment)
        if path.endswith("/era_index"):
            return httpx.Response(200, json=eras if eras is not None else [ERA])
        if path.endswith("/arc_index"):
            return httpx.Response(200, json=[ARC])
        if path.endswith("/sessions"):
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[])

    return handler


# ------------------------------------------------ targeted live session


def test_prepare_live_tells_rubi_the_topic_and_the_target(client, voice):
    """H1: a session aimed at an era and arc says so in the instructions."""
    use_transport(route_handler(matches=[MOMENT]))

    body = client.post(
        "/v1/sessions/prepare-live",
        headers=HEADERS,
        json={"topic_directive": "", "era_id": ERA_ID, "arc_id": ARC_ID},
    ).json()

    assert body["topic"] == "Friendships during Ages 15-18"
    assert "SESSION TOPIC" in body["instructions"]
    assert "Friendships during Ages 15-18" in body["instructions"]
    assert "Open with one focused first question" in body["instructions"]
    assert "what he would like to talk about" in body["instructions"]


def test_open_ended_live_session_asks_nothing_in_particular(client, voice):
    use_transport(route_handler())

    body = client.post(
        "/v1/sessions/prepare-live",
        headers=HEADERS,
        json={"topic_directive": "", "open_ended": True},
    ).json()

    assert body["topic"] == ""
    assert "SESSION TOPIC" not in body["instructions"]
    assert "LIFE SPINE" in body["instructions"]


def test_prepare_live_sends_the_glossary_keyterms(client, voice):
    """M8/ADR-08: proper nouns are biased in speech-to-text."""
    previous = settings.canonical_glossary_json
    object.__setattr__(settings, "canonical_glossary_json", json.dumps({
        "Mooroolbark": "suburb",
        "Chirnside Park": "suburb (often heard as Churnside Park)",
    }))
    use_transport(route_handler())

    try:
        body = client.post(
            "/v1/sessions/prepare-live",
            headers=HEADERS,
            json={"topic_directive": "the old street"},
        ).json()
    finally:
        object.__setattr__(settings, "canonical_glossary_json", previous)

    assert "Mooroolbark" in body["keyterms"]
    assert "Chirnside Park" in body["keyterms"]


def test_flesh_out_session_pins_the_target_moment(client, voice):
    """L6: the stub being extended is always in Rubi's dossier."""
    other = {**MOMENT, "id": "c5a00000-0000-4000-8000-00000000000f",
             "title": "Something else entirely"}
    use_transport(route_handler(matches=[other], moment=MOMENT))

    body = client.post(
        "/v1/sessions/prepare-live",
        headers=HEADERS,
        json={"topic_directive": "", "moment_id": MOMENT_ID},
    ).json()

    assert body["topic"] == MOMENT["title"]
    assert MOMENT["title"] in body["instructions"]
    assert body["instructions"].index(MOMENT["title"]) < \
        body["instructions"].index("Something else entirely")
    assert MOMENT_ID in body["recalled_moment_ids"]


# --------------------------------------------------- mid-call dossier tool


def test_archive_dossier_skips_the_spine_and_reads_twice(client):
    """M1: Tiers 2-4 only, and only the two queries that build them."""
    calls = []
    use_transport(route_handler(matches=[MOMENT], calls=calls))

    body = client.post(
        "/v1/archive/dossier",
        headers=HEADERS,
        json={"topic": "the car breaking down"},
    ).json()

    assert "LIFE SPINE" not in body["dossier_text"]
    assert MOMENT["title"] in body["dossier_text"]
    assert len(calls) == 2, calls
    assert not any(path.endswith("/era_index") for path in calls)


def test_archive_dossier_resolves_the_titles_rubi_can_see(client):
    """M2: Rubi names an era and arc; the backend turns them into ids."""
    sent = []

    def handler(request):
        if request.url.path.endswith("/rpc/search_moments_hybrid"):
            sent.append(json.loads(request.content))
            return httpx.Response(200, json=[MOMENT])
        return route_handler()(request)

    use_transport(handler)
    client.post(
        "/v1/archive/dossier",
        headers=HEADERS,
        json={
            "topic": "mates",
            "era_title": "Ages 15-18",
            "arc_title": "Friendships",
        },
    )

    assert sent and sent[0]["p_era_id"] == ERA_ID
    assert sent[0]["p_arc_id"] == ARC_ID


def test_archive_dossier_never_claims_a_topic_is_unrecorded(client):
    """One empty search says nothing about the archive as a whole: the
    memory may be new ground or filed under other words (v1 rule)."""
    use_transport(route_handler())

    body = client.post(
        "/v1/archive/dossier",
        headers=HEADERS,
        json={"topic": "the fishing trip nobody recorded"},
    ).json()

    text = body["dossier_text"]
    assert "Nothing came back for those words" in text
    assert "new ground" in text and "different words" in text
    assert "Nothing is recorded" not in text
    assert body["recalled_moment_ids"] == []


# --------------------------------------------------------------- reconnect


def test_reconnect_keeps_the_target_and_the_words_so_far(client, voice):
    """M3: a dropped card or moment session resumes on the same subject."""
    use_transport(route_handler(matches=[MOMENT], moment=MOMENT))

    body = client.post(
        "/v1/sessions/reconnect-live",
        headers=HEADERS,
        json={
            "session_id": SESSION_ID,
            "topic_directive": "",
            "moment_id": MOMENT_ID,
            "recalled_moment_ids": [MOMENT_ID],
            "recent_turns": [
                {"speaker": "assistant", "text": "Who was with you?"},
                {"speaker": "user", "text": "Dave was driving."},
            ],
        },
    ).json()

    assert body["topic"] == MOMENT["title"]
    assert "SESSION TOPIC" in body["instructions"]
    assert MOMENT["title"] in body["instructions"]
    assert "CONVERSATION SO FAR" in body["instructions"]
    assert "Dave was driving." in body["instructions"]
    assert body["recalled_moment_ids"] == [MOMENT_ID]


# ------------------------------------------------------------------ commit


def session_row(status="extracted"):
    return {
        "id": SESSION_ID,
        "status": status,
        "transcript": [
            {"i": 0, "speaker": "assistant", "text": "Tell me about it."},
            {"i": 1, "speaker": "user",
             "text": "The car broke down at Chirnside Park that night."},
        ],
    }


def commit_handler(sent, *, status="extracted", eras=None):
    def handler(request):
        path = request.url.path
        if path.endswith("/rpc/get_bootstrap_payload"):
            return httpx.Response(200, json=BOOTSTRAP)
        if path.endswith("/rpc/commit_extraction"):
            sent.append(json.loads(request.content))
            return httpx.Response(200, json={
                "committed": True, "created_moment_ids": [MOMENT_ID],
            })
        if path.endswith("/era_index"):
            return httpx.Response(200, json=eras if eras is not None else [ERA])
        if path.endswith("/arc_index"):
            return httpx.Response(200, json=[ARC])
        if path.endswith("/sessions"):
            return row_response(request, session_row(status))
        return httpx.Response(200, json=[])

    return handler


def extraction(era_refs, anchors):
    return {
        "summary": "A night at Chirnside Park.",
        "era_proposals": [],
        "moments": [{
            "title": "The night the car broke down",
            "body": "It happened on the way home.",
            "is_turning_point": False,
            "date_text": None,
            "year_start": 2005,
            "year_end": None,
            "era_refs": era_refs,
            "arc_refs": [ARC_ID],
            "people": [],
            "places": [],
            "tags": [],
            "anchors": anchors,
        }],
        "baseline_era_refs": [],
    }


def test_commit_keeps_an_era_created_after_the_recording(client):
    """Phase 2: proofing can file a moment into an era made minutes ago."""
    new_era = {**ERA, "id": NEW_ERA_ID, "title": "Ages 19-22"}
    sent = []
    use_transport(commit_handler(sent, eras=[ERA, new_era]))

    response = client.post(
        f"/v1/sessions/{SESSION_ID}/commit",
        headers=HEADERS,
        json=extraction(
            [NEW_ERA_ID, "e5a00000-0000-4000-8000-0000000000de"],
            [{"turn": 1, "quote": "the car broke down at Chirnside Park"}],
        ),
    )

    assert response.status_code == 200, response.text
    refs = sent[0]["p_extraction"]["moments"][0]["era_refs"]
    assert refs == [NEW_ERA_ID], refs


def test_commit_reports_the_quotes_it_could_not_verify(client):
    """H3: a dropped anchor is reported, never silently removed."""
    sent = []
    use_transport(commit_handler(sent))

    body = client.post(
        f"/v1/sessions/{SESSION_ID}/commit",
        headers=HEADERS,
        json=extraction([ERA_ID], [
            {"turn": 1, "quote": "the car broke down at Chirnside Park"},
            {"turn": 1, "quote": "words he never said"},
            {"turn": 0, "quote": "Tell me about it."},
        ]),
    ).json()

    report = body["dropped_anchors"]
    assert report["produced"] == 3
    assert report["kept"] == 1
    assert len(report["dropped"]) == 2
    assert {entry["quote"] for entry in report["dropped"]} == {
        "words he never said", "Tell me about it.",
    }
    assert all(entry["reason"] for entry in report["dropped"])
    stored = sent[0]["p_extraction"]["moments"][0]["anchors"]
    assert len(stored) == 1
    assert stored[0]["session_id"] == SESSION_ID


def test_commit_refuses_a_discarded_session(client):
    """L8: discarded is final until the session is reprocessed."""
    sent = []
    use_transport(commit_handler(sent, status="discarded"))

    response = client.post(
        f"/v1/sessions/{SESSION_ID}/commit",
        headers=HEADERS,
        json=extraction([ERA_ID], []),
    )

    assert response.status_code == 400, response.text
    assert "discarded" in response.json()["detail"]
    assert sent == []


# ------------------------------------------------- transport and restarts


def test_read_only_rpcs_survive_a_dropped_keepalive(client):
    """M7: a stale socket must not fail a bootstrap or a dossier lookup."""
    attempts = []

    def handler(request):
        attempts.append(request.url.path)
        if len(attempts) == 1:
            raise httpx.RemoteProtocolError("server disconnected")
        return httpx.Response(200, json=BOOTSTRAP)

    use_transport(handler)
    response = client.get("/v1/bootstrap", headers=HEADERS)

    assert response.status_code == 200, response.text
    assert len(attempts) == 2


def test_writes_are_never_retried(client):
    """M7: save_session must not be sent twice on a dropped socket."""
    attempts = []

    def handler(request):
        attempts.append(request.url.path)
        raise httpx.RemoteProtocolError("server disconnected")

    use_transport(handler)
    response = client.post(
        "/v1/sessions/finish",
        headers=HEADERS,
        json={
            "session_id": SESSION_ID,
            "mode": "live",
            "started_at": "2026-01-01T10:00:00Z",
            "ended_at": "2026-01-01T10:09:00Z",
            "transcript": [{"speaker": "user", "text": "hello"}],
        },
    )

    assert response.status_code == 502, response.text
    assert len(attempts) == 1


def test_a_restarted_backend_still_serves_the_open_session(client, voice):
    """Phase 2: the API is stateless — restarting mid-session loses nothing.

    The request body carries the whole session, so a process that has never
    seen this session_id answers Reconnect exactly as the first one did.
    """
    from fastapi.testclient import TestClient

    use_transport(route_handler(matches=[MOMENT]))
    first = client.post(
        "/v1/sessions/reconnect-live",
        headers=HEADERS,
        json={
            "session_id": SESSION_ID,
            "topic_directive": "the car breaking down",
            "era_id": ERA_ID,
            "recalled_moment_ids": [MOMENT_ID],
            "recent_turns": [{"speaker": "user", "text": "Dave was driving."}],
        },
    ).json()

    # A new process: no module state carried over but the settings.
    assert not main.processing

    with TestClient(main.app, raise_server_exceptions=False) as restarted:
        use_transport(route_handler(matches=[MOMENT]))
        second = restarted.post(
            "/v1/sessions/reconnect-live",
            headers=HEADERS,
            json={
                "session_id": SESSION_ID,
                "topic_directive": "the car breaking down",
                "era_id": ERA_ID,
                "recalled_moment_ids": [MOMENT_ID],
                "recent_turns": [
                    {"speaker": "user", "text": "Dave was driving."},
                ],
            },
        ).json()

    assert second["instructions"] == first["instructions"]
    assert second["topic"] == first["topic"] == "the car breaking down"
    assert second["recalled_moment_ids"] == first["recalled_moment_ids"]


def test_dossier_lookup_falls_back_rather_than_stalling_the_call(client):
    """Plan 4.2 Path B: the tool answers in seconds, come what may."""
    async def slow(*_args, **_kwargs):
        await asyncio.sleep(5)
        return []

    use_transport(route_handler())
    original = main.search_matches
    main.search_matches = slow
    try:
        body = client.post(
            "/v1/archive/dossier",
            headers=HEADERS,
            json={"topic": "anything at all"},
        ).json()
    finally:
        main.search_matches = original

    assert "could not be reached quickly" in body["dossier_text"]
    assert body["recalled_moment_ids"] == []
