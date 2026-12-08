"""AssemblyAI client — v2 Record mode + offline extraction.

Server-side only. Mints a product-restricted temporary browser token
for streaming STT (Record mode connects directly to AssemblyAI with
it), and calls the LLM Gateway for post-session extraction. The v1
Live cascade `chat()` is gone: v2 Live is grok-voice-3.0
speech-to-speech from the browser.

The LLM Gateway may answer with an OpenAI-style {"choices": [...]} body
or a flat single choice (top-level finish_reason and message).
_llm_envelope normalises both shapes before callers read choices[0].
"""

import json
from typing import Any

import httpx

from .config import settings

TOKEN_URL = "https://token.assemblyai.com/v1/token"
GATEWAY_URL = (
    "https://llm-gateway.assemblyai.com/v1/chat/completions"
)

SESSION_CAP_HEADROOM_SECONDS = 120

TOKEN_PRODUCTS = {
    "streaming",
    "speech_to_speech",
    "sync",
    "dictation",
    "tts",
    "llm_gateway",
}


class AssemblyAI:
    def __init__(self) -> None:
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(90.0))

    async def close(self) -> None:
        await self.client.aclose()

    def _require_key(self) -> None:
        if not settings.aai_api_key:
            raise RuntimeError("ASSEMBLYAI_API_KEY is not configured")

    async def _request(
        self,
        method: str,
        url: str,
        **kwargs: Any,
    ) -> dict:
        self._require_key()

        headers = dict(kwargs.pop("headers", {}))
        headers["Authorization"] = settings.aai_api_key

        try:
            response = await self.client.request(
                method,
                url,
                headers=headers,
                **kwargs,
            )
        except httpx.HTTPError as error:
            # Transport failures (timeouts, resets) must surface as handled
            # RuntimeErrors, never as unhandled plain-text 500s. Type name
            # only — never URLs, headers, or bodies.
            raise RuntimeError(
                f"AssemblyAI request failed: {type(error).__name__}"
            ) from error

        if response.is_error:
            # Status code only — never upstream bodies, headers, or keys.
            raise RuntimeError(
                f"AssemblyAI HTTP {response.status_code}"
            )

        if not response.content:
            return {}

        try:
            payload = response.json()
        except ValueError as error:
            raise RuntimeError(
                "AssemblyAI returned a non-JSON response"
            ) from error

        if not isinstance(payload, dict):
            raise RuntimeError(
                "AssemblyAI returned an unexpected response envelope"
            )

        return payload

    def _llm_envelope(self, result: dict) -> dict:
        """Normalise LLM Gateway responses to a choices envelope."""
        if result.get("error"):
            error = result["error"]
            detail = (
                error.get("message")
                if isinstance(error, dict)
                else str(error)
            )
            raise RuntimeError(
                f"LLM Gateway error: {str(detail)[:400]}"
            )

        choices = result.get("choices")
        if isinstance(choices, list) and choices:
            return result

        if isinstance(result.get("message"), dict):
            return {"choices": [result]}

        raise RuntimeError(
            "LLM Gateway response contained no choices"
        )

    async def mint_token(
        self,
        product: str = "streaming",
        expires_in_seconds: int = 120,
    ) -> str:
        """Mint a short-lived browser token restricted to one product.

        Record mode uses the "streaming" product; the browser connects
        directly to wss://streaming.assemblyai.com/v3/ws?token=<value>.
        Tokens are never logged or persisted.
        """
        if product not in TOKEN_PRODUCTS:
            raise ValueError("Unknown AssemblyAI token product")

        result = await self._request(
            "POST",
            TOKEN_URL,
            json={
                "product": product,
                "expires_in_seconds": expires_in_seconds,
                # Headroom over the client's countdown, which starts only
                # after setup and pauses while the app is backgrounded:
                # the app must always end the session, never the provider.
                "max_session_duration_seconds": (
                    settings.max_session_seconds + SESSION_CAP_HEADROOM_SECONDS
                ),
                "access": {
                    name: {"enabled": False}
                    for name in TOKEN_PRODUCTS
                    if name != product
                },
            },
        )

        token = result.get("token")
        if not token:
            raise RuntimeError(
                "AssemblyAI did not return a temporary token"
            )

        return token

    async def extract(
        self,
        schema: dict,
        messages: list[dict],
    ) -> dict:
        result = self._llm_envelope(
            await self._request(
                "POST",
                GATEWAY_URL,
                json={
                    "model": settings.aai_extraction_model,
                    "messages": messages,
                    "reasoning_effort": (
                        settings.aai_extraction_reasoning_effort
                    ),
                    "response_format": {
                        "type": "json_schema",
                        "json_schema": {
                            "name": "life_bio_extraction",
                            "schema": schema,
                            "strict": True,
                        },
                    },
                    "post_processing_steps": [
                        {"type": "json-repair"}
                    ],
                    "max_tokens": settings.extraction_max_tokens,
                },
                timeout=httpx.Timeout(
                    connect=10.0,
                    read=float(settings.extraction_timeout_seconds),
                    write=30.0,
                    pool=10.0,
                ),
            )
        )

        choice = result["choices"][0]
        if not isinstance(choice, dict):
            raise RuntimeError(
                "Extraction response contained an invalid choice"
            )

        finish_reason = choice.get("finish_reason")
        if finish_reason in {
            "length",
            "max_tokens",
            "content_filter",
        }:
            raise RuntimeError(
                f"Extraction ended with finish_reason={finish_reason!r}; "
                f"usage={result.get('usage')}"
            )

        message = choice.get("message")
        if not isinstance(message, dict):
            raise RuntimeError(
                "Extraction response contained no message"
            )

        if message.get("refusal"):
            raise RuntimeError(
                "The extraction model refused to produce an archive draft"
            )

        content = message.get("content")

        if isinstance(content, list):
            content = "".join(
                part.get("text", "")
                for part in content
                if isinstance(part, dict)
            )

        if not isinstance(content, str) or not content.strip():
            raise RuntimeError(
                "Extraction response contained empty content"
            )

        try:
            payload = json.loads(content)
        except json.JSONDecodeError as error:
            raise RuntimeError(
                "Extraction content was not valid JSON"
            ) from error

        if not isinstance(payload, dict):
            raise RuntimeError(
                "Extraction JSON was not an object"
            )

        return payload


aai = AssemblyAI()
