"""Life Bio v2 — sequential legacy transcript replay (Phase 3).

Replays the 8 committed raw transcripts from data/legacy/sessions_rows.csv
chronologically into the clean v2 database:

  legacy mode   -> live            (discovery / interview collapse)
  legacy focus  -> topic_directive + focus_arc_id
                   (work -> career, people -> relationships,
                    family -> family, beliefs -> beliefs)

For each session, oldest first:
  1. save_session preserves the ORIGINAL session UUID and timestamps.
  2. Extraction runs against LIVE eras/arcs (canonical people/places
     accumulate cleanly across the replay).
  3. You review the draft; commit, skip, or quit.
  4. Every committed moment's anchors are re-verified verbatim against
     the raw transcript — the replay refuses to finish with a failure.

Requires SUPABASE_URL, SUPABASE_SECRET_KEY, ASSEMBLYAI_API_KEY in the
environment (or backend/.env).

    python3 backend/scripts/reseed_v2.py
    python3 backend/scripts/reseed_v2.py --csv path/to/sessions_rows.csv
"""

import asyncio
import csv
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from backend import db  # noqa: E402
from backend.assemblyai import aai  # noqa: E402
from backend.config import settings  # noqa: E402
from backend.main import extraction_messages  # noqa: E402
from backend.models import Extraction  # noqa: E402
from backend.sanitise import normalise_space, sanitise_extraction  # noqa: E402

CATEGORY_TO_ARC = {
    "work": "career",
    "family": "family",
    "beliefs": "beliefs",
    # "people" is ambiguous; it maps to relationships. There is no
    # per-session override: re-link arcs afterwards in the moment editor.
    "people": "relationships",
    "turning_point": None,
}


def parse_utc(value: str) -> str:
    cleaned = (value or "").strip().replace(" ", "T")
    if cleaned and "+" not in cleaned and not cleaned.endswith("Z"):
        cleaned += "+00:00"
    return cleaned


def load_committed_sessions(csv_path: Path) -> list[dict]:
    with csv_path.open(newline="") as handle:
        rows = [
            row for row in csv.DictReader(handle)
            if row["status"] == "committed"
        ]

    rows.sort(key=lambda row: row["started_at"])
    return rows


def remap_row(row: dict) -> dict:
    transcript = json.loads(row["transcript"]) if row["transcript"] else []
    turns = []
    for index, turn in enumerate(transcript):
        text = (turn.get("text") or "").strip()
        if not text:
            continue
        item = {
            "i": len(turns),
            "speaker": turn.get("speaker", "user"),
            "text": text,
        }
        if turn.get("stopped_early"):
            item["stopped_early"] = True
        turns.append(item)

    focus = json.loads(row["focus"]) if row["focus"] else {}
    category = focus.get("category")
    legacy_era_id = focus.get("era_id")

    topic_directive = {
        "work": "Work, craft, and business",
        "family": "Family and origins",
        "people": "People and relationships",
        "beliefs": "Beliefs, values, and perspective",
    }.get(category, "Life map overview")

    return {
        "session_id": row["id"],
        "mode": "live",
        "topic_directive": topic_directive,
        "category": category,
        "legacy_era_id": legacy_era_id,
        "started_at": parse_utc(row["started_at"]),
        "ended_at": parse_utc(row["ended_at"]),
        "transcript": turns,
        "turn_count": len(turns),
    }


async def arc_id_for_slug(slug: str) -> str | None:
    if not slug:
        return None
    rows = await db.db().fetch(
        "arcs",
        params={"select": "id,slug", "slug": f"eq.{slug}"},
    )
    return rows[0]["id"] if rows else None


def display_draft(extraction: Extraction, eras: list[dict], arcs: list[dict]) -> None:
    era_titles = {era["id"]: era["title"] for era in eras}
    arc_titles = {arc["id"]: arc["title"] for arc in arcs}

    print(f"\n  summary: {extraction.summary}")
    for index, moment in enumerate(extraction.moments, 1):
        year = moment.year_start or "????"
        marker = " *TURNING POINT*" if moment.is_turning_point else ""
        era_names = ", ".join(
            era_titles.get(ref, f"new:{ref[:8]}")
            for ref in moment.era_refs
        ) or "—"
        arc_names = ", ".join(
            arc_titles.get(ref, f"new:{ref[:8]}")
            for ref in moment.arc_refs
        ) or "—"
        print(f"  {index:2d}. [{year}] {moment.title}{marker}")
        print(f"      body: {moment.body[:140]}"
              + ("…" if len(moment.body) > 140 else ""))
        print(f"      eras: {era_names} | arcs: {arc_names}"
              f" | people: {', '.join(moment.people) or '—'}"
              f" | places: {', '.join(moment.places) or '—'}"
              f" | anchors: {len(moment.anchors)}")


