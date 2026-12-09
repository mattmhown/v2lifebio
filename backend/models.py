"""Strict Pydantic v2 schemas for the Life Bio v2 API (extra="forbid")."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

Mode = Literal["live", "record"]
BaselineStatus = Literal["pending", "baselined", "skipped"]
ArcKind = Literal["core", "storyline"]


def validate_required_text(value: str, label: str) -> None:
    if not value.strip():
        raise ValueError(f"{label} must not be empty")


def validate_year_order(
    start_year: int | None,
    end_year: int | None,
) -> None:
    if (
        start_year is not None
        and end_year is not None
        and start_year > end_year
    ):
        raise ValueError("Start year must not exceed end year")


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ================================================== sessions

class TranscriptTurn(InputModel):
    speaker: Literal["user", "assistant"]
    text: str
    stopped_early: bool = False


class PrepareLiveRequest(InputModel):
    topic_directive: str = ""
    era_id: UUID | None = None
    arc_id: UUID | None = None
    moment_id: UUID | None = None
    open_ended: bool = False

    @model_validator(mode="after")
    def validate_values(self):
        if self.open_ended and (
            self.topic_directive.strip()
            or self.era_id
            or self.arc_id
            or self.moment_id
        ):
            raise ValueError(
                "open_ended sessions cannot also carry a topic target"
            )
        return self


class ReconnectLiveRequest(InputModel):
    session_id: UUID
    topic_directive: str = ""
    era_id: UUID | None = None
    arc_id: UUID | None = None
    # The same soft target the session started with, so a reconnect
    # rebuilds the same dossier instead of a blank one.
    moment_id: UUID | None = None
    recalled_moment_ids: list[UUID] = Field(default_factory=list)
    recent_turns: list[TranscriptTurn] = Field(
        default_factory=list,
        max_length=12,
    )


class DossierRequest(InputModel):
    topic: str
    era_id: UUID | None = None
    arc_id: UUID | None = None
    # Rubi only ever sees era/arc TITLES (the LIFE SPINE block), so the
    # tool sends titles and the backend resolves them to ids.
    era_title: str | None = None
    arc_title: str | None = None

    @field_validator("topic")
    @classmethod
    def topic_must_not_be_blank(cls, value: str) -> str:
        validate_required_text(value, "topic")
        return value


class PrepareRecordRequest(InputModel):
    # Record mode never builds a dossier; the target is echoed back so the
    # client can carry it to /finish as the session's soft focus.
    topic_directive: str = ""
    era_id: UUID | None = None
    arc_id: UUID | None = None
    moment_id: UUID | None = None


class FinishRequest(InputModel):
    session_id: UUID
    mode: Mode
    topic_directive: str = ""
    # Soft references: NO validation against live rows — a deleted era,
    # arc, or moment must never block saving the raw transcript.
    focus_era_id: UUID | None = None
    focus_arc_id: UUID | None = None
    focus_moment_id: UUID | None = None
    started_at: datetime
    ended_at: datetime
    transcript: list[TranscriptTurn]
    recalled_moment_ids: list[UUID] = Field(default_factory=list)

    @model_validator(mode="after")
    def clamp_timestamps(self):
        # Durability first: a device clock jump must never make every
        # Finish retry fail. Clamp rather than reject.
        if self.ended_at < self.started_at:
            self.ended_at = self.started_at
        return self


class SessionPatch(InputModel):
    summary: str | None = None
    transcript: list[TranscriptTurn] | None = None


# ================================================== moments

class Anchor(InputModel):
    # The STORED anchor. session_id is stamped server-side during
    # sanitisation and round-trips through the Proofing Studio, so it is
    # accepted here but is never part of the extractor's schema (see
    # DraftAnchor): the model cannot know the session id, and a guessed
    # value must never fail a whole session's extraction.
    session_id: UUID | None = None
    turn: int = Field(ge=0)
    quote: str

    @field_validator("quote")
    @classmethod
    def quote_must_not_be_blank(cls, value: str) -> str:
        validate_required_text(value, "quote")
        return value


class EraProposal(InputModel):
    # Required nullable fields produce a conservative structured-output
    # schema for the extraction provider.
    temp_id: str
    title: str
    start_year: int | None
    end_year: int | None
    description: str | None

    @model_validator(mode="after")
    def validate_values(self):
        validate_required_text(self.temp_id, "temp_id")
        validate_required_text(self.title, "title")
        validate_year_order(self.start_year, self.end_year)
        return self


class ExtractedMoment(InputModel):
    title: str
    body: str
    is_turning_point: bool = False
    # Everything below is required-nullable on purpose: see DraftMoment.
    date_text: str | None
    year_start: int | None
    year_end: int | None
    era_refs: list[str]
    arc_refs: list[str]
    people: list[str]
    places: list[str]
    tags: list[str]
    anchors: list[Anchor]

    @model_validator(mode="after")
    def validate_values(self):
        validate_required_text(self.title, "title")
        validate_required_text(self.body, "body")
        validate_year_order(self.year_start, self.year_end)
        return self


class Extraction(InputModel):
    summary: str
    era_proposals: list[EraProposal]
    moments: list[ExtractedMoment]
    baseline_era_refs: list[str]

    @model_validator(mode="after")
    def validate_unique_proposal_ids(self):
        proposal_ids = [
            proposal.temp_id.strip()
            for proposal in self.era_proposals
        ]

        if len(proposal_ids) != len(set(proposal_ids)):
            raise ValueError(
                "Era proposal temp_id values must be unique"
            )

        return self


# ===================================== extractor-facing draft schema
#
# What the offline extractor is asked for, and nothing else. The gateway
# is called with strict: True, which requires EVERY property to be
# required and additionalProperties false — a property with a default
# (is_turning_point) or an optional one (Anchor.session_id) breaks that
# contract, so the draft models below carry no defaults and no session_id.
#
# Unlike the API input models these TOLERATE unknown keys: an LLM that
# invents one extra field must not cost a whole 10-minute session its
# extraction. The draft is converted to the stored Extraction once
# validated.

class DraftModel(BaseModel):
    # The SCHEMA says additionalProperties: false, which strict mode
    # requires; the PARSER ignores extras, so a stray invented key is
    # dropped instead of failing the extraction.
    model_config = ConfigDict(
        extra="ignore",
        json_schema_extra={"additionalProperties": False},
    )


class DraftAnchor(DraftModel):
    turn: int = Field(ge=0)
    quote: str

    @field_validator("quote")
    @classmethod
    def quote_must_not_be_blank(cls, value: str) -> str:
        validate_required_text(value, "quote")
        return value


class DraftEraProposal(DraftModel):
    temp_id: str
    title: str
    start_year: int | None
    end_year: int | None
    description: str | None

    @model_validator(mode="after")
    def validate_values(self):
        validate_required_text(self.temp_id, "temp_id")
        validate_required_text(self.title, "title")
        validate_year_order(self.start_year, self.end_year)
        return self


class DraftMoment(DraftModel):
    title: str
    body: str
    is_turning_point: bool
    date_text: str | None
    year_start: int | None
    year_end: int | None
    era_refs: list[str]
    arc_refs: list[str]
    people: list[str]
    places: list[str]
    tags: list[str]
    anchors: list[DraftAnchor]

    @model_validator(mode="after")
    def validate_values(self):
        validate_required_text(self.title, "title")
        validate_required_text(self.body, "body")
        validate_year_order(self.year_start, self.year_end)
        return self


class DraftExtraction(DraftModel):
    summary: str
    era_proposals: list[DraftEraProposal]
    moments: list[DraftMoment]
    baseline_era_refs: list[str]

    def as_extraction(self) -> "Extraction":
        """The stored shape, which carries anchors' session_id."""
        return Extraction.model_validate(self.model_dump())


