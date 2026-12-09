"""The v1 interviewer and extractor craft restored into the v2 prompts,
rewritten for a speech-to-speech model (grok-voice-3.0) rather than a
speech-to-text / text-LLM / TTS cascade. Each test pins one behaviour the
condensed prompt had lost, so a later trim cannot drop it silently."""

import asyncio
import json
import re
from pathlib import Path

import pytest

from backend import main
from backend.dossier import (
    ARC_ASKS,
    ARC_ASKS_IN_ERA,
    build_dossier,
    build_suggested_topics,
)
from backend.prompts import (
    SESSION_GOALS,
    _suggestion_lines,
    extraction_rules,
    rubi_live_instructions,
    rubi_system_prompt,
)

from .fixtures import make_arcs, make_eras
from .test_plan_acceptance import (  # noqa: F401  (fixtures)
    ARC_ID, ERA_ID, MOMENT, MOMENT_ID, client, route_handler, secret,
    use_transport, voice, HEADERS,
)

ROOT = Path(__file__).resolve().parents[1]


# ------------------------------------------------------- live prompt


@pytest.mark.parametrize("phrases", [
    # Altitude control: street level, stay in the scene, zoom out late.
    ("GO TO STREET LEVEL", "thirty thousand feet"),
    ("STAY IN THE SCENE", "hindsight", "only if it feels earned"),
    # Doorways: the throwaway clause he almost walked past.
    ("PICK UP WHAT HE ALMOST WALKED PAST", "throwaway clause"),
    # Portraits and choices.
    ("portrait, not a job title", "how they talked"),
    ("what the options looked like at the time",
     "never whether it was the right call"),
    # A grounded reflection with no question at all.
    ("no question at all", "Say a bit more about him."),
    # Minimising or deflecting with humour.
    ("WHEN HE MAKES LIGHT OF IT",
     'Never say "It sounds like it was actually a big deal."'),
    # At ease with mess; never a moral arc.
    ("at ease with mess", "never tidy his life into a lesson"),
    # Never about herself, never an invented past.
    ("You don't talk about yourself", "never invent a past for yourself"),
    # No motives, no diagnosis.
    ("Never put motives, feelings or lessons in his mouth",
     "never label his personality"),
    # His name, rarely.
    ("Use his name rarely", "never as a habit"),
    # Questionnaire guard on goals and cards.
    ("never a questionnaire",),
])
def test_live_prompt_restores_the_v1_craft(phrases):
    prompt = rubi_system_prompt()
    for phrase in phrases:
        assert phrase in prompt, phrase


@pytest.mark.parametrize("phrases", [
    # Output is audio: no reading punctuation, no stage directions.
    ("Everything you say is heard, never read", "stage direction"),
    # The model hears tone directly; it must not diagnose from it.
    ("YOU CAN HEAR HIM", 'Never name what you hear back to him'),
    # Server VAD hands over the floor on any pause.
    ("PAUSES BELONG TO HIM", "quiet isn't always finished", '"Go on."'),
    # Barge-in: he heard an unknown part of the cut-off reply.
    ("IF HE TALKS OVER YOU", "never finish the cut-off sentence",
     "never assume he heard your question"),
    # No separate STT stage to fix names: ask once, never guess.
    ("IF YOU DIDN'T CATCH IT", "Never guess at a name"),
    # The tool and the dossier are never narrated.
    ("never announce that you're looking something up",),
])
def test_live_prompt_is_written_for_speech_to_speech(phrases):
    prompt = rubi_system_prompt()
    for phrase in phrases:
        assert phrase in prompt, phrase


def test_calibration_examples_are_back_and_obey_their_own_rules():
    prompt = rubi_system_prompt()
    examples = prompt.split("HOW IT SOUNDS.")[1]
    assert examples.count("He says:") >= 5
    assert examples.count("Not:") >= 4

    replies = [
        line for line in examples.splitlines() if line.startswith("Instead")
    ]
    assert len(replies) == examples.count("He says:")
    banned = ("Thank you for sharing", "That's fascinating", "amazing",
              "wow", "It sounds like")
    for reply in replies:
        assert reply.count("?") <= 1, reply
        assert not any(word in reply for word in banned), reply


def test_live_prompt_carries_no_markup_to_speak():
    prompt = rubi_system_prompt()
    assert "**" not in prompt
    assert "#" not in prompt
    assert "\n- " not in prompt
    assert "\n* " not in prompt


# ------------------------------------------- the dossier and its limits


def all_shapes(**extra):
    for open_ended in (True, False):
        for continuation in (True, False):
            yield rubi_live_instructions(
                dossier_text="LIFE SPINE:",
                open_ended=open_ended,
                continuation=continuation,
                **extra,
            )


def test_dossier_is_never_ground_truth_or_complete():
    """Regression 1: a capped, ranked slice is conversation material,
    never authority over what he says now, never the whole record."""
    prompt = rubi_system_prompt()
    assert "never authority over what he tells you now" in prompt
    assert "never tell him something isn't recorded" in prompt
    assert "never tell him the record is complete" in prompt
    for block in all_shapes():
        assert "ground truth" not in block
        assert "DOSSIER (a slice of his recorded memories" in block


def test_prompt_explains_every_dossier_section():
    prompt = rubi_system_prompt()
    for header in ("LIFE SPINE", "DEEP MATCHES", "ALREADY RECORDED",
                   "NOTES", "HINTS", "RECENT"):
        assert header in prompt, header


