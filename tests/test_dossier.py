"""Phase 2 acceptance: the strict 7,200-char dossier ceiling holds under
stress (10 eras + 15 arcs + 50 long moments), and Tier caps hold."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.dossier import (  # noqa: E402
    TIER1_CAP,
    TIER2_CAP,
    TIER3_CAP,
    TIER4_CAP,
    TOTAL_CAP,
    build_dossier,
    build_life_spine,
    build_suggested_topics,
    tokenize,
)

from tests.fixtures import make_arcs, make_eras, make_moments  # noqa: E402


def stress_dossier():
    eras = make_eras(10)
    arcs = make_arcs(15)
    moments = make_moments(50, eras, arcs)
    dossier, recalled = build_dossier(
        topic="the Wantirna house and living with Nikki",
        eras=eras,
        arcs=arcs,
        matches=moments,
        uncommitted_sessions=[],
    )
    return dossier, recalled


def test_total_ceiling_under_stress():
    dossier, _ = stress_dossier()
    assert len(dossier) <= TOTAL_CAP


def test_spine_contains_all_eras_and_fits_tier1():
    eras = make_eras(10)
    arcs = make_arcs(15)
    spine = build_life_spine(eras, arcs)
    assert len(spine) <= TIER1_CAP
    for era in eras:
        assert era["title"] in spine


def test_descriptions_capped_at_90_chars():
    eras = make_eras(10)
    arcs = make_arcs(15)
    spine = build_life_spine(eras, arcs)
    for line in spine.splitlines():
        if line.startswith("19") or line.startswith("20"):
            _, _, desc = line.partition(": ")
            assert len(desc) <= 90


def test_tier_structure_present():
    dossier, _ = stress_dossier()
    assert "LIFE SPINE:" in dossier
    assert "DEEP MATCHES:" in dossier
    assert "ALREADY RECORDED" in dossier


def test_body_capped_at_600_chars_per_moment():
    eras = make_eras(10)
    arcs = make_arcs(15)
    moments = make_moments(50, eras, arcs)
    dossier, _ = build_dossier(
        topic="Wantirna",
        eras=eras,
        arcs=arcs,
        matches=moments[:6],
        uncommitted_sessions=[],
    )
    blocks = dossier.split("DEEP MATCHES:")[1].split("ALREADY RECORDED")[0]
    for paragraph in blocks.split("\n\n"):
        body_lines = [
            line for line in paragraph.splitlines()
            if line and not line.startswith(("[", "TURNING", "Arcs:", "People:", "Places:"))
        ][1:]
        for line in body_lines:
            assert len(line) <= 600


def test_recalled_ids_are_packed_matches():
    _, recalled = stress_dossier()
    assert 1 <= len(recalled) <= 50
    assert len(set(recalled)) == len(recalled)


def test_uncommitted_notes_skip_greeting_turns():
    from datetime import datetime, timezone

    eras = make_eras(10)
    arcs = make_arcs(15)
    greeting = "We've got ten minutes. What's on your mind today?"
    session = {
        "status": "saved",
        "summary": "",
        "started_at": datetime.now(timezone.utc).isoformat(),
        "transcript": [
            {"i": 0, "speaker": "assistant", "text": greeting},
            {"i": 1, "speaker": "user", "text": greeting},
            {"i": 2, "speaker": "assistant", "text": "Go on."},
            {"i": 3, "speaker": "user", "text": "short"},
            {
                "i": 4,
                "speaker": "user",
                "text": "x" * 300,
            },
            {
                "i": 5,
                "speaker": "user",
                "text": "y" * 500,
            },
        ],
    }
    dossier, _ = build_dossier(
        topic="anything",
        eras=eras,
        arcs=arcs,
        matches=[],
        uncommitted_sessions=[session],
    )
    notes = dossier.split("NOTES:")[1]
    assert "x" * 200 in notes or "y" * 200 in notes
    assert greeting not in notes


def test_uncommitted_notes_exclude_extracted_sessions():
    # An extracted session's memories are already moments (DEEP MATCHES),
    # so it must not also surface as a "RECENT (not yet filed)" note.
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).isoformat()
    extracted = {
        "status": "extracted",
        "summary": "No autobiographical details were added in this session.",
        "started_at": now,
        "transcript": [],
    }
    saved = {
        "status": "saved",
        "summary": "A genuinely unfiled note about a street sweeper.",
        "started_at": now,
        "transcript": [],
    }
    dossier, _ = build_dossier(
        topic="anything",
        eras=make_eras(10),
        arcs=make_arcs(15),
        matches=[],
        uncommitted_sessions=[extracted, saved],
    )
    assert "No autobiographical details" not in dossier
    assert "street sweeper" in dossier


def test_tokenizer_strips_stopwords_and_short_tokens():
    tokens = tokenize("The Wantirna house and my old Chirnside Park mates!")
    assert "the" not in tokens
    assert "and" not in tokens
    assert "my" not in tokens
    assert "wantirna" in tokens
    assert "chirnside" in tokens
    assert "park" in tokens
    assert "mates" in tokens


def test_suggestions_cover_all_five_rules():
    eras = make_eras(10)
    arcs = make_arcs(15)
    bootstrap = {
        "eras": eras,
        "arcs": arcs,
        "era_arc_matrix": [
            {"era_id": eras[0]["id"], "arc_id": arcs[0]["id"],
             "moment_count": 3},
            {"era_id": eras[0]["id"], "arc_id": arcs[1]["id"],
             "moment_count": 2},
        ],
        "thin_stubs": [{
            "id": str(__import__("uuid").uuid4()),
            "title": "Asked to resign from Schneider",
            "body": "short",
            "eras": [],
            "arcs": [],
        }],
        "recent_sessions": [],
    }
    eras[0]["moment_count"] = 5
    eras[0]["baseline_status"] = "baselined"

    cards = build_suggested_topics(bootstrap)
    kinds = {card["kind"] for card in cards}
    assert "era" in kinds
    assert "era_arc" in kinds
    assert "moment" in kinds
    assert "arc" in kinds
    assert 4 <= len(cards) <= 5


def test_recent_momentum_suggestion():
    eras = make_eras(10)
    arcs = make_arcs(15)
    cards = build_suggested_topics({
        "eras": eras,
        "arcs": arcs,
        "era_arc_matrix": [],
        "thin_stubs": [],
        "recent_sessions": [],
    })
    assert 1 <= len(cards) <= 5


def test_open_ended_era_reads_present():
    """F12: the latest era has no end year and runs to the present."""
    spine = build_life_spine(
        [{"title": "Ages 35–present", "description": "", "start_year": 2023,
          "end_year": None}],
        [],
    )
    assert "2023–present Ages 35–present" in spine


def padded_match(index: int) -> dict:
    """A match whose Tier 2 block is big enough that five will not fit."""
    return {
        "id": f"00000000-0000-4000-8000-0000000000{index:02d}",
        "title": f"Rank {index}: the Wantirna house",
        "body": "A line about the house. " * 24,
        "is_turning_point": False,
        "date_text": "around 2005",
        "year_start": 2005,
        "year_end": None,
        "people": [f"Person {number}" for number in range(12)],
        "places": ["Wantirna", "Chirnside Park"],
        "tags": [],
        "arcs": [],
        "eras": [],
    }


def test_tier2_overflow_never_promotes_a_weaker_match():
    """F-M4: once a match does not fit, every lower-ranked one spills too,
    so a weaker match can never take a stronger one's place."""
    matches = [padded_match(index) for index in range(5)]
    dossier, recalled = build_dossier(
        topic="the Wantirna house",
        eras=[],
        arcs=[],
        matches=matches,
        uncommitted_sessions=[],
        include_spine=False,
    )

    tier2 = dossier.split("DEEP MATCHES:")[1].split("ALREADY RECORDED")[0]
    tier3 = dossier.split("ALREADY RECORDED")[1]

    kept = [index for index in range(5) if f"Rank {index}:" in tier2]
    spilled = [index for index in range(5) if f"Rank {index}:" in tier3]

    assert kept, "no match fitted Tier 2"
    assert spilled, "the probe did not overflow Tier 2"
    assert kept == list(range(len(kept))), kept
    assert spilled == list(range(len(kept), 5)), spilled
    assert len(tier2) <= TIER2_CAP
    assert recalled[:len(kept)] == [matches[index]["id"] for index in kept]


def test_momentum_card_follows_the_last_committed_session():
    """F-M5: the momentum suggestion comes from recent_momentum, which the
    bootstrap derives from the moments the last session actually created."""
    eras = make_eras(10)
    arcs = make_arcs(15)
    cards = build_suggested_topics({
        "eras": eras,
        "arcs": arcs,
        "era_arc_matrix": [],
        "thin_stubs": [],
        "recent_sessions": [],
        "recent_momentum": {
            "era_id": eras[3]["id"],
            "arc_id": arcs[2]["id"],
        },
    })

    momentum = [
        card for card in cards
        if card.get("era_id") == eras[3]["id"]
        and card.get("arc_id") == arcs[2]["id"]
    ]
    assert momentum, [card["title"] for card in cards]
    assert arcs[2]["title"] in momentum[0]["title"]
    assert 4 <= len(cards) <= 5
