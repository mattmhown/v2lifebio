"""Life Bio v2 — sequential legacy transcript replay (Phase 3).

Replays the 8 committed raw transcripts from data/legacy/sessions_rows.csv
chronologically into the clean v2 database:

  legacy mode   -> live            (discovery / interview collapse)
  legacy focus  -> topic_directive + focus_arc_id
                   (work -> career, people -> relationships AND
                    friendships, family -> family, beliefs -> beliefs)

For each session, oldest first:
  1. save_session preserves the ORIGINAL session UUID and timestamps.
  2. Extraction runs against LIVE eras/arcs (canonical people/places
     accumulate cleanly across the replay).
  3. You review the draft, including every anchor the extractor produced
     that FAILED verbatim verification and any moment left with none.
  4. Anchors are then counted against what the extractor produced, not
     only against what survived, so a dropped quote reads as a failure.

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
from backend.models import DraftExtraction, extraction_json_schema  # noqa: E402
from backend.sanitise import quote_matches, sanitise_extraction  # noqa: E402

# v1's single "people" category covered partners AND friends (ADR-05),
# so it maps to BOTH v2 arcs: the first is the session's soft focus, and
# every arc listed is offered to the extractor for this session's moments.
CATEGORY_TO_ARCS = {
    "work": ["career"],
    "family": ["family"],
    "beliefs": ["beliefs"],
    "people": ["relationships", "friendships"],
    "turning_point": [],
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


async def arc_ids_for_slugs(slugs: list[str]) -> list[str]:
    if not slugs:
        return []
    rows = await db.db().fetch(
        "arcs",
        params={
            "select": "id,slug",
            "slug": f"in.({','.join(slugs)})",
        },
    )
    by_slug = {row["slug"]: row["id"] for row in rows}
    return [by_slug[slug] for slug in slugs if slug in by_slug]


def display_draft(extraction, eras: list[dict], arcs: list[dict]) -> None:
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


async def verify_anchors(session_id: str) -> tuple[int, int, list[str]]:
    """Re-verify every STORED anchor verbatim against the raw transcript.

    This is the second half of the accounting: sanitise_extraction has
    already removed quotes that failed, so this pass alone would always
    read 100%. The caller compares it with the number the extractor
    PRODUCED, which is the figure the plan's Phase 3 criterion is about.
    """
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
    bare: list[str] = []
    for moment in moments:
        anchors = moment.get("anchors") or []
        if not anchors:
            bare.append(moment.get("title", "(untitled)"))
        for anchor in anchors:
            total += 1
            if quote_matches(
                anchor.get("quote", ""),
                owner_turns.get(anchor.get("turn")) or "",
            ):
                kept += 1
    return kept, total, bare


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
        arc_ids = await arc_ids_for_slugs(
            CATEGORY_TO_ARCS.get(row["category"], [])
        )
        await db.db().rpc(
            "save_session",
            {
                "p_session_id": row["session_id"],
                "p_mode": row["mode"],
                "p_topic_directive": row["topic_directive"],
                "p_focus_arc_id": arc_ids[0] if arc_ids else None,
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
            extraction_json_schema(),
            await extraction_messages(session),
        )
        extraction = DraftExtraction.model_validate(raw).as_extraction()
        eras, arcs = await asyncio.gather(
            db.db().fetch("era_index", params={"select": "*"}),
            db.db().fetch("arc_index", params={"select": "*"}),
        )
        extraction, anchors = sanitise_extraction(
            extraction, session, eras, arcs
        )

        display_draft(extraction, eras, arcs)

        print(f"\n  anchors: extractor produced {anchors.produced}, "
              f"{anchors.kept} verified verbatim, "
              f"{anchors.dropped_count} dropped")
        for entry in anchors.dropped:
            print(f"    DROPPED turn {entry['turn']} "
                  f"({entry['reason']}): \"{entry['quote'][:70]}\"")
        bare_now = [
            moment.title for moment in extraction.moments
            if not moment.anchors
        ]
        if bare_now:
            print("    !!! these moments have NO verbatim anchor left: "
                  + "; ".join(bare_now))
        no_arc = [
            moment.title for moment in extraction.moments
            if not moment.arc_refs
        ]
        if no_arc:
            print("    !!! these moments have NO arc: " + "; ".join(no_arc))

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
            kept, stored, bare = await verify_anchors(row["session_id"])
            # Measured against what the extractor PRODUCED, so a session
            # whose quotes were dropped before the insert still reads as
            # a failure (plan Phase 3 acceptance).
            status = (
                "OK"
                if kept == stored == anchors.produced and not bare
                else "FAILED"
            )
            print(f"  committed. verbatim anchors: {kept}/{stored} stored, "
                  f"{anchors.produced} produced by the extractor "
                  f"[{status}]")
            if status == "FAILED":
                print("  !!! anchor verification incomplete — "
                      f"{anchors.dropped_count} quote(s) dropped, "
                      f"{len(bare)} moment(s) with no anchor. Inspect "
                      "this session in Proofing Studio.")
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

    print("  (created storylines are offered to the extractor from the\n"
          "   next session on; to link moments already committed, open\n"
          "   each one in Search -> moment editor and tick the arc)")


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
