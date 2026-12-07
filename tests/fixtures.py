"""Test fixtures: synthetic River-model data with no Supabase access."""

import uuid
from datetime import datetime, timedelta, timezone


def make_eras(count: int = 10) -> list[dict]:
    spans = [
        (1988, 1993), (1993, 1998), (1998, 2003), (2003, 2006),
        (2006, 2011), (2011, 2016), (2016, 2019), (2019, 2021),
        (2021, 2023), (2023, 2026),
    ]
    eras = []
    for index in range(count):
        start, end = spans[index % len(spans)]
        eras.append({
            "id": str(uuid.uuid4()),
            "title": f"Ages test era {index}",
            "start_year": start,
            "end_year": end,
            "description": (
                "A long curated description of a life chapter "
                "containing many details " * 4
            ),
            "baseline_status": "baselined" if index % 2 else "pending",
            "moment_count": 0,
        })
    return eras


def make_arcs(count: int = 15) -> list[dict]:
    core_titles = [
        "Family", "Friendships", "Relationships", "Career & Business",
        "Beliefs & Identity", "Health & Mind",
    ]
    arcs = []
    for index in range(count):
        kind = "core" if index < len(core_titles) else "storyline"
        title = (
            core_titles[index]
            if kind == "core"
            else f"Storyline {index}"
        )
        arcs.append({
            "id": str(uuid.uuid4()),
            "slug": title.lower().replace(" ", "-").replace("&", ""),
            "title": title,
            "kind": kind,
            "sort_order": index,
            "moment_count": index,
            "last_moment_at": (
                datetime(2020, 1, 1, tzinfo=timezone.utc)
                + timedelta(days=index)
            ).isoformat(),
        })
    return arcs


def make_moments(count: int, eras: list[dict], arcs: list[dict]) -> list[dict]:
    moments = []
    long_body = (
        "I remember the long drive out to the property past Chirnside Park "
        "before the sun came up, the ute tray full of tools and the radio "
        "half tuned to the footy, and how the whole crew stopped for pies "
        "at the same roadhouse every single morning for three years. "
    ) * 8
    for index in range(count):
        moments.append({
            "id": str(uuid.uuid4()),
            "title": f"Moment {index}: the Wantirna house and Nikki",
            "body": long_body,
            "is_turning_point": index % 7 == 0,
            "date_text": f"around age {18 + index % 20}",
            "year_start": 1990 + index % 30,
            "year_end": None,
            "people": ["Nikki", "Pat", "Charles Morris"],
            "places": ["Wantirna", "Chirnside Park", "Mooroolbark"],
            "tags": ["house", "work"],
            "arcs": [arcs[index % len(arcs)]],
            "eras": [eras[index % len(eras)]],
            "updated_at": (
                datetime(2024, 1, 1, tzinfo=timezone.utc)
                + timedelta(minutes=index)
            ).isoformat(),
            "created_at": (
                datetime(2024, 1, 1, tzinfo=timezone.utc)
                + timedelta(minutes=index)
            ).isoformat(),
        })
    return moments


def make_transcript(turn_count: int = 6) -> list[dict]:
    speakers = ["assistant", "user"]
    texts = [
        "We've got ten minutes. What's on your mind today?",
        "I moved out of Chirnside Park around age 20 into a rental in Croydon.",
        "Go on.",
        "I finished my apprenticeship at Charles Morris around age 21 and then worked at Schneider Electric.",
        "Who else was there?",
        "Nikki helped me pack; her family later moved her into my Wantirna house.",
    ]
    return [
        {"i": index, "speaker": speakers[index % 2], "text": texts[index % len(texts)]}
        for index in range(turn_count)
    ]
