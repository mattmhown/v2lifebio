"""xAI Grok Voice 3.0 — mints ephemeral client secrets.

The permanent API key stays on the droplet. The browser redeems the
secret via WebSocket subprotocol `xai-client-secret.<value>` directly
against wss://api.x.ai/v1/realtime — audio never touches this backend.
"""

import httpx

from .config import settings

CLIENT_SECRETS_URL = "https://api.x.ai/v1/realtime/client_secrets"


class XAI:
    def __init__(self) -> None:
        self.client = httpx.AsyncClient(timeout=httpx.Timeout(15.0))

    async def close(self) -> None:
        await self.client.aclose()

    def _require_key(self) -> None:
        if not settings.xai_api_key:
            raise RuntimeError("XAI_API_KEY is not configured")

    async def mint_client_secret(self, expires_seconds: int = 300) -> str:
        """Mint a short-lived browser secret for one realtime session.

        expires_seconds is the redemption window, not the duration of an
        already-open session. Secrets are never logged or persisted.
        """
        self._require_key()

        try:
            response = await self.client.post(
                CLIENT_SECRETS_URL,
                headers={
                    "Authorization": f"Bearer {settings.xai_api_key}",
                    "Content-Type": "application/json",
                },
                json={"expires_after": {"seconds": expires_seconds}},
            )
        except httpx.HTTPError as error:
            # Type name only — never URLs, headers, keys, or bodies.
            raise RuntimeError(
                f"xAI request failed: {type(error).__name__}"
            ) from error

        if response.is_error:
            # Status code only — never upstream bodies, headers, or keys.
            raise RuntimeError(f"xAI HTTP {response.status_code}")

        try:
            payload = response.json()
        except ValueError as error:
            raise RuntimeError(
                "xAI returned a non-JSON response"
            ) from error

        secret = payload.get("client_secret", payload)
        value = secret.get("value") if isinstance(secret, dict) else secret

        if not value:
            raise RuntimeError(
                "xAI did not return an ephemeral client secret"
            )

        return value


xai = XAI()