def extraction_json_schema() -> dict:
    """The schema handed to the extraction gateway with strict: True."""
    return DraftExtraction.model_json_schema()


class MomentPatch(InputModel):
    title: str | None = None
    body: str | None = None
    is_turning_point: bool | None = None
    date_text: str | None = None
    year_start: int | None = None
    year_end: int | None = None
    people: list[str] | None = None
    places: list[str] | None = None
    tags: list[str] | None = None
    era_ids: list[UUID] | None = None
    arc_ids: list[UUID] | None = None

    @model_validator(mode="after")
    def validate_values(self):
        if self.title is not None:
            validate_required_text(self.title, "title")
        if self.body is not None:
            validate_required_text(self.body, "body")
        validate_year_order(self.year_start, self.year_end)
        return self


# ================================================== eras & arcs

class EraCreate(InputModel):
    title: str
    start_year: int | None = None
    end_year: int | None = None
    description: str | None = None
    baseline_status: BaselineStatus = "pending"

    @model_validator(mode="after")
    def validate_values(self):
        validate_required_text(self.title, "title")
        validate_year_order(self.start_year, self.end_year)
        return self


class EraPatch(InputModel):
    title: str | None = None
    start_year: int | None = None
    end_year: int | None = None
    description: str | None = None
    baseline_status: BaselineStatus | None = None

    @model_validator(mode="after")
    def validate_values(self):
        if self.title is not None:
            validate_required_text(self.title, "title")
        validate_year_order(self.start_year, self.end_year)
        return self


class BaselineRequest(InputModel):
    status: BaselineStatus


class ArcCreate(InputModel):
    title: str
    kind: ArcKind = "storyline"
    description: str = ""
    start_year: int | None = None
    end_year: int | None = None
    slug: str | None = None
    sort_order: int = 100

    @model_validator(mode="after")
    def validate_values(self):
        validate_required_text(self.title, "title")
        validate_year_order(self.start_year, self.end_year)
        return self


class ArcPatch(InputModel):
    title: str | None = None
    description: str | None = None
    start_year: int | None = None
    end_year: int | None = None
    sort_order: int | None = None

    @model_validator(mode="after")
    def validate_values(self):
        if self.title is not None:
            validate_required_text(self.title, "title")
        validate_year_order(self.start_year, self.end_year)
        return self
