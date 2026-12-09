"""Life Bio v2 — stateless FastAPI service.

Zero in-memory live session state, zero conversation history dicts,
zero per-session locks. Restarting this process mid-call breaks
nothing: every route is a pure function of its request plus Supabase.

All /v1/* routes require the X-Life-Bio-Service header, which api.php
adds from api-config.php (validated with hmac.compare_digest).
"""

import asyncio
import hmac
import json
import logging
from contextlib import asynccontextmanager
from urllib.parse import urlencode
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from . import db
from .assemblyai import aai
from .config import settings
from .dossier import (
    build_dossier,
    build_life_spine,
    build_suggested_topics,
    replay_turns_block,
    tokenize,
)
from .models import (
    ArcCreate,
    ArcPatch,
    BaselineRequest,
    DossierRequest,
    DraftExtraction,
    EraCreate,
    EraPatch,
    Extraction,
    extraction_json_schema,
    FinishRequest,
    MomentPatch,
    PrepareLiveRequest,
    PrepareRecordRequest,
    ReconnectLiveRequest,
    SessionPatch,
)
from .prompts import (
    LOAD_TOPIC_CONTEXT_TOOL,
    extraction_rules,
    rubi_live_instructions,
)
from .sanitise import normalise_space, sanitise_extraction
from .xai import xai

logger = logging.getLogger("life-bio")
logging.basicConfig(level=logging.INFO)


@asynccontextmanager
async def lifespan(_: FastAPI):
    await db.connect()
    try:
        yield
    finally:
        await db.close()
        await xai.close()
        await aai.close()


app = FastAPI(
    title="Life Bio API",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)

# In-flight extraction dedupe only — never live session state.
processing: set[str] = set()
background_tasks: set[asyncio.Task] = set()


@app.exception_handler(db.DatabaseError)
async def database_error_handler(_: Request, error: db.DatabaseError):
    return JSONResponse(
        status_code=error.status if error.status >= 400 else 502,
        content={"detail": error.message},
    )


@app.exception_handler(RuntimeError)
async def runtime_error_handler(_: Request, error: RuntimeError):
    logger.error("Runtime error: %s", str(error)[:300])
    return JSONResponse(
        status_code=502,
        content={"detail": "Upstream provider error."},
    )


@app.middleware("http")
async def service_guard(request: Request, call_next):
    if request.url.path.startswith("/v1"):
        supplied = request.headers.get("X-Life-Bio-Service", "")
        expected = settings.backend_secret
        if (
            not expected
            or not supplied
            or not hmac.compare_digest(
                supplied.encode("utf-8"), expected.encode("utf-8")
            )
        ):
            return JSONResponse(
                status_code=401,
                content={"detail": "Service authentication required"},
            )
    return await call_next(request)


def encoded(value):
    return jsonable_encoder(value)


def eq(value) -> str:
    return f"eq.{value}"


# ================================================== shared reads

async def get_session(session_id: UUID) -> dict:
    row = await db.db().fetchrow(
        "sessions",
        params={"select": "*", "id": eq(session_id)},
    )
    if row is None:
        raise HTTPException(404, "Session not found")
    return row


async def list_eras() -> list[dict]:
    return await db.db().fetch(
        "era_index",
        params={
            "select": "*",
            "order": "start_year.asc.nullslast,end_year.asc.nullslast,title.asc",
        },
    )


async def list_arcs() -> list[dict]:
    return await db.db().fetch(
        "arc_index",
        params={
            "select": "*",
            "order": "kind.asc,sort_order.asc,title.asc",
        },
    )


async def bootstrap_payload() -> dict:
    payload = await db.db().rpc("get_bootstrap_payload", idempotent=True)
    if not isinstance(payload, dict):
        raise db.DatabaseError(502, "Malformed bootstrap payload")
    payload["suggested_topics"] = build_suggested_topics(payload)
    return payload


async def canonical_names() -> tuple[list[str], list[str]]:
    rows = await db.db().fetch(
        "moment_index",
        params={"select": "people,places", "limit": "10000"},
    )
    people: set[str] = set()
    places: set[str] = set()
    for row in rows:
        people.update(
            name.strip()
            for name in (row.get("people") or [])
            if name.strip()
        )
        places.update(
            name.strip()
            for name in (row.get("places") or [])
            if name.strip()
        )
    return sorted(people), sorted(places)


