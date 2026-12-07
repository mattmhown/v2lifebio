"""Phase 0 harness: mint one xAI ephemeral client secret for grok-voice-3.0.

Run on any machine with the permanent API key; the secret it prints is the
only thing you paste into grok_voice_harness.html. The key itself never
touches the browser.

    export XAI_API_KEY=xai-...
    python3 mint_token.py            # 300s redemption window (default)
    python3 mint_token.py 600        # custom expiry seconds
"""

import json
import os
import sys
import urllib.error
import urllib.request

CLIENT_SECRETS_URL = "https://api.x.ai/v1/realtime/client_secrets"


def mint_client_secret(api_key: str, expires_seconds: int = 300) -> str:
    request = urllib.request.Request(
        CLIENT_SECRETS_URL,
        data=json.dumps(
            {"expires_after": {"seconds": expires_seconds}}
        ).encode(),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode())
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")[:400]
        raise SystemExit(
            f"xAI client_secrets returned HTTP {error.code}: {detail}"
        ) from error
    except urllib.error.URLError as error:
        raise SystemExit(
            f"xAI request failed: {error.reason}"
        ) from error

    secret = payload.get("client_secret", payload)
    value = secret.get("value") if isinstance(secret, dict) else secret

    if not value:
        raise SystemExit(
            f"Unexpected client_secrets response shape: "
            f"{list(payload.keys())}"
        )

    return value


if __name__ == "__main__":
    api_key = os.environ.get("XAI_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("Set XAI_API_KEY in the environment first.")

    expires = int(sys.argv[1]) if len(sys.argv) > 1 else 300
    token = mint_client_secret(api_key, expires)

    print("Paste this into the harness page (expires in "
          f"{expires}s):")
    print()
    print(token)
