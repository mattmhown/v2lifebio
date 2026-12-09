"""Context engine for Life Bio v2.

Two jobs, both deterministic, zero live LLM calls:

1. build_suggested_topics() — 2D Era x Arc topic suggestions computed
   straight from get_bootstrap_payload().
2. build_dossier() — the strict <= 7,200-char tiered dossier packer.
   Whether the archive holds 55 or 5,000 moments, the output is bounded
   by character budgets, never by item counts alone.
"""

import re
from datetime import datetime, timedelta, timezone

from .config import settings

# Hard tier caps (chars). Total ceiling 7,200 (~1,800 tokens).
TIER1_CAP = 1800
TIER1_ERAS_CAP = 1450
TIER1_ARCS_CAP = 350
TIER2_CAP = 2600
TIER3_CAP = 1800
TIER4_CAP = 1000
TOTAL_CAP = TIER1_CAP + TIER2_CAP + TIER3_CAP + TIER4_CAP

TIER2_BODY_CAP = 600
TIER4_TURN_CAP = 200
TIER1_DESC_CAP = 90
UNCOMMITTED_WINDOW_DAYS = 14

STOPWORDS = frozenset("""
a about after all also an and any are as at be because been before being
between both but by can could did do does doing done down during each
few for from get got had has have having he her here hers him his how
i if in into is it its just like made make many me more most much my
no nor not now of off on once one only or other our out over own said
same she should so some such than that the their them then there these
they this those through to too under until up us use used very was we
well were what when where which while who whom why will with within
would year years yes yet you your
""".split())