async def uncommitted_sessions() -> list[dict]:
    return await db.db().fetch(
        "sessions",
        params={
            "select": (
                "id,status,summary,transcript,started_at,ended_at,"
                "topic_directive"
            ),
            # Only truly-unfiled sessions: an extracted session's memories
            # are already in moment_index, so they reach the dossier through
            # DEEP MATCHES, not as a duplicate "not yet filed" note.
            "status": "eq.saved",
            "order": "started_at.desc",
            "limit": "4",
        },
    )


async def search_matches(
    topic: str,
    era_id: UUID | None,
    arc_id: UUID | None,
    *,
    limit: int = 14,
    timeout: float | None = None,
) -> list[dict]:
    tokens = tokenize(topic)
    if not tokens and not (era_id or arc_id):
        return []
    result = await db.db().rpc(
        "search_moments_hybrid",
        {
            # No usable words but a target: the blank query lists the
            # moments linked to that era/arc instead of returning nothing.
            "p_query": topic if tokens else "",
            "p_tokens": tokens,
            "p_era_id": str(era_id) if era_id else None,
            "p_arc_id": str(arc_id) if arc_id else None,
            "p_turning_point_only": False,
            "p_strict_filter": False,
            "p_limit": limit,
        },
        timeout=timeout,
        idempotent=True,
    )
    if isinstance(result, list):
        return result
    return []


async def build_session_dossier(
    payload: dict,
    *,
    topic: str,
    era_id: UUID | None,
    arc_id: UUID | None,
    open_ended: bool,
    pinned_moment: dict | None = None,
) -> tuple[str, list[str]]:
    """Returns (dossier_text, recalled_moment_ids) from one bootstrap
    payload. Open-ended sessions get the life spine only: the suggestion
    cards reach the prompt once, via rubi_live_instructions().

    pinned_moment is the moment the session targets (a "Flesh out" card).
    It leads Tier 2 whatever the text search ranks, because a session to
    extend one stub must always carry that stub."""
    eras = payload.get("eras", [])
    arcs = payload.get("arcs", [])

    if open_ended:
        return build_life_spine(eras, arcs), []

    matches, uncommitted = await asyncio.gather(
        search_matches(topic, era_id, arc_id),
        uncommitted_sessions(),
    )

    matches = pin_moment_first(pinned_moment, matches)

    return build_dossier(
        topic=topic,
        eras=eras,
        arcs=arcs,
        matches=matches,
        uncommitted_sessions=uncommitted,
    )


def pin_moment_first(
    moment: dict | None,
    matches: list[dict],
) -> list[dict]:
    if not moment or not moment.get("id"):
        return matches
    rest = [
        row for row in matches
        if str(row.get("id")) != str(moment["id"])
    ]
    return [moment, *rest]


def find_by_id(rows: list[dict], target: UUID | None) -> dict | None:
    if not target:
        return None
    return next(
        (row for row in rows if str(row["id"]) == str(target)),
        None,
    )


async def fetch_moment(moment_id: UUID | None) -> dict | None:
    # The whole moment_index row: it is both the session's topic source
    # and the moment pinned into Tier 2 (see pin_moment_first).
    if not moment_id:
        return None
    return await db.db().fetchrow(
        "moment_index",
        params={"select": "*", "id": eq(moment_id)},
    )


async def with_client_secret(work):
    """Mint the xAI secret concurrently with `work` (a coroutine) from
    the first instant; never leave the mint running if `work` fails."""
    secret_task = asyncio.create_task(xai.mint_client_secret())
    try:
        result = await work
    except BaseException:
        secret_task.cancel()
        raise
    return await secret_task, result


def topic_from_target(
    topic_directive: str,
    era: dict | None,
    arc: dict | None,
    moment: dict | None,
) -> str:
    if normalise_space(topic_directive):
        return normalise_space(topic_directive)
    if moment:
        return normalise_space(moment.get("title", ""))
    # The UI sends targets, never a hand-written directive, so the same
    # era+arc always produces the same search topic wherever it was
    # chosen: a matrix cell, a suggestion card or an era row. One wording,
    # shared with the label Rubi is given.
    if era and arc:
        return target_label(era, arc, None)
    if era:
        return normalise_space(era.get("title", ""))
    if arc:
        return normalise_space(arc.get("title", ""))
    return ""