def test_recent_session_notes_are_labelled_for_rubi():
    dossier, _ = build_dossier(
        topic="anything",
        eras=make_eras(2),
        arcs=make_arcs(2),
        matches=[],
        uncommitted_sessions=[{
            "status": "saved",
            "summary": "Talked about the Croydon room.",
            "started_at": "2999-01-01T00:00:00+00:00",
            "transcript": [],
        }],
    )
    notes = dossier.split("NOTES:")[1]
    assert "RECENT (not yet filed): Talked about the Croydon room." in notes


def test_reconnect_says_what_an_interrupted_turn_means():
    block = rubi_live_instructions(
        dossier_text="LIFE SPINE:",
        open_ended=False,
        continuation=True,
    )
    assert "(interrupted)" in block
    assert "did not hear the end of it" in block


# --------------------------------------------------------- session goals


@pytest.mark.parametrize("kind", sorted(SESSION_GOALS))
def test_targeted_session_gets_the_goal_for_its_target(kind):
    for continuation in (False, True):
        block = rubi_live_instructions(
            dossier_text="LIFE SPINE:",
            open_ended=False,
            continuation=continuation,
            topic="a topic",
            target_kind=kind,
        )
        assert block.count("SESSION GOAL:") == 1
        assert SESSION_GOALS[kind] in block


def test_open_ended_or_untargeted_sessions_get_no_goal():
    for block in all_shapes(target_kind=""):
        assert "SESSION GOAL:" not in block
    open_block = rubi_live_instructions(
        dossier_text="LIFE SPINE:", open_ended=True, target_kind="era",
    )
    assert "SESSION GOAL:" not in open_block


def test_prepare_live_picks_the_goal_from_the_target(client, voice):
    use_transport(route_handler(matches=[MOMENT], moment=MOMENT))

    moment = client.post(
        "/v1/sessions/prepare-live", headers=HEADERS,
        json={"topic_directive": "", "moment_id": MOMENT_ID},
    ).json()["instructions"]
    assert SESSION_GOALS["moment"] in moment

    era_arc = client.post(
        "/v1/sessions/prepare-live", headers=HEADERS,
        json={"topic_directive": "", "era_id": ERA_ID, "arc_id": ARC_ID},
    ).json()["instructions"]
    assert SESSION_GOALS["era_arc"] in era_arc


# ------------------------------------------------------ suggestion cards


def seeded_bootstrap():
    eras = make_eras(10)
    arcs = make_arcs(15)
    seed = (ROOT / "sql" / "003_seed_eras_and_arcs.sql").read_text()
    core = re.findall(r"'([a-z]+)', '[^']+', 'core'", seed)
    for arc, slug in zip(arcs, core):
        arc["slug"] = slug
    return {
        "eras": eras,
        "arcs": arcs,
        "era_arc_matrix": [],
        "thin_stubs": [{"id": "m1", "title": "Asked to resign",
                        "body": "short"}],
        "recent_sessions": [],
        "recent_momentum": {"era_id": eras[3]["id"],
                            "arc_id": arcs[2]["id"]},
    }, core


def test_every_seeded_core_arc_has_a_spoken_question():
    _, core = seeded_bootstrap()
    assert len(core) == 6
    for slug in core:
        assert slug in ARC_ASKS and slug in ARC_ASKS_IN_ERA, slug


def test_cards_give_rubi_a_question_not_the_lobby_copy():
    """Regression 9: Rubi got the owner-facing card subtitle; she now gets
    a third-person `about` and one spoken, single-barrelled question."""
    bootstrap, _ = seeded_bootstrap()
    cards = build_suggested_topics(bootstrap)
    assert {card["kind"] for card in cards} >= {"era", "moment", "arc"}

    lines = _suggestion_lines(cards)
    for card in cards:
        assert card["about"] and card["ask"]
        assert card["ask"].endswith("?") and card["ask"].count("?") == 1
        assert " your " not in f" {card['about']} "
        assert card["ask"] in lines
        assert card["prompt"] not in lines


# ------------------------------------------------------------ extraction


@pytest.mark.parametrize("phrases", [
    ("stopped_early", "never treat that ending as heard"),
    ("corrected version only",),
    ("are questions, not testimony",),
    ("recalled_moments", "Never extract a fact found only there"),
    ("FOCUS MOMENT", "Never re-extract what focus_moment already says"),
    ('In mode "record"', "split the monologue"),
    ("Don't manufacture moments",),
    ("stated uncertainty", "keep his distinctive phrasing"),
    ("Working summers at Uncle Ray's timber yard", 'never "Early job"'),
    ("baseline_era_refs", "not eras merely mentioned in passing",
     "An empty list is normal"),
    ("temp_id of an era you propose",),
    ("insert ellipses", "never quote an assistant turn"),
    ("never add a moral",),
])
def test_extraction_rules_restore_the_v1_archivist(phrases):
    rules = extraction_rules()
    for phrase in phrases:
        assert phrase in rules, phrase


def test_extraction_payload_carries_the_focus_moment(client):
    """Regression 3: a Flesh-out session must show the extractor which
    memory it set out to deepen, or it writes that memory twice."""
    use_transport(route_handler(moment=MOMENT))
    session = {
        "mode": "live",
        "topic_directive": "",
        "started_at": "2026-01-01T00:00:00Z",
        "transcript": [{"i": 0, "speaker": "user", "text": "It was Dave."}],
        "recalled_moment_ids": [],
        "focus_moment_id": MOMENT_ID,
    }

    payload = json.loads(
        asyncio.run(main.extraction_messages(session))[1]["content"]
    )
    assert payload["focus_moment"] == {
        "title": MOMENT["title"],
        "date_text": MOMENT["date_text"],
        "body": MOMENT["body"],
    }

    session["focus_moment_id"] = None
    payload = json.loads(
        asyncio.run(main.extraction_messages(session))[1]["content"]
    )
    assert payload["focus_moment"] is None
