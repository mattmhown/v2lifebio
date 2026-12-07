"""Typed settings for the Life Bio v2 stateless backend.

Every value comes from .env. No CARTESIA_* variables, no hardcoded
CATEGORIES enum, no live-LLM cascade settings — v2's Live mode is
grok-voice-3.0 speech-to-speech driven from the browser.
"""

import json
import os
from dataclasses import dataclass

from dotenv import load_dotenv

load_dotenv()


def _int(name: str, default: int) -> int:
    return int(os.getenv(name, str(default)))


def _validate_turn_silence(
    min_ms: int,
    max_ms: int,
    prefix: str,
) -> None:
    if not (50 <= min_ms <= 10000):
        raise ValueError(
            f"{prefix}_MIN_TURN_SILENCE_MS must be between 50 and 10000"
        )
    if not (50 <= max_ms <= 10000):
        raise ValueError(
            f"{prefix}_MAX_TURN_SILENCE_MS must be between 50 and 10000"
        )
    if min_ms > max_ms:
        raise ValueError(
            f"{prefix}_MIN_TURN_SILENCE_MS ({min_ms}) must not exceed "
            f"{prefix}_MAX_TURN_SILENCE_MS ({max_ms})"
        )


_EFFORTS = {"low", "medium", "high"}


def _validate_effort(value: str, name: str) -> None:
    if value not in _EFFORTS:
        raise ValueError(f"{name} must be one of: low, medium, high")


@dataclass(frozen=True)
class Settings:
    # PostgREST origin and secret. Never the direct Postgres URL, and
    # never a key that is allowed to reach the browser.
    supabase_url: str = os.getenv("SUPABASE_URL", "")
    supabase_secret_key: str = os.getenv("SUPABASE_SECRET_KEY", "")

    # Validated with hmac.compare_digest on X-Life-Bio-Service.
    backend_secret: str = os.getenv("BACKEND_SHARED_SECRET", "")

    # xAI Grok Voice 3.0 — ephemeral client secrets only.
    xai_api_key: str = os.getenv("XAI_API_KEY", "")
    xai_realtime_model: str = os.getenv("XAI_REALTIME_MODEL", "grok-voice-3.0")
    xai_realtime_voice: str = os.getenv("XAI_REALTIME_VOICE", "eve")

    # AssemblyAI — Record-mode streaming STT + offline extraction gateway.
    aai_api_key: str = os.getenv("ASSEMBLYAI_API_KEY", "")
    aai_record_model: str = os.getenv(
        "AAI_RECORD_STT_MODEL",
        "assemblyai-stt-3-7-realtime",
    )
    aai_record_min_turn_silence_ms: int = _int(
        "AAI_RECORD_MIN_TURN_SILENCE_MS",
        1200,
    )
    aai_record_max_turn_silence_ms: int = _int(
        "AAI_RECORD_MAX_TURN_SILENCE_MS",
        2560,
    )
    aai_extraction_model: str = os.getenv(
        "AAI_EXTRACTION_MODEL",
        "kimi-k3.1-pro",
    )
    aai_extraction_reasoning_effort: str = os.getenv(
        "AAI_EXTRACTION_REASONING_EFFORT",
        "high",
    )

    extraction_max_tokens: int = _int("EXTRACTION_MAX_TOKENS", 16000)
    extraction_timeout_seconds: int = _int(
        "EXTRACTION_TIMEOUT_SECONDS",
        300,
    )

    # 10-minute sessions; v1 telemetry showed natural sessions median 8.73 min.
    max_session_seconds: int = _int("MAX_SESSION_SECONDS", 600)

    # Owner identity used in greetings, extraction POV, and year inference.
    owner_name: str = os.getenv("OWNER_NAME", "Matt")
    owner_birth_year: int = _int("OWNER_BIRTH_YEAR", 1988)
    narrative_pov: str = os.getenv("NARRATIVE_POV", "first_person")

    # Optional JSON map of canonical spellings and identity notes, e.g.
    # {"Chirnside Park": "suburb (often transcribed Churnside Park)", ...}
    canonical_glossary_json: str = os.getenv("CANONICAL_GLOSSARY_JSON", "")

    def __post_init__(self) -> None:
        _validate_turn_silence(
            self.aai_record_min_turn_silence_ms,
            self.aai_record_max_turn_silence_ms,
            "AAI_RECORD",
        )
        _validate_effort(
            self.aai_extraction_reasoning_effort,
            "AAI_EXTRACTION_REASONING_EFFORT",
        )

        if self.extraction_timeout_seconds < 30:
            raise ValueError(
                "EXTRACTION_TIMEOUT_SECONDS must be at least 30"
            )
        if self.narrative_pov not in {"first_person", "third_person"}:
            raise ValueError(
                "NARRATIVE_POV must be first_person or third_person"
            )
        if self.canonical_glossary_json.strip():
            try:
                parsed = json.loads(self.canonical_glossary_json)
            except json.JSONDecodeError as error:
                raise ValueError(
                    "CANONICAL_GLOSSARY_JSON must be valid JSON"
                ) from error
            if not isinstance(parsed, dict):
                raise ValueError(
                    "CANONICAL_GLOSSARY_JSON must be a JSON object"
                )

    @property
    def canonical_glossary(self) -> dict[str, str]:
        if not self.canonical_glossary_json.strip():
            return {}
        parsed = json.loads(self.canonical_glossary_json)
        return {
            str(key): str(value)
            for key, value in parsed.items()
        }


settings = Settings()