def target_label(
    era: dict | None,
    arc: dict | None,
    moment: dict | None,
) -> str:
    """Human wording for the chosen target, for Rubi's instructions:
    "Friendships during Ages 15-18", "Ages 23-28", "a recorded moment"."""
    if arc and era:
        return (
            f"{normalise_space(arc.get('title', ''))} during "
            f"{normalise_space(era.get('title', ''))}"
        )
    for row in (arc, era):
        if row:
            return normalise_space(row.get("title", ""))
    if moment:
        return (
            "extending a memory already recorded: "
            f"{normalise_space(moment.get('title', ''))}"
        )
    return ""


def target_kind(
    era: dict | None,
    arc: dict | None,
    moment: dict | None,
) -> str:
    """Which SESSION GOAL Rubi gets (prompts.SESSION_GOALS). A moment
    target wins: that session exists to deepen one recorded memory."""
    if moment:
        return "moment"
    if era and arc:
        return "era_arc"
    if era:
        return "era"
    if arc:
        return "arc"
    return ""


def glossary_keyterms(limit: int = 100) -> list[str]:
    """Spelling hints for the live speech-to-text (<= 100 terms).

    The glossary exists so "Chirnside Park" is not heard as "Churnside";
    biasing the recogniser is where that pays off (plan 2.1 check 3).
    """
    terms = [
        normalise_space(key)
        for key in settings.canonical_glossary.keys()
        if normalise_space(key)
    ]
    return terms[:limit]


def resolve_by_title(rows: list[dict], title: str | None) -> dict | None:
    """Match a title Rubi copied out of the LIFE SPINE block."""
    wanted = normalise_space(title or "").lower()
    if not wanted:
        return None
    for row in rows:
        if normalise_space(row.get("title", "")).lower() == wanted:
            return row
    for row in rows:
        candidate = normalise_space(row.get("title", "")).lower()
        if candidate and (
            candidate.startswith(wanted) or wanted in candidate
        ):
            return row
    return None


# ================================================== health

@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/v1/bootstrap")
async def bootstrap():
    payload = await bootstrap_payload()
    payload["owner_name"] = settings.owner_name
    payload["narrative_pov"] = settings.narrative_pov
    payload["max_session_seconds"] = settings.max_session_seconds
    return encoded(payload)


# ================================================== live sessions

@app.post("/v1/sessions/prepare-live")
async def prepare_live(payload: PrepareLiveRequest):
    async def prepare():
        boot, moment = await asyncio.gather(
            bootstrap_payload(), fetch_moment(payload.moment_id)
        )
        era = find_by_id(boot.get("eras", []), payload.era_id)
        arc = find_by_id(boot.get("arcs", []), payload.arc_id)
        topic = topic_from_target(
            payload.topic_directive, era, arc, moment
        )
        dossier, recalled = await build_session_dossier(
            boot,
            topic=topic,
            era_id=payload.era_id,
            arc_id=payload.arc_id,
            open_ended=payload.open_ended,
            pinned_moment=moment,
        )
        return (
            dossier,
            recalled,
            boot.get("suggested_topics", []),
            topic,
            target_label(era, arc, moment),
            target_kind(era, arc, moment),
        )

    secret, (
        dossier, recalled, suggestions, topic, label, kind,
    ) = await with_client_secret(prepare())

    instructions = rubi_live_instructions(
        dossier_text=dossier,
        suggestions=suggestions,
        open_ended=payload.open_ended,
        topic=topic,
        target_label=label,
        target_kind=kind,
    )

    return encoded({
        "session_id": str(uuid4()),
        "token": secret,
        "model": settings.xai_realtime_model,
        "voice": settings.xai_realtime_voice,
        "instructions": instructions,
        "tools": [LOAD_TOPIC_CONTEXT_TOOL],
        "keyterms": glossary_keyterms(),
        "topic": topic,
        "recalled_moment_ids": recalled,
        "open_ended": payload.open_ended,
        "max_session_seconds": settings.max_session_seconds,
    })


