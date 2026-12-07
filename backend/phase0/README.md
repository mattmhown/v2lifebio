# Phase 0 — Grok Voice 3.0 Validation Gate

Run this **before** trusting `js/grok-live.js`. No app code depends on it.

## Setup

```bash
export XAI_API_KEY=xai-...
python3 backend/phase0/mint_token.py        # prints a 300s ephemeral secret
```

Serve the harness anywhere (it talks directly to `api.x.ai`):

```bash
python3 -m http.server 8443 --directory backend/phase0
open http://localhost:8443/grok_voice_harness.html
```

## The five checks

| # | Check | How | PASS evidence |
|---|-------|-----|---------------|
| 1 | Team-level ZDR | xAI Console → Team settings → Data & Privacy | "Zero Data Retention: Enabled"; harness reminds you |
| 2 | `turn_detection` schema + 1.5s pause patience | Connect (default `{"type":"server_vad"}`), tick "test extended VAD fields" to probe undocumented OpenAI-style fields, run the pause test | `session.updated` with no `error` event; exactly **1** committed user turn for the scripted sentence |
| 3 | Australian proper nouns | Say all eight nouns; tick each transcribed correctly. Try with and without the `keyterms` toggle | 8/8 correct; note whether keyterms were required |
| 4 | Rubi prompt discipline | Judge Rubi's turns: zero flattery clichés, max one single-barrelled question per turn | Pass/fail judgement recorded in downloaded report |
| 5 | iOS Safari 24 kHz vs 48 kHz | Toggle "input at 48 kHz", reconnect, compare clarity on-device | Subjective pass; downloaded report records both runs |

## Output

Press **Download event log** to save `phase0-grok-voice-report.json` — it contains every
raw event (so the exact accepted schema and event names are captured, never guessed),
your noun scores, and both audio-rate runs.

## Go / No-Go

- **Checks 1–4 pass** → proceed with the xAI Live driver (`js/grok-live.js`).
- **Check 2 or 3 fails** → Phase 4's Live driver swaps to AssemblyAI STT +
  streaming LLM→TTS; Phases 1–5 otherwise execute identically.

Findings captured from xAI docs at build time (to be confirmed empirically here):

- Endpoint `wss://api.x.ai/v1/realtime?model=grok-voice-3.0`; browser auth via
  subprotocol `xai-client-secret.<ephemeral token>` minted at
  `POST /v1/realtime/client_secrets` with `{"expires_after":{"seconds":300}}`.
- `session.update` accepts `turn_detection: {"type":"server_vad"}` plus optional
  `idle_timeout_ms`; **no** OpenAI-style `silence_duration_ms`/`prefix_padding_ms`
  are documented — the harness probes them and logs the server's verdict.
- `conversation.item.input_audio_transcription.updated` carries **cumulative**
  snapshots; `response.output_audio_transcript.delta`/`.done` carry Rubi captions.
- `audio.input.transcription.keyterms` (≤100 terms) biases STT toward
  `Mooroolbark`, `Chirnside Park`, `HMAS Cerberus`, etc.
- Input audio may be JSON base64 (`input_audio_buffer.append`) or raw PCM16 binary
  frames (`audio.input.transport: "binary"`); output audio is strict to its
  configured transport.
