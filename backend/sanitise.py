"""Extraction sanitisation shared by the API and the reseed CLI.

Filters era/arc refs against the LIVE taxonomy and verifies every
anchor quote (whitespace-normalised, case-insensitive) against the
cited raw `user` turn, stamping session_id onto each surviving anchor.
"""

import re
from uuid import UUID


def normalise_space(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def sanitise_extraction(extraction, session, eras, arcs):
    owner_turns = {
        turn["i"]: turn["text"]
        for turn in session["transcript"]
        if turn["speaker"] == "user"
    }

    valid_era_ids = {era["id"] for era in eras}
    valid_era_refs = valid_era_ids | {
        proposal.temp_id for proposal in extraction.era_proposals
    }
    valid_arc_ids = {arc["id"] for arc in arcs}

    for moment in extraction.moments:
        moment.era_refs = [
            ref for ref in moment.era_refs if ref in valid_era_refs
        ]
        moment.arc_refs = [
            ref for ref in moment.arc_refs if ref in valid_arc_ids
        ]

        valid_anchors = []
        for anchor in moment.anchors:
            source = owner_turns.get(anchor.turn)
            if source is None:
                continue

            quote = normalise_space(anchor.quote)
            source_text = normalise_space(source)

            if quote and quote.lower() in source_text.lower():
                anchor.session_id = UUID(str(session["id"]))
                valid_anchors.append(anchor)

        moment.anchors = valid_anchors

    extraction.baseline_era_refs = [
        ref
        for ref in extraction.baseline_era_refs
        if ref in valid_era_ids
    ]

    return extraction
