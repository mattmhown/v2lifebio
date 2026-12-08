"""Plan 5.3 routes the v1-style frontend relies on: era CRUD, session
transcript corrections, the arc list and the guarded core-arc delete.
Each runs against an in-process fake Supabase (httpx.MockTransport)."""

import json

import httpx

from backend.config import settings

from .test_transport_and_routes import (  # noqa: F401  (fixtures)
    HEADERS,
    SESSION_ID,
    client,
    secret,
    use_transport,
)

ERA_ID = "11111111-2222-4333-8444-555555555555"


def test_create_era_omits_nulls(client):
    sent = []

    def handler(request):
        sent.append((request.method, request.url.path, json.loads(request.content or b"null")))
        return httpx.Response(201, json=[{"id": ERA_ID, "title": "Ages 38-40"}])

    use_transport(handler)
    response = client.post(
        "/v1/eras", headers=HEADERS,
        json={"title": "Ages 38-40", "start_year": 2026, "end_year": None},
    )
    assert response.status_code == 200, response.text
    method, path, body = sent[0]
    assert (method, path.rsplit("/", 1)[-1]) == ("POST", "eras")
    assert body == {"title": "Ages 38-40", "start_year": 2026, "baseline_status": "pending"}


def test_patch_era_edits_description(client):
    sent = []

    def handler(request):
        sent.append((request.method, dict(request.url.params), json.loads(request.content)))
        return httpx.Response(200, json=[{"id": ERA_ID, "description": "x"}])

    use_transport(handler)
    response = client.patch(
        f"/v1/eras/{ERA_ID}", headers=HEADERS, json={"description": "Moved to Croydon"},
    )
    assert response.status_code == 200, response.text
    assert sent[0][0] == "PATCH"
    assert sent[0][1]["id"] == f"eq.{ERA_ID}"
    assert sent[0][2] == {"description": "Moved to Croydon"}


def test_patch_era_rejects_reversed_years(client):
    use_transport(lambda request: httpx.Response(200, json=[]))
    response = client.patch(
        f"/v1/eras/{ERA_ID}", headers=HEADERS, json={"start_year": 2000, "end_year": 1990},
    )
    assert response.status_code == 422


def test_delete_era_and_missing_era(client):
    rows = [[{"id": ERA_ID}], []]

    def handler(request):
        assert request.method == "DELETE"
        return httpx.Response(200, json=rows.pop(0))

    use_transport(handler)
    assert client.delete(f"/v1/eras/{ERA_ID}", headers=HEADERS).json() == {"deleted": True}
    assert client.delete(f"/v1/eras/{ERA_ID}", headers=HEADERS).status_code == 404


def test_list_eras_and_arcs(client):
    def handler(request):
        return httpx.Response(200, json=[{"id": ERA_ID}])

    use_transport(handler)
    assert client.get("/v1/eras", headers=HEADERS).json() == [{"id": ERA_ID}]
    assert client.get("/v1/arcs", headers=HEADERS).json() == [{"id": ERA_ID}]


def test_transcript_corrections_reindex_and_drop_blank_turns(client):
    sent = []

    def handler(request):
        if request.method == "GET":
            return httpx.Response(200, json={"id": SESSION_ID, "status": "saved"})
        sent.append(json.loads(request.content))
        return httpx.Response(200, json=[{"id": SESSION_ID}])

    use_transport(handler)
    response = client.patch(
        f"/v1/sessions/{SESSION_ID}", headers=HEADERS,
        json={"transcript": [
            {"speaker": "assistant", "text": " Where to? "},
            {"speaker": "user", "text": "   "},
            {"speaker": "user", "text": "Chirnside Park", "stopped_early": False},
        ]},
    )
    assert response.status_code == 200, response.text
    assert sent[0]["transcript"] == [
        {"i": 0, "speaker": "assistant", "text": "Where to?"},
        {"i": 1, "speaker": "user", "text": "Chirnside Park"},
    ]


def test_transcript_editable_while_extraction_awaits_review(client):
    sent = []

    def handler(request):
        if request.method == "GET":
            return httpx.Response(200, json={"id": SESSION_ID, "status": "extracted"})
        sent.append(json.loads(request.content))
        return httpx.Response(200, json=[{"id": SESSION_ID}])

    use_transport(handler)
    response = client.patch(
        f"/v1/sessions/{SESSION_ID}", headers=HEADERS,
        json={"transcript": [{"speaker": "user", "text": "hi"}]},
    )
    assert response.status_code == 200, response.text
    assert sent[0]["transcript"] == [{"i": 0, "speaker": "user", "text": "hi"}]


def test_committed_transcript_is_read_only(client):
    def handler(request):
        assert request.method == "GET"
        return httpx.Response(200, json={"id": SESSION_ID, "status": "committed"})

    use_transport(handler)
    response = client.patch(
        f"/v1/sessions/{SESSION_ID}", headers=HEADERS,
        json={"transcript": [{"speaker": "user", "text": "hi"}]},
    )
    assert response.status_code == 409


def test_core_arc_delete_needs_force(client):
    calls = []

    def handler(request):
        calls.append(dict(request.url.params))
        return httpx.Response(200, json=[{"id": ERA_ID}])

    use_transport(handler)
    response = client.delete(f"/v1/arcs/{ERA_ID}?force=true", headers=HEADERS)
    assert response.status_code == 200
    assert "kind" not in calls[0]


def test_prepare_record_accepts_planned_body(client, monkeypatch):
    from backend import main

    async def token(_kind):
        return "tok"

    monkeypatch.setattr(main.aai, "mint_token", token)
    response = client.post(
        "/v1/sessions/prepare-record", headers=HEADERS,
        json={"topic_directive": "Shine Tech", "arc_id": ERA_ID},
    )
    assert response.status_code == 200, response.text
    assert response.json()["max_session_seconds"] == settings.max_session_seconds


def test_bootstrap_carries_pov_and_session_cap(client):
    def handler(request):
        return httpx.Response(200, json={
            "eras": [], "arcs": [], "era_arc_matrix": [],
            "recent_sessions": [], "thin_stubs": [],
        })

    use_transport(handler)
    body = client.get("/v1/bootstrap", headers=HEADERS).json()
    assert body["narrative_pov"] == settings.narrative_pov
    assert body["max_session_seconds"] == settings.max_session_seconds
    assert body["owner_name"] == settings.owner_name