@app.post("/v1/sessions/reconnect-live")
async def reconnect_live(payload: ReconnectLiveRequest):
    async def prepare():
        boot, moment = await asyncio.gather(
            bootstrap_payload(), fetch_moment(payload.moment_id)
        )
        era = find_by_id(boot.get("eras", []), payload.era_id)
        arc = find_by_id(boot.get("arcs", []), payload.arc_id)
        topic = topic_from_target(
            payload.topic_directive, era, arc, moment
        )
        dossier, recalled = await build_session_dossier(
            boot,
            topic=topic,
            era_id=payload.era_id,
            arc_id=payload.arc_id,
            open_ended=False,
            pinned_moment=moment,
        )
        return (
            dossier,
            recalled,
            topic,
            target_label(era, arc, moment),
            target_kind(era, arc, moment),
        )

    secret, (
        dossier, recalled, topic, label, kind,
    ) = await with_client_secret(prepare())

    recalled_set = {str(value) for value in payload.recalled_moment_ids}
    recalled_set.update(recalled)

    turns = [turn.model_dump() for turn in payload.recent_turns]
    instructions = rubi_live_instructions(
        dossier_text=dossier,
        open_ended=False,
        continuation=True,
        topic=topic,
        target_label=label,
        target_kind=kind,
    )
    if turns:
        instructions += (
            "\n\nCONVERSATION SO FAR (the last turns before the "
            "connection dropped — continue from here):\n"
            + replay_turns_block(turns[-8:])
        )

    return encoded({
        "token": secret,
        "model": settings.xai_realtime_model,
        "voice": settings.xai_realtime_voice,
        "instructions": instructions,
        "tools": [LOAD_TOPIC_CONTEXT_TOOL],
        "keyterms": glossary_keyterms(),
        "topic": topic,
        "recalled_moment_ids": sorted(recalled_set),
    })


@app.post("/v1/archive/dossier")
async def archive_dossier(payload: DossierRequest):
    try:
        dossier, recalled = await asyncio.wait_for(
            _dossier_for_tool(payload),
            timeout=4.0,
        )
    except (asyncio.TimeoutError, TimeoutError, db.DatabaseError):
        logger.warning("Dossier lookup fell back; topic=%r", payload.topic)
        return encoded({
            "dossier_text": (
                "(The archive could not be reached quickly. Continue "
                "from memory and conversation alone; do not invent "
                "recorded details.)"
            ),
            "recalled_moment_ids": [],
        })

    return encoded({
        # One search coming back empty proves nothing about the archive:
        # the memory may be new ground, or filed under other words.
        "dossier_text": dossier or (
            "(Nothing came back for those words. It may be new ground, "
            "or recorded under different words, so let him tell it "
            "fresh, and never tell him nothing is recorded.)"
        ),
        "recalled_moment_ids": recalled,
    })


async def _dossier_for_tool(payload: DossierRequest):
    era_id = payload.era_id
    arc_id = payload.arc_id

    # Rubi can only name eras and arcs by their title, so resolve those
    # first — without an id there is no 1.5x era / 1.5x arc boost.
    if payload.era_title or payload.arc_title:
        eras, arcs = await asyncio.gather(list_eras(), list_arcs())
        if era_id is None:
            era = resolve_by_title(eras, payload.era_title)
            era_id = UUID(str(era["id"])) if era else None
        if arc_id is None:
            arc = resolve_by_title(arcs, payload.arc_title)
            arc_id = UUID(str(arc["id"])) if arc else None

    # Tiers 2-4 only: the life spine is already in the live instructions,
    # so eras/arcs are not read again here (plan 4.2 Path B).
    matches, uncommitted = await asyncio.gather(
        search_matches(payload.topic, era_id, arc_id, timeout=3.0),
        uncommitted_sessions(),
    )

    return build_dossier(
        topic=payload.topic,
        eras=[],
        arcs=[],
        matches=matches,
        uncommitted_sessions=uncommitted,
        include_spine=False,
    )


# ================================================== record sessions

