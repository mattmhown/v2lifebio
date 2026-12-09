"""Extraction sanitisation shared by the API and the reseed CLI.

Filters era/arc refs against the LIVE taxonomy and verifies every
anchor quote (whitespace-normalised, case-insensitive) against the
cited raw `user` turn, stamping session_id onto each surviving anchor.

Dropping an anchor is never silent: sanitise_extraction returns an
AnchorReport the caller must surface, because a lost quote is lost
provenance (invariant 5).
"""

import re
from dataclasses import dataclass, field
from uuid import UUID


def normalise_space(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def quote_matches(quote: str, source: str) -> bool:
    """The one provenance rule, shared by the backend and the UI:
    whitespace-normalised, case-insensitive substring of the cited turn."""
    cleaned = normalise_space(quote)
    if not cleaned:
        return False
    return cleaned.lower() in normalise_space(source).lower()


@dataclass
class AnchorReport:
    produced: int = 0
    kept: int = 0
    dropped: list[dict] = field(default_factory=list)

    @property
    def dropped_count(self) -> int:
        return len(self.dropped)

    @property
    def moments_without_anchors(self) -> list[str]:
        return [
            entry["moment_title"]
            for entry in self.dropped
            if entry.get("left_moment_bare")
        ]

    def as_dict(self) -> dict:
        return {
            "produced": self.produced,
            "kept": self.kept,
            "dropped": self.dropped,
        }


def sanitise_extraction(extraction, session, eras, arcs) -> tuple:
    """Returns (extraction, AnchorReport)."""
    owner_turns = {
        turn["i"]: turn["text"]
        for turn in session["transcript"]
        if turn["speaker"] == "user"
    }

    valid_era_ids = {era["id"] for era in eras}
    proposal_ids = {
        proposal.temp_id for proposal in extraction.era_proposals
    }
    valid_era_refs = valid_era_ids | proposal_ids
    valid_arc_ids = {arc["id"] for arc in arcs}

    report = AnchorReport()

    for moment in extraction.moments:
        moment.era_refs = [
            ref for ref in moment.era_refs if ref in valid_era_refs
        ]
        moment.arc_refs = [
            ref for ref in moment.arc_refs if ref in valid_arc_ids
        ]

        valid_anchors = []
        dropped_here = []

        for anchor in moment.anchors:
            report.produced += 1
            source = owner_turns.get(anchor.turn)

            if source is not None and quote_matches(anchor.quote, source):
                anchor.session_id = UUID(str(session["id"]))
                valid_anchors.append(anchor)
                report.kept += 1
                continue

            dropped_here.append({
                "moment_title": moment.title,
                "turn": anchor.turn,
                "quote": anchor.quote,
                "reason": (
                    "no such owner turn"
                    if source is None
                    else "quote is not in that turn"
                ),
            })

        moment.anchors = valid_anchors

        for entry in dropped_here:
            entry["left_moment_bare"] = not valid_anchors
            report.dropped.append(entry)

    # A baseline ref may name an approved era proposal (temp_id), which
    # commit_extraction resolves to the era it creates.
    extraction.baseline_era_refs = [
        ref
        for ref in extraction.baseline_era_refs
        if ref in valid_era_refs
    ]

    return extraction, report