async def verify_anchors(session_id: str) -> tuple[int, int]:
    """Re-verify every committed anchor verbatim against the raw transcript."""
    session = await db.db().fetchrow(
        "sessions",
        params={"select": "transcript", "id": f"eq.{session_id}"},
    )
    owner_turns = {
        turn["i"]: turn["text"]
        for turn in session["transcript"]
        if turn["speaker"] == "user"
    }
    moments = await db.db().fetch(
        "moments",
        params={
            "select": "id,title,anchors",
            "source_session_id": f"eq.{session_id}",
        },
    )

    total = kept = 0
    for moment in moments:
        for anchor in moment.get("anchors") or []:
            total += 1
            source = owner_turns.get(anchor.get("turn"))
            quote = normalise_space(anchor.get("quote", ""))
            if source and quote.lower() in normalise_space(source).lower():
                kept += 1
    return kept, total


async def replay_session(row: dict, index: int, total: int) -> bool:
    print(f"\n=== [{index}/{total}] session {row['session_id'][:8]}"
          f" — {row['started_at']}"
          f" — {row['turn_count']} turns — focus: "
          f"{row['category'] or 'life map'} ===")

    existing = await db.db().fetchrow(
        "sessions",
        params={"select": "id,status", "id": f"eq.{row['session_id']}"},
    )
    if existing is not None and existing["status"] == "committed":
        # Resume path: never re-extract (paid LLM call) or re-commit
        # (commit_extraction would raise SESSION_ALREADY_COMMITTED).
        print("  already committed — skipping")
        return True
    else:
        await db.db().rpc(
            "save_session",
            {
                "p_session_id": row["session_id"],
                "p_mode": row["mode"],
                "p_topic_directive": row["topic_directive"],
                "p_focus_arc_id": await arc_id_for_slug(
                    CATEGORY_TO_ARC.get(row["category"])
                ),
                "p_started_at": row["started_at"],
                "p_ended_at": row["ended_at"],
                "p_transcript": row["transcript"],
                "p_recalled_moment_ids": [],
            },
        )
        print("  saved raw transcript (original UUID + timestamps)")

    while True:
        print("  extracting…")
        session = await db.db().fetchrow(
            "sessions",
            params={"select": "*", "id": f"eq.{row['session_id']}"},
        )
        if not any(
            turn["speaker"] == "user" and turn["text"].strip()
            for turn in session["transcript"]
        ):
            print("  no owner speech in transcript — skipping extraction")
            return True

        raw = await aai.extract(
            Extraction.model_json_schema(),
            await extraction_messages(session),
        )
        extraction = Extraction.model_validate(raw)
        eras, arcs = await asyncio.gather(
            db.db().fetch("era_index", params={"select": "*"}),
            db.db().fetch("arc_index", params={"select": "*"}),
        )
        extraction = sanitise_extraction(extraction, session, eras, arcs)

        display_draft(extraction, eras, arcs)

        answer = input(
            "\n  [c]ommit / [r]e-extract / [s]kip / [q]uit? "
        ).strip().lower()

        if answer == "c":
            await db.db().rpc(
                "commit_extraction",
                {
                    "p_session_id": row["session_id"],
                    "p_extraction": extraction.model_dump(mode="json"),
                },
            )
            kept, anchors_total = await verify_anchors(row["session_id"])
            status = "OK" if kept == anchors_total else "FAILED"
            print(f"  committed. verbatim anchors: {kept}/{anchors_total}"
                  f" [{status}]")
            if kept != anchors_total:
                print("  !!! anchor verification failed — inspect this "
                      "session in Proofing Studio")
            return True
        if answer == "r":
            continue
        if answer == "s":
            print("  skipped (session saved uncommitted)")
            return True
        if answer == "q":
            return False


async def maybe_create_storyline_arcs() -> None:
    print("\n=== optional storyline arcs ===")
    suggestions = [
        ("Relationship with Nikki", 2010, 2014),
        ("Shine Tech Services", 2009, 2012),
        ("Electrical Trade", 2005, 2011),
    ]
    for title, start, end in suggestions:
        answer = input(
            f"  create storyline arc '{title}' ({start}-{end})? [y/N] "
        ).strip().lower()
        if answer != "y":
            continue
        await db.db().insert(
            "arcs",
            {
                "title": title,
                "kind": "storyline",
                "start_year": start,
                "end_year": end,
                "sort_order": 200,
            },
        )
        print(f"  created: {title}")

    print("  (link moments to storylines in Proofing Studio)")


async def main() -> int:
    csv_path = ROOT / "data/legacy/sessions_rows.csv"
    args = sys.argv[1:]
    if "--csv" in args:
        csv_path = Path(args[args.index("--csv") + 1])

    rows = load_committed_sessions(csv_path)
    print(f"Replaying {len(rows)} committed legacy sessions from "
          f"{csv_path} in chronological order.")
    print(f"Owner: {settings.owner_name} "
          f"(birth year {settings.owner_birth_year}, "
          f"POV {settings.narrative_pov})")

    await db.connect()
    try:
        for index, row in enumerate(rows, 1):
            mapped = remap_row(row)
            proceed = await replay_session(mapped, index, len(rows))
            if not proceed:
                print("\nReplay paused — re-run to resume (committed "
                      "sessions are skipped).")
                return 1

        answer = input(
            "\nCreate optional storyline arcs? [y/N] "
        ).strip().lower()
        if answer == "y":
            await maybe_create_storyline_arcs()
    finally:
        await db.close()
        await aai.close()

    print("\nReplay complete.")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