@app.post("/v1/sessions/prepare-record")
async def prepare_record(payload: PrepareRecordRequest | None = None):
    # The body (topic_directive / era_id / arc_id / moment_id) is accepted
    # per plan 5.3 but Record mode builds no dossier; the client sends the
    # same soft focus again at /finish.
    token = await aai.mint_token("streaming")

    return encoded({
        "session_id": str(uuid4()),
        "stt": {
            # Same query parameters as the proven v1 streaming_stt_url():
            # without them AssemblyAI falls back to its default model and
            # turn settings, and the client only commits formatted finals.
            "websocket_url": (
                "wss://streaming.assemblyai.com/v3/ws?"
                + urlencode({
                    "sample_rate": 16000,
                    "encoding": "pcm_s16le",
                    "speech_model": settings.aai_record_model,
                    "mode": "max_accuracy",
                    "min_turn_silence": (
                        settings.aai_record_min_turn_silence_ms
                    ),
                    "max_turn_silence": (
                        settings.aai_record_max_turn_silence_ms
                    ),
                })
            ),
            "token": token,
            "model": settings.aai_record_model,
            "sample_rate": 16000,
            "min_turn_silence_ms": settings.aai_record_min_turn_silence_ms,
            "max_turn_silence_ms": settings.aai_record_max_turn_silence_ms,
        },
        "max_session_seconds": settings.max_session_seconds,
    })


# ================================================== finish & edit

@app.post("/v1/sessions/finish")
async def finish_session(payload: FinishRequest):
    turns = []
    for turn in payload.transcript:
        text = turn.text.strip()
        if not text:
            continue
        item = {
            "i": len(turns),
            "speaker": turn.speaker,
            "text": text,
        }
        if turn.stopped_early:
            item["stopped_early"] = True
        turns.append(item)

    row = await db.db().rpc(
        "save_session",
        {
            "p_session_id": str(payload.session_id),
            "p_mode": payload.mode,
            "p_topic_directive": payload.topic_directive,
            "p_focus_era_id": (
                str(payload.focus_era_id)
                if payload.focus_era_id else None
            ),
            "p_focus_arc_id": (
                str(payload.focus_arc_id)
                if payload.focus_arc_id else None
            ),
            "p_focus_moment_id": (
                str(payload.focus_moment_id)
                if payload.focus_moment_id else None
            ),
            "p_started_at": payload.started_at.isoformat(),
            "p_ended_at": payload.ended_at.isoformat(),
            "p_transcript": turns,
            "p_recalled_moment_ids": [
                str(value) for value in payload.recalled_moment_ids
            ],
        },
    )

    if isinstance(row, dict) and "id" not in row:
        row = await get_session(payload.session_id)
    return encoded(row)


@app.get("/v1/sessions")
async def sessions_index(limit: int = 30, offset: int = 0):
    """The full session ledger, newest first, without transcripts."""
    return encoded(await db.db().fetch(
        "session_index",
        params={
            "select": "*",
            "order": "created_at.desc",
            "limit": str(max(1, min(limit, 100))),
            "offset": str(max(0, offset)),
        },
    ))


@app.get("/v1/sessions/{session_id}")
async def session_detail(session_id: UUID):
    return encoded(await get_session(session_id))


@app.patch("/v1/sessions/{session_id}")
async def edit_session(session_id: UUID, payload: SessionPatch):
    """Manual summary or transcript spelling corrections (plan 5.3).
    Never reruns the LLM. A pending extraction's anchors are re-verified
    against the corrected text at commit (sanitise_extraction); only a
    committed transcript, the source of stored anchors, is read-only."""
    changes = payload.model_dump(exclude_unset=True)

    if not changes:
        raise HTTPException(400, "No changes supplied")

    if "transcript" in changes:
        current = await get_session(session_id)
        if current["status"] == "committed":
            raise HTTPException(
                409,
                "A committed transcript is read-only: its moments' "
                "anchors quote it verbatim.",
            )

    if changes.get("transcript") is not None:
        turns = []
        for turn in changes["transcript"]:
            text = turn["text"].strip()
            if not text:
                continue
            item = {"i": len(turns), "speaker": turn["speaker"], "text": text}
            if turn.get("stopped_early"):
                item["stopped_early"] = True
            turns.append(item)
        changes["transcript"] = turns

    rows = await db.db().update(
        "sessions",
        changes,
        params={"id": eq(session_id)},
    )

    if not rows:
        raise HTTPException(404, "Session not found")

    return encoded(rows[0])


# ================================================== extraction

