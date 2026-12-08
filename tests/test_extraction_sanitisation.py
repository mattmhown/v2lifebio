"""Phase 2 acceptance: anchor verification, live taxonomy filtering,
and model contracts."""

import sys
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.models import (  # noqa: E402
    Anchor,
    EraProposal,
    ExtractedMoment,
    Extraction,
    FinishRequest,
)
from backend.sanitise import sanitise_extraction  # noqa: E402

from tests.fixtures import make_transcript  # noqa: E402

SESSION_ID = str(uuid.uuid4())

ERAS = [
    {"id": "e5a00000-0000-4000-8000-000000000001",
     "title": "Era 1", "start_year": 1988, "end_year": 1993},
    {"id": "e5a00000-0000-4000-8000-000000000005",
     "title": "Era 5", "start_year": 2006, "end_year": 2011},
]

ARCS = [
    {"id": "a2c00000-0000-4000-8000-000000000004",
     "slug": "career", "title": "Career & Business", "kind": "core"},
    {"id": "a2c00000-0000-4000-8000-000000000006",
     "slug": "health", "title": "Health & Mind", "kind": "core"},
]


def build_extraction() -> Extraction:
    good_anchor = Anchor(
        turn=1,
        quote="moved out of Chirnside Park around age 20",
    )
    typo_anchor = Anchor(
        turn=3,
        quote="finished my apprenticeship at Charles Morris",
    )
    bad_turn_anchor = Anchor(turn=0, quote="What's on your mind today?")
    fabricated_anchor = Anchor(turn=1, quote="I never said this at all")

    return Extraction.model_validate({
        "summary": "Moving out and the apprenticeship years.",
        "era_proposals": [],
        "moments": [
            {
                "title": "Moving out of home",
                "body": "I moved out of Chirnside Park around age 20 "
                        "into a rental in Croydon.",
                "is_turning_point": True,
                "date_text": "around age 20",
                "year_start": 2008,
                "year_end": 2008,
                "era_refs": [
                    ERAS[0]["id"],
                    "00000000-0000-4000-8000-000000000000",
                ],
                "arc_refs": [ARCS[0]["id"], "dead-arc"],
                "people": ["Nikki"],
                "places": ["Chirnside Park", "Croydon"],
                "tags": ["moving"],
                "anchors": [
                    good_anchor.model_dump(),
                    fabricated_anchor.model_dump(),
                ],
            },
            {
                "title": "The apprenticeship",
                "body": "I finished my apprenticeship at Charles Morris "
                        "around age 21.",
                "is_turning_point": False,
                "date_text": None,
                "year_start": None,
                "year_end": None,
                "era_refs": [],
                "arc_refs": [ARCS[1]["id"]],
                "people": [],
                "places": [],
                "tags": [],
                "anchors": [
                    typo_anchor.model_dump(),
                    bad_turn_anchor.model_dump(),
                ],
            },
        ],
        "baseline_era_refs": [
            ERAS[0]["id"],
            "00000000-0000-4000-8000-000000000000",
        ],
    })


def test_anchor_verification_keeps_only_verbatim_user_quotes():
    session = {
        "id": SESSION_ID,
        "transcript": make_transcript(6),
    }
    extraction, report = sanitise_extraction(
        build_extraction(), session, ERAS, ARCS
    )

    first, second = extraction.moments

    # Every dropped anchor is reported, never silently lost.
    assert report.produced == 4
    assert report.kept == 2
    assert report.dropped_count == 2
    assert all(entry["reason"] for entry in report.dropped)

    assert len(first.anchors) == 1
    assert str(first.anchors[0].session_id) == SESSION_ID
    assert first.anchors[0].turn == 1

    assert len(second.anchors) == 1
    assert second.anchors[0].turn == 3


def test_whitespace_normalised_case_insensitive_match():
    session = {
        "id": SESSION_ID,
        "transcript": [
            {"i": 0, "speaker": "user",
             "text": "We   MOVED   OUT   of   chirnside   park  early."},
        ],
    }
    extraction = build_extraction()
    extraction.moments = extraction.moments[:1]
    extraction.moments[0].anchors = [
        Anchor(turn=0, quote="moved out of chirnside park")
    ]

    cleaned, report = sanitise_extraction(extraction, session, ERAS, ARCS)
    assert len(cleaned.moments[0].anchors) == 1
    assert report.dropped_count == 0


def test_dead_era_and_arc_refs_filtered_against_live_taxonomy():
    session = {"id": SESSION_ID, "transcript": make_transcript(6)}
    extraction, _ = sanitise_extraction(
        build_extraction(), session, ERAS, ARCS
    )

    first, second = extraction.moments
    assert first.era_refs == [ERAS[0]["id"]]
    assert first.arc_refs == [ARCS[0]["id"]]
    assert second.arc_refs == [ARCS[1]["id"]]
    assert extraction.baseline_era_refs == [ERAS[0]["id"]]


def test_proposal_temp_ids_count_as_valid_refs():
    extraction = build_extraction()
    extraction.era_proposals = [
        EraProposal(
            temp_id="temp-era-1",
            title="Ages 38-40",
            start_year=2026,
            end_year=2028,
            description=None,
        )
    ]
    extraction.moments[0].era_refs = ["temp-era-1"]

    extraction.baseline_era_refs = ["temp-era-1"]

    session = {"id": SESSION_ID, "transcript": make_transcript(6)}
    cleaned, _ = sanitise_extraction(extraction, session, ERAS, ARCS)
    assert cleaned.moments[0].era_refs == ["temp-era-1"]
    # M6: ticking a PROPOSED era as sketched must survive sanitisation;
    # commit_extraction maps the temp_id to the era it creates.
    assert cleaned.baseline_era_refs == ["temp-era-1"]


def test_finish_request_clamps_inverted_timestamps():
    # Durability first: a device clock jump must not reject the save.
    request = FinishRequest.model_validate({
        "session_id": SESSION_ID,
        "mode": "live",
        "started_at": "2026-01-01T10:00:00Z",
        "ended_at": "2026-01-01T09:00:00Z",
        "transcript": [],
    })
    assert request.ended_at == request.started_at


def test_finish_request_accepts_soft_refs_without_existence_check():
    request = FinishRequest.model_validate({
        "session_id": SESSION_ID,
        "mode": "live",
        "focus_era_id": "99999999-9999-4999-8999-999999999999",
        "focus_arc_id": "88888888-8888-4888-8888-888888888888",
        "focus_moment_id": "77777777-7777-4777-8777-777777777777",
        "started_at": "2026-01-01T10:00:00Z",
        "ended_at": "2026-01-01T10:10:00Z",
        "transcript": [
            {"speaker": "user", "text": "hello", "stopped_early": False},
        ],
        "recalled_moment_ids": [
            "66666666-6666-4666-8666-666666666666",
        ],
    })
    assert str(request.focus_era_id) == (
        "99999999-9999-4999-8999-999999999999"
    )


def test_anchor_requires_quote():
    import pytest
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        Anchor(turn=0, quote="   ")