def normalise_space(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def tokenize(query: str) -> list[str]:
    """Pre-cleaned deduplicated lowercase tokens for search_moments_hybrid.

    len >= 3, stopwords stripped, tsquery-unsafe characters removed.
    Unicode letters/digits are kept (mirrors SQL [[:alnum:]]) so names
    like 'Zoë' stay searchable; every tsquery operator is non-alnum.
    """
    seen: set[str] = set()
    tokens: list[str] = []
    for raw in (query or "").lower().split():
        token = re.sub(r"[\W_]", "", raw)
        if len(token) < 3 or token in STOPWORDS or token in seen:
            continue
        seen.add(token)
        tokens.append(token)
    return tokens


class _Tier:
    """Character-budget accumulator: stops the moment the next item
    would exceed the cap. The section header counts against the cap so
    the total dossier is mathematically bounded."""

    def __init__(self, cap: int, header: str = "") -> None:
        self.cap = cap
        self.header = header
        self.parts: list[str] = []
        self.used = len(header) + (1 if header else 0)

    def try_add(self, text: str) -> bool:
        cost = len(text) + (1 if self.parts else 0)
        if self.used + cost > self.cap:
            return False
        self.parts.append(text)
        self.used += cost
        return True

    def force_add(self, text: str) -> None:
        """Used only where the spec mandates inclusion (the life spine)."""
        cost = len(text) + (1 if self.parts else 0)
        if self.used + cost > self.cap:
            raise ValueError(
                f"Forced tier text exceeds {self.cap}-char cap"
            )
        self.parts.append(text)
        self.used += cost

    def text(self) -> str:
        if not self.parts:
            return ""
        body = "\n".join(self.parts)
        return f"{self.header}\n{body}" if self.header else body


def _era_line(era: dict) -> str:
    span = ""
    if era.get("start_year") or era.get("end_year"):
        # An open-ended era (start year, no end) runs to the present.
        end = era.get("end_year") or (
            "present" if era.get("start_year") else "?"
        )
        span = f"{era.get('start_year') or '?'}–{end} "
    title = era.get("title", "")
    description = normalise_space(era.get("description", ""))
    line = f"{span}{title}: {description[:TIER1_DESC_CAP]}".rstrip(": ").strip()
    return line


def _arc_titles(arcs: list[dict]) -> str:
    core = [
        arc["title"] for arc in arcs if arc.get("kind") == "core"
    ]
    storylines = [
        arc["title"] for arc in arcs if arc.get("kind") == "storyline"
    ]
    parts = []
    if core:
        parts.append("Core: " + ", ".join(core))
    if storylines:
        parts.append("Storylines: " + ", ".join(storylines))
    return " | ".join(parts)


def _moment_block(match: dict) -> str:
    header_bits = []
    if match.get("date_text"):
        header_bits.append(f"[{match['date_text']}]")
    if match.get("is_turning_point"):
        header_bits.append("TURNING POINT")
    arcs = [
        arc.get("title", "")
        for arc in match.get("arcs", [])
        if arc.get("title")
    ]
    if arcs:
        header_bits.append("Arcs: " + ", ".join(arcs))
    if match.get("people"):
        header_bits.append("People: " + ", ".join(match["people"]))
    if match.get("places"):
        header_bits.append("Places: " + ", ".join(match["places"]))

    lines = [match.get("title", "Untitled")]
    if header_bits:
        lines.append(" ".join(header_bits))
    body = normalise_space(match.get("body", ""))
    if body:
        lines.append(body[:TIER2_BODY_CAP])
    return "\n".join(lines)


def _one_liner(match: dict) -> str:
    arcs = [
        arc.get("title", "")
        for arc in match.get("arcs", [])
        if arc.get("title")
    ]
    context_bits = [
        arcs,
        list(match.get("people") or []),
        list(match.get("places") or []),
    ]
    context = "; ".join(
        ", ".join(bits) for bits in context_bits if bits
    )
    date_text = match.get("date_text") or ""
    title = match.get("title", "Untitled")
    prefix = f"[{date_text}] " if date_text else ""
    suffix = f" ({context})" if context else ""
    return f"{prefix}{title}{suffix}"


def build_life_spine(
    eras: list[dict],
    arcs: list[dict],
) -> str:
    """Tier 1: all 10 eras + active arc titles, <= 1,800 chars total
    (header included)."""
    header = "LIFE SPINE:"
    header_cost = len(header) + 1
    eras_tier = _Tier(TIER1_ERAS_CAP)
    for era in eras:
        line = _era_line(era)
        if eras_tier.try_add(line):
            continue
        # Shrink the description further rather than dropping a spine era.
        budget = (
            TIER1_ERAS_CAP
            - eras_tier.used
            - (1 if eras_tier.parts else 0)
            - (len(line) - TIER1_DESC_CAP)
        )
        if budget > 10:
            eras_tier.force_add(line[: len(line) - TIER1_DESC_CAP + budget])
        else:
            break

    # The newline joining the eras block to the arcs line is budgeted too.
    joiner_cost = 1 if eras_tier.parts else 0
    arcs_budget = min(
        TIER1_ARCS_CAP,
        TIER1_CAP - header_cost - eras_tier.used - joiner_cost,
    )
    arcs_tier = _Tier(max(arcs_budget, 0))
    arcs_line = _arc_titles(arcs)
    if arcs_line and arcs_budget > 1:
        if len(arcs_line) > arcs_budget:
            # Truncate rather than drop: core arc titles come first.
            arcs_line = arcs_line[: arcs_budget - 1].rstrip(" ,|") + "…"
        arcs_tier.try_add(arcs_line)

    return "\n".join(
        part
        for part in (header, eras_tier.text(), arcs_tier.text())
        if part
    )


def _glossary_hints(topic: str, tokens: list[str]) -> str:
    glossary = settings.canonical_glossary
    if not glossary:
        return ""
    topic_lower = (topic or "").lower()
    hints = []
    for key, value in glossary.items():
        key_lower = key.lower()
        relevant = (
            key_lower in topic_lower
            or any(token in key_lower.split() for token in tokens)
        )
        if relevant:
            hints.append(f"{key} = {value}")
    return "\n".join(hints[:6])


def _uncommitted_notes(sessions: list[dict]) -> list[str]:
    """Up to 2 unfiled (saved, not yet extracted) sessions from the last
    14 days: summary, or the 2 longest substantive user turns — never the
    first 2 greeting turns. Extracted sessions are excluded: their memories
    are already moments and reach the dossier through DEEP MATCHES."""
    cutoff = datetime.now(timezone.utc) - timedelta(
        days=UNCOMMITTED_WINDOW_DAYS
    )
    notes: list[str] = []

    def started_at(row: dict) -> datetime:
        value = row.get("started_at")
        if isinstance(value, datetime):
            return value if value.tzinfo else value.replace(
                tzinfo=timezone.utc
            )
        try:
            return datetime.fromisoformat(
                str(value).replace("Z", "+00:00")
            )
        except (TypeError, ValueError):
            return datetime.min.replace(tzinfo=timezone.utc)

    recent = [
        row for row in sessions
        if row.get("status") == "saved"
        and started_at(row) >= cutoff
    ]
    recent.sort(key=started_at, reverse=True)

    for row in recent[:2]:
        summary = normalise_space(row.get("summary") or "")
        if summary:
            notes.append(summary[:TIER4_TURN_CAP])
            continue

        turns = [
            turn for turn in (row.get("transcript") or [])
            if isinstance(turn, dict)
            and turn.get("speaker") == "user"
            and normalise_space(turn.get("text", ""))
        ]
        # Drop the first two greeting turns before ranking by length.
        substantive = sorted(
            turns[2:],
            key=lambda turn: len(turn.get("text", "")),
            reverse=True,
        )[:2]
        snippets = [
            normalise_space(turn["text"])[:TIER4_TURN_CAP]
            for turn in substantive
        ]
        if snippets:
            notes.append(" …/ ".join(snippets))

    return notes


def build_dossier(
    *,
    topic: str,
    eras: list[dict],
    arcs: list[dict],
    matches: list[dict],
    uncommitted_sessions: list[dict] | None = None,
    include_spine: bool = True,
) -> tuple[str, list[str]]:
    """Pack the fixed-budget dossier.

    Returns (dossier_text, recalled_moment_ids). Every tier stops as soon
    as the next item would exceed its cap; Tier 2 overflow spills into
    Tier 3. Total output can never exceed 7,200 chars.

    include_spine=False omits Tier 1 for the mid-call load_topic_context
    tool, whose caller already has the life spine in its instructions
    (plan 4.2 Path B: the tool returns Tiers 2-4).
    """
    tokens = tokenize(topic)
    recalled: list[str] = []

    sections: list[str] = []
    if include_spine:
        sections.append(build_life_spine(eras, arcs))

    tier2 = _Tier(TIER2_CAP, header="DEEP MATCHES:")
    tier3 = _Tier(
        TIER3_CAP,
        header="ALREADY RECORDED (do not re-ask):",
    )
    tier2_overflow: list[dict] = []

    for match in matches:
        if match.get("id") in recalled:
            continue
        # Tier 2 holds the top-ranked RUN of matches: once one does not
        # fit, every lower-ranked match spills to Tier 3 as well, so a
        # weaker match can never take a stronger one's place.
        if tier2_overflow:
            tier2_overflow.append(match)
            continue
        block = _moment_block(match)
        if tier2.try_add(block):
            recalled.append(match["id"])
        else:
            tier2_overflow.append(match)

    for match in tier2_overflow:
        line = _one_liner(match)
        if not tier3.try_add(line):
            break
        recalled.append(match["id"])

    if tier2.parts:
        sections.append(tier2.text())
    if tier3.parts:
        sections.append(tier3.text())

    # Reserve the section-join separators ("\n\n", 2 chars each) so the
    # joined dossier is bounded by TOTAL_CAP even when every tier fills
    # exactly to its cap.
    tier4 = _Tier(
        max(TIER4_CAP - 2 * len(sections), 200),
        header="NOTES:",
    )
    hints = _glossary_hints(topic, tokens)
    if hints:
        tier4.try_add("HINTS: " + hints)
    for note in _uncommitted_notes(uncommitted_sessions or []):
        # RECENT: told in a session that is not yet filed, so Rubi does
        # not ask him to tell it again (see the system prompt).
        if not tier4.try_add("RECENT (not yet filed): " + note):
            break
    if tier4.parts:
        sections.append(tier4.text())

    dossier = "\n\n".join(section for section in sections if section)
    # Hard ceiling (never an AssertionError -> HTTP 500 mid-call).
    return dossier[:TOTAL_CAP], recalled


# Spoken first questions for the suggestion cards, by core-arc slug. Rubi
# gets these (plus a third-person "about"), never the lobby's UI copy:
# each is one single-barrelled question she can ask out loud as it stands.
ARC_ASKS_IN_ERA = {
    "family": "Who was living under the same roof as you {when}?",
    "friendships": "Who were your mates {when}?",
    "relationships": "Was there anyone special in your life {when}?",
    "career": "What filled your weekdays {when}?",
    "beliefs": "What mattered most to you {when}?",
    "health": "How was your health {when}?",
}
ARC_ASKS = {
    "family": "Who in your family do you find yourself thinking about most?",
    "friendships": "Who's the friend you've known the longest?",
    "relationships": "Who was the first person you were properly serious "
                     "about?",
    "career": "What was the first job you were ever paid for?",
    "beliefs": "When did you first notice yourself seeing things "
               "differently from the people around you?",
    "health": "When did your health first really get in the way of "
              "something?",
}
MOMENT_ASK = "When you go back to that one, what's the first thing you see?"
CONTINUE_ASK = "Where does the story pick up from last time?"
ERA_STARTED_ASK = (
    "What's something from those years that still comes back to you?"
)


def _era_when(era: dict | None) -> str:
    """A spoken time phrase for an era: an age, which is how memory is
    filed, rather than a span of calendar years."""
    start = (era or {}).get("start_year")
    if not start:
        return "back then"
    age = start - settings.owner_birth_year
    if age <= 0:
        return "when you were small"
    return f"when you were about {age}"


def _arc_ask(arc: dict, era: dict | None = None) -> str:
    slug = arc.get("slug") or ""
    title = normalise_space(arc.get("title", ""))
    if era is not None:
        template = ARC_ASKS_IN_ERA.get(
            slug, f"What was going on with {title} {{when}}?"
        )
        return template.format(when=_era_when(era))
    return ARC_ASKS.get(slug, f"Where does {title} begin for you?")


def build_suggested_topics(bootstrap: dict) -> list[dict]:
    """Deterministic 2D Era x Arc suggestions (zero LLM cost).

    Deduplicates by target and returns the top 4-5 cards.
    """
    eras: list[dict] = sorted(
        bootstrap.get("eras", []),
        key=lambda era: (
            era.get("start_year") is None,
            era.get("start_year") or 0,
        ),
    )
    arcs: list[dict] = bootstrap.get("arcs", [])
    core_arcs = [
        arc for arc in arcs if arc.get("kind") == "core"
    ]
    matrix = {
        (cell["era_id"], cell["arc_id"]): cell["moment_count"]
        for cell in bootstrap.get("era_arc_matrix", [])
    }
    thin_stubs: list[dict] = bootstrap.get("thin_stubs", [])
    recent_sessions: list[dict] = bootstrap.get("recent_sessions", [])
    momentum: dict = bootstrap.get("recent_momentum") or {}
    era_by_id = {era["id"]: era for era in eras}
    arc_by_id = {arc["id"]: arc for arc in arcs}

    cards: list[dict] = []
    seen: set[tuple] = set()

    def add(
        kind: str,
        title: str,
        prompt: str,
        about: str,
        ask: str,
        **target,
    ) -> None:
        # title / prompt are lobby copy, addressed to the owner; about /
        # ask are for Rubi (prompts._suggestion_lines), in third person.
        key = (target.get("era_id"), target.get("arc_id"),
               target.get("moment_id"))
        if key in seen or not title:
            return
        seen.add(key)
        cards.append({
            "kind": kind,
            "title": title,
            "prompt": prompt,
            "about": about,
            "ask": ask,
            **target,
        })

    def era_span(era: dict) -> str:
        if era.get("start_year") and era.get("end_year"):
            return f" ({era['start_year']}–{era['end_year']})"
        if era.get("start_year"):
            return f" ({era['start_year']}–present)"
        return ""

    # 1. Unexplored Era (chronological): pending with 0 moments.
    for era in eras:
        if era.get("baseline_status") == "pending" \
                and not era.get("moment_count"):
            add(
                "era",
                f"Sketch {era['title']}{era_span(era)}",
                "Open a fresh session into a life chapter with nothing "
                "recorded yet.",
                f"{era['title']}{era_span(era)}, a chapter of his life "
                "with no memories recorded yet",
                f"Where were you living {_era_when(era)}?",
                era_id=era["id"],
            )
            break

    # 2. 2D Era x Arc blind spot: a baselined OR active era missing a
    #    whole core arc. A seeded era that is already baselined but holds
    #    no moments is the commonest blind spot of all on a fresh archive,
    #    so moment_count is deliberately not required here (plan 4.1.2).
    for era in eras:
        if era.get("baseline_status") not in ("pending", "baselined"):
            continue
        for arc in core_arcs:
            if not matrix.get((era["id"], arc["id"])):
                add(
                    "era_arc",
                    f"Explore {arc['title']} during {era['title']}",
                    "Fill a blind spot where a whole storyline is "
                    "missing from a chapter of your life.",
                    f"{arc['title']} during {era['title']}{era_span(era)}, "
                    "a storyline with nothing recorded in that chapter yet",
                    _arc_ask(arc, era),
                    era_id=era["id"],
                    arc_id=arc["id"],
                )
                break
        if len(cards) >= 2:
            break

    # 3. Thin stub follow-up.
    if thin_stubs:
        stub = min(
            thin_stubs,
            key=lambda row: len(row.get("body", "")),
        )
        add(
            "moment",
            f"Flesh out: {stub['title']}",
            "A recorded memory is still a stub — expand it with the "
            "scene around it.",
            f"the recorded memory \"{stub['title']}\", still only a few "
            "lines long",
            MOMENT_ASK,
            moment_id=stub["id"],
        )

    # 4. Lightest core arc (tie-broken by oldest last_moment_at).
    if core_arcs:
        lightest = min(
            core_arcs,
            key=lambda arc: (
                arc.get("moment_count", 0),
                arc.get("last_moment_at") or "",
            ),
        )
        add(
            "arc",
            f"Explore {lightest['title']}",
            "The quietest storyline in the archive so far.",
            f"{lightest['title']}, the quietest storyline in his record "
            "so far",
            _arc_ask(lightest),
            arc_id=lightest["id"],
        )

    # 5. Recent momentum: the era/arc the last committed session actually
    #    produced moments in (get_bootstrap_payload().recent_momentum).
    #    An open-ended session has no focus_* target but still leaves
    #    momentum behind, so the moment links are the honest source; the
    #    session's own focus is only the fallback.
    momentum_era_id = momentum.get("era_id")
    momentum_arc_id = momentum.get("arc_id")

    if not (momentum_era_id or momentum_arc_id):
        for session in sorted(
            recent_sessions,
            key=lambda row: str(row.get("ended_at") or ""),
            reverse=True,
        ):
            if session.get("status") != "committed":
                continue
            momentum_era_id = session.get("focus_era_id")
            momentum_arc_id = session.get("focus_arc_id")
            break

    era = era_by_id.get(momentum_era_id)
    arc = arc_by_id.get(momentum_arc_id)

    if arc:
        label = f"{arc['title']} in {era['title']}" if era else arc["title"]
        add(
            "continue",
            f"Continue: {label}",
            "Pick up the storyline from the last committed session.",
            f"{label}, where his last session left off",
            CONTINUE_ASK,
            era_id=era["id"] if era else None,
            arc_id=arc["id"],
        )
    elif era:
        add(
            "continue",
            f"Continue: {era['title']}",
            "Pick up the chapter from the last committed session.",
            f"{era['title']}, where his last session left off",
            CONTINUE_ASK,
            era_id=era["id"],
        )

    # Top up to at least 4 cards (plan 4.1: "return the top 4-5"). The
    # first two rules only ever fire once each, so a fresh archive would
    # otherwise show two; walk the remaining blind spots and chapters in
    # the same deterministic order.
    for era in eras:
        if len(cards) >= 4:
            break
        if era.get("baseline_status") == "skipped":
            continue
        for arc in core_arcs:
            if len(cards) >= 4:
                break
            if not matrix.get((era["id"], arc["id"])):
                add(
                    "era_arc",
                    f"Explore {arc['title']} during {era['title']}",
                    "Fill a blind spot where a whole storyline is "
                    "missing from a chapter of your life.",
                    f"{arc['title']} during {era['title']}{era_span(era)}, "
                    "a storyline with nothing recorded in that chapter yet",
                    _arc_ask(arc, era),
                    era_id=era["id"],
                    arc_id=arc["id"],
                )

    for era in eras:
        if len(cards) >= 4:
            break
        if era.get("baseline_status") == "skipped":
            continue
        if era.get("moment_count"):
            add(
                "era",
                f"Add to {era['title']}{era_span(era)}",
                "Another pass over a chapter that is already started.",
                f"{era['title']}{era_span(era)}, a chapter already "
                "started",
                ERA_STARTED_ASK,
                era_id=era["id"],
            )
        else:
            add(
                "era",
                f"Sketch {era['title']}{era_span(era)}",
                "Open a fresh session into a life chapter with nothing "
                "recorded yet.",
                f"{era['title']}{era_span(era)}, a chapter of his life "
                "with no memories recorded yet",
                f"Where were you living {_era_when(era)}?",
                era_id=era["id"],
            )

    return cards[:5]


def replay_turns_block(recent_turns: list[dict]) -> str:
    """Format the last 6-8 local turns for a reconnect continuation."""
    lines = []
    for turn in recent_turns:
        speaker = (
            settings.owner_name
            if turn.get("speaker") == "user"
            else "Rubi"
        )
        text = normalise_space(turn.get("text", ""))
        if text:
            marker = " (interrupted)" if turn.get("stopped_early") else ""
            lines.append(f"{speaker}:{marker} {text}")
    return "\n".join(lines)