async def extraction_messages(session: dict) -> list[dict]:
    (
        eras, arcs, (people, places), recalled_rows, focus_row,
    ) = await asyncio.gather(
        list_eras(),
        list_arcs(),
        canonical_names(),
        _recalled_moments(session),
        fetch_moment(session.get("focus_moment_id")),
    )

    # The glossary is untyped (places and people alike) and already reaches
    # the model through extraction_rules(); merging its keys into people
    # mislabelled suburbs as people and then self-reinforced.
    canonical_people = sorted(set(people))
    canonical_places = sorted(set(places))

    payload = {
        "owner": {
            "name": settings.owner_name,
            "birth_year": settings.owner_birth_year,
            "pov": settings.narrative_pov,
        },
        "mode": session["mode"],
        "topic_directive": session.get("topic_directive", ""),
        "started_at": session.get("started_at"),
        "transcript": session["transcript"],
        "eras": [
            {
                "id": era["id"],
                "title": era["title"],
                "start_year": era.get("start_year"),
                "end_year": era.get("end_year"),
            }
            for era in eras
        ],
        "arcs": [
            {
                "id": arc["id"],
                "slug": arc.get("slug"),
                "title": arc["title"],
                "kind": arc["kind"],
            }
            for arc in arcs
        ],
        "canonical_people": canonical_people,
        "canonical_places": canonical_places,
        "recalled_moments": recalled_rows,
        # A "Flesh out" session deepens one recorded memory: without it the
        # extractor re-extracts that memory as a duplicate (see FOCUS
        # MOMENT in extraction_rules). Null when the moment is gone too.
        "focus_moment": (
            {
                "title": focus_row.get("title"),
                "date_text": focus_row.get("date_text"),
                "body": focus_row.get("body"),
            }
            if focus_row else None
        ),
    }

    return [
        {"role": "system", "content": extraction_rules()},
        {
            "role": "user",
            "content": json.dumps(payload, ensure_ascii=False),
        },
    ]


async def _recalled_moments(session: dict) -> list[dict]:
    recalled = session.get("recalled_moment_ids") or []
    if not recalled:
        return []
    id_list = ",".join(str(value) for value in recalled)
    rows = await db.db().fetch(
        "moment_index",
        params={
            "select": "id,title,date_text,body",
            "id": f"in.({id_list})",
        },
    )
    return [
        {
            "title": row.get("title"),
            "date_text": row.get("date_text"),
            "body": row.get("body"),
        }
        for row in rows
    ]


async def run_extraction(session_id: UUID) -> None:
    key = str(session_id)

    try:
        session = await get_session(session_id)

        has_owner_text = any(
            turn["speaker"] == "user" and turn["text"].strip()
            for turn in session["transcript"]
        )

        if not has_owner_text:
            raise RuntimeError(
                "The transcript contains no owner speech to extract"
            )

        raw = await aai.extract(
            extraction_json_schema(),
            await extraction_messages(session),
        )

        extraction = DraftExtraction.model_validate(raw).as_extraction()
        eras, arcs = await asyncio.gather(list_eras(), list_arcs())
        extraction, anchors = sanitise_extraction(
            extraction, session, eras, arcs
        )

        if anchors.dropped_count:
            logger.warning(
                "Session %s: %d of %d anchors failed verbatim "
                "verification and were dropped",
                session_id,
                anchors.dropped_count,
                anchors.produced,
            )

        rows = await db.db().update(
            "sessions",
            {
                "extraction": extraction.model_dump(mode="json"),
                "summary": extraction.summary,
                "status": "extracted",
                "process_error": None,
            },
            params={
                "id": eq(session_id),
                "status": "neq.committed",
            },
        )

        if not rows:
            logger.info(
                "Extraction result ignored because session %s "
                "was committed",
                session_id,
            )

    except Exception as error:
        logger.exception(
            "Extraction failed for session %s",
            session_id,
        )

        try:
            await db.db().update(
                "sessions",
                {
                    "status": "failed",
                    "process_error": str(error)[:2000],
                },
                params={
                    "id": eq(session_id),
                    "status": "neq.committed",
                },
            )
        except Exception:
            logger.exception(
                "Could not persist extraction failure for session %s",
                session_id,
            )
    finally:
        processing.discard(key)


@app.post("/v1/sessions/{session_id}/process")
async def process_session(session_id: UUID):
    session = await get_session(session_id)

    if session["status"] == "committed":
        raise HTTPException(
            400,
            "A committed session does not need reprocessing",
        )

    key = str(session_id)

    if key in processing:
        return {"status": "processing"}

    processing.add(key)

    try:
        rows = await db.db().update(
            "sessions",
            {
                "status": "saved",
                "process_error": None,
                "extraction": None,
                "summary": None,
            },
            params={
                "id": eq(session_id),
                "status": "neq.committed",
            },
        )
    except Exception:
        processing.discard(key)
        raise

    if not rows:
        processing.discard(key)
        raise HTTPException(
            400,
            "A committed session does not need reprocessing",
        )

    task = asyncio.create_task(run_extraction(session_id))
    background_tasks.add(task)
    task.add_done_callback(background_tasks.discard)

    return {"status": "processing"}


@app.post("/v1/sessions/{session_id}/commit")
async def commit_session(session_id: UUID, payload: Extraction):
    session = await get_session(session_id)

    already = {
        "committed": True,
        "already_committed": True,
        "created_moment_ids": [],
    }

    if session["status"] == "committed":
        return encoded({**already, "bootstrap": await bootstrap_payload()})

    if session["status"] == "discarded":
        raise HTTPException(
            400,
            "This extraction was discarded. Reprocess the session "
            "before committing it.",
        )

    eras, arcs = await asyncio.gather(list_eras(), list_arcs())
    extraction, anchors = sanitise_extraction(payload, session, eras, arcs)

    try:
        result = await db.db().rpc(
            "commit_extraction",
            {
                "p_session_id": str(session_id),
                "p_extraction": extraction.model_dump(mode="json"),
            },
        )
    except db.DatabaseError as error:
        # A concurrent duplicate commit lost the FOR UPDATE race.
        if "SESSION_ALREADY_COMMITTED" not in error.message:
            raise
        result = already

    if anchors.dropped_count:
        logger.warning(
            "Session %s committed with %d dropped anchors",
            session_id,
            anchors.dropped_count,
        )

    return encoded({
        **(result or {}),
        # Never silent: the Proofing Studio tells the owner which quotes
        # did not survive verification against the raw transcript.
        "dropped_anchors": anchors.as_dict(),
        "bootstrap": await bootstrap_payload(),
    })


@app.post("/v1/sessions/{session_id}/discard")
async def discard_session(session_id: UUID):
    await get_session(session_id)

    rows = await db.db().update(
        "sessions",
        {
            "status": "discarded",
            "extraction": None,
            "summary": None,
            "process_error": None,
        },
        params={
            "id": eq(session_id),
            "status": "neq.committed",
        },
    )

    if not rows:
        raise HTTPException(
            400,
            "A committed extraction cannot be discarded",
        )

    return {"discarded": True}


# ================================================== moments

@app.get("/v1/moments")
async def moments_index(
    q: str = "",
    era_id: UUID | None = None,
    arc_id: UUID | None = None,
    turning_point_only: bool = False,
    limit: int = 30,
):
    limit = max(1, min(limit, 100))
    if q.strip() and not tokenize(q):
        return encoded([])
    rows = await db.db().rpc(
        "search_moments_hybrid",
        {
            "p_query": q,
            "p_tokens": tokenize(q),
            "p_era_id": str(era_id) if era_id else None,
            "p_arc_id": str(arc_id) if arc_id else None,
            "p_turning_point_only": turning_point_only,
            "p_strict_filter": True,
            "p_limit": limit,
        },
    )
    return encoded(rows or [])


@app.get("/v1/moments/{moment_id}")
async def moment_detail(moment_id: UUID):
    row = await db.db().fetchrow(
        "moment_index",
        params={"select": "*", "id": eq(moment_id)},
    )
    if row is None:
        raise HTTPException(404, "Moment not found")
    return encoded(row)


@app.patch("/v1/moments/{moment_id}")
async def update_moment(moment_id: UUID, payload: MomentPatch):
    existing = await db.db().fetchrow(
        "moments",
        params={"select": "id", "id": eq(moment_id)},
    )
    if existing is None:
        raise HTTPException(404, "Moment not found")

    changes = payload.model_dump(exclude_unset=True)

    era_ids = changes.pop("era_ids", None)
    arc_ids = changes.pop("arc_ids", None)

    if changes:
        rows = await db.db().update(
            "moments",
            changes,
            params={"id": eq(moment_id)},
        )
        if not rows:
            raise HTTPException(404, "Moment not found")

    if era_ids is not None or arc_ids is not None:
        await db.db().rpc(
            "set_moment_links",
            {
                "p_moment_id": str(moment_id),
                "p_era_ids": (
                    None if era_ids is None else [str(v) for v in era_ids]
                ),
                "p_arc_ids": (
                    None if arc_ids is None else [str(v) for v in arc_ids]
                ),
            },
        )

    row = await db.db().fetchrow(
        "moment_index",
        params={"select": "*", "id": eq(moment_id)},
    )
    return encoded(row)


@app.delete("/v1/moments/{moment_id}")
async def delete_moment(moment_id: UUID):
    await db.db().delete(
        "moments",
        params={"id": eq(moment_id)},
    )
    return {"deleted": True}


# ================================================== eras

@app.get("/v1/eras")
async def eras_index():
    return encoded(await list_eras())


@app.post("/v1/eras")
async def create_era(payload: EraCreate):
    rows = await db.db().insert(
        "eras",
        payload.model_dump(mode="json", exclude_none=True),
    )
    return encoded(rows[0] if rows else None)


@app.patch("/v1/eras/{era_id}")
async def update_era(era_id: UUID, payload: EraPatch):
    changes = payload.model_dump(exclude_unset=True)
    if not changes:
        raise HTTPException(400, "No changes supplied")
    if "description" in changes and changes["description"] is None:
        changes["description"] = ""

    rows = await db.db().update(
        "eras",
        changes,
        params={"id": eq(era_id)},
    )
    if not rows:
        raise HTTPException(404, "Era not found")
    return encoded(rows[0])


@app.delete("/v1/eras/{era_id}")
async def delete_era(era_id: UUID):
    # moment_eras rows go with the era (ON DELETE CASCADE); moments and
    # sessions are retained (sessions.focus_era_id is a soft reference).
    rows = await db.db().delete(
        "eras",
        params={"id": eq(era_id)},
    )
    if not rows:
        raise HTTPException(404, "Era not found")
    return {"deleted": True}


@app.post("/v1/eras/{era_id}/baseline")
async def set_era_baseline(era_id: UUID, payload: BaselineRequest):
    rows = await db.db().update(
        "eras",
        {"baseline_status": payload.status},
        params={"id": eq(era_id)},
    )
    if not rows:
        raise HTTPException(404, "Era not found")
    return encoded(rows[0])


# ================================================== arcs

@app.get("/v1/arcs")
async def arcs_index():
    return encoded(await list_arcs())


@app.post("/v1/arcs")
async def create_arc(payload: ArcCreate):
    changes = payload.model_dump(mode="json")
    if payload.kind == "storyline" and not changes.get("slug"):
        changes.pop("slug", None)
    rows = await db.db().insert("arcs", changes)
    return encoded(rows[0] if rows else None)


@app.patch("/v1/arcs/{arc_id}")
async def update_arc(arc_id: UUID, payload: ArcPatch):
    changes = payload.model_dump(exclude_unset=True)
    if not changes:
        raise HTTPException(400, "No changes supplied")

    rows = await db.db().update(
        "arcs",
        changes,
        params={"id": eq(arc_id)},
    )
    if not rows:
        raise HTTPException(404, "Arc not found")
    return encoded(rows[0])


@app.delete("/v1/arcs/{arc_id}")
async def delete_arc(arc_id: UUID, force: bool = False):
    # Core arcs are guarded against accidental deletion unless explicitly
    # forced (plan 5.3); moment_arcs rows go with the arc through the
    # ON DELETE CASCADE foreign key, in the same statement.
    params = {"id": eq(arc_id)}
    if not force:
        params["kind"] = "eq.storyline"
    rows = await db.db().delete("arcs", params=params)
    if not rows:
        arc = await db.db().fetchrow(
            "arcs",
            params={"select": "kind", "id": eq(arc_id)},
        )
        if arc is None:
            raise HTTPException(404, "Arc not found")
        raise HTTPException(
            400,
            "Core arcs cannot be deleted; pass force=true to override",
        )
    return {"deleted": True}
