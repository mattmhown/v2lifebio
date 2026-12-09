#!/usr/bin/env python3
"""Grok Voice live check, run on the droplet. Writes nothing to the archive.

It does what the app does for a Family session, with spoken test lines
instead of a microphone, and records every event Grok sends:

  1. prepare-live from your backend (real token, instructions, dossier)
  2. the same session.update the app sends, then Rubi's greeting
  3. you ask "Can you tell me my father and mother's name?" (spoken)
     - answers any load_topic_context call through your backend
  4. barge-in: you speak while Rubi is answering
  5. input_audio_buffer.commit with server VAD on
  6. transcription model grok-transcribe, then the question again

Output: a summary here, and every event in /root/grok_live_check.json.
"""

import asyncio
import base64
import json
import os
import time

import httpx
import websockets
from dotenv import dotenv_values

ENV_PATH = os.environ.get("LIFE_BIO_ENV", "/root/life-bio/backend/.env")
BACKEND = os.environ.get("LIFE_BIO_BACKEND", "http://127.0.0.1:8787")
XAI_HTTP = os.environ.get("XAI_HTTP", "https://api.x.ai")
XAI_WS = os.environ.get("XAI_WS", "wss://api.x.ai/v1/realtime")
OUT = os.environ.get("GROK_CHECK_OUT", "/root/grok_live_check.json")
FAMILY_ARC = "a2c00000-0000-4000-8000-000000000001"
RATE = 24000
CHUNK = RATE * 2 // 10  # 100 ms of PCM16 mono

QUESTION = "Can you tell me my father and mother's name?"
CUT_IN = "Sorry to cut in, can I ask you something else?"

env = dotenv_values(ENV_PATH)
SECRET = (env.get("BACKEND_SHARED_SECRET") or "").strip()
XAI_KEY = (env.get("XAI_API_KEY") or "").strip()


class Session:
    def __init__(self, ws):
        self.ws = ws
        self.t0 = time.monotonic()
        self.events: list[dict] = []
        self.sent: list[dict] = []

    def ms(self) -> int:
        return round((time.monotonic() - self.t0) * 1000)

    async def send(self, event: dict) -> None:
        await self.ws.send(json.dumps(event))
        if event.get("type") != "input_audio_buffer.append":
            self.sent.append({"t": self.ms(), **compact(event)})

    async def reader(self) -> None:
        try:
            async for raw in self.ws:
                if isinstance(raw, bytes):
                    self.events.append({"t": self.ms(), "type": "<binary>", "bytes": len(raw)})
                    continue
                event = json.loads(raw)
                self.events.append({"t": self.ms(), **compact(event)})
        except websockets.ConnectionClosed as closed:
            self.events.append({"t": self.ms(), "type": "<closed>",
                                "code": closed.code, "reason": str(closed.reason)[:200]})

    async def wait(self, test, start: int, timeout: float):
        """First event after index `start` that passes `test`, or None."""
        deadline = time.monotonic() + timeout
        index = start
        while time.monotonic() < deadline:
            while index < len(self.events):
                event = self.events[index]
                index += 1
                if test(event):
                    return event
            await asyncio.sleep(0.02)
        return None

    async def speak(self, pcm: bytes, silence_s: float = 1.5) -> None:
        """Stream audio in real time, like the mic, then silence."""
        audio = pcm + b"\x00\x00" * int(RATE * silence_s)
        for offset in range(0, len(audio), CHUNK):
            await self.send({
                "type": "input_audio_buffer.append",
                "audio": base64.b64encode(audio[offset:offset + CHUNK]).decode(),
            })
            await asyncio.sleep(0.1)


def compact(event: dict) -> dict:
    """Drop audio payloads and long text so the log stays readable."""
    out = {}
    for key, value in event.items():
        if key in ("delta", "audio") and event.get("type", "").endswith(("audio.delta", "append")):
            out["audio_bytes"] = len(value or "") * 3 // 4
        elif key == "session" and isinstance(value, dict):
            session = dict(value)
            if "instructions" in session:
                session["instructions"] = f"<{len(session['instructions'] or '')} chars>"
            if "tools" in session:
                session["tools"] = [t.get("name", t.get("type")) for t in session["tools"] or []]
            out[key] = session
        elif isinstance(value, str) and len(value) > 400:
            out[key] = value[:400] + "..."
        else:
            out[key] = value
    return out


def session_config(prep: dict, transcription_model: str | None = None) -> dict:
    """The session.update the app sends (frontend/js/grok-live.js)."""
    keyterms = [str(t).strip() for t in prep.get("keyterms") or [] if str(t).strip()]
    transcription = {"keyterms": keyterms} if keyterms else {}
    if transcription_model:
        transcription["model"] = transcription_model
    return {
        "type": "session.update",
        "session": {
            "instructions": prep["instructions"],
            "voice": prep["voice"],
            "turn_detection": {"type": "server_vad"},
            "tools": prep.get("tools") or [],
            "audio": {
                "input": {"format": {"type": "audio/pcm", "rate": RATE},
                          "transcription": transcription},
                "output": {"format": {"type": "audio/pcm", "rate": RATE}},
            },
        },
    }


async def tts(client: httpx.AsyncClient, text: str) -> bytes:
    response = await client.post(
        f"{XAI_HTTP}/v1/tts",
        headers={"Authorization": f"Bearer {XAI_KEY}"},
        json={"text": text, "voice_id": "rex", "language": "en",
              "output_format": {"codec": "pcm", "sample_rate": RATE}},
        timeout=60,
    )
    response.raise_for_status()
    return response.content


async def settle(s: Session, client: httpx.AsyncClient, start: int, notes: dict,
                 timeout: float = 45, quiet: float = 1.5) -> None:
    """Wait until every response since `start` is done and Grok is quiet,
    answering load_topic_context calls through the backend as the app does."""
    answered: set = set()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        await asyncio.sleep(0.1)
        window = s.events[start:]
        if any(e["type"] == "<closed>" for e in window):
            notes.setdefault("problems", []).append("socket closed")
            return
        done_ids = {(e.get("response") or {}).get("id") for e in window
                    if e["type"] == "response.done"}
        created_ids = {(e.get("response") or {}).get("id") for e in window
                       if e["type"] == "response.created"}
        calls = [e for e in window if e["type"] == "response.function_call_arguments.done"
                 and e.get("call_id") not in answered]
        for call in calls:
            if call.get("response_id") not in done_ids:
                continue  # answer once that response has finished
            answered.add(call.get("call_id"))
            try:
                args = json.loads(call.get("arguments") or "{}")
            except ValueError:
                args = {}
            body = {"topic": args.get("topic") or "",
                    "era_title": args.get("era_title"), "arc_title": args.get("arc_title")}
            reply = await client.post(f"{BACKEND}/v1/archive/dossier", json=body,
                                      headers={"X-Life-Bio-Service": SECRET}, timeout=10)
            text = reply.json().get("dossier_text", "") if reply.status_code == 200 else ""
            notes.setdefault("tool_calls", []).append({
                "t": call["t"], "name": call.get("name"), "args": args,
                "backend_status": reply.status_code, "dossier_chars": len(text),
                "dossier_has_greg": "Greg" in text, "dossier_has_marie": "Marie" in text,
                "dossier_head": text[:300]})
            await s.send({"type": "conversation.item.create", "item": {
                "type": "function_call_output", "call_id": call.get("call_id"),
                "output": text or "(nothing came back)"}})
            await s.send({"type": "response.create"})
        pending_calls = any(e["type"] == "response.function_call_arguments.done"
                            and e.get("call_id") not in answered for e in s.events[start:])
        silent_ms = s.ms() - (s.events[-1]["t"] if s.events else 0)
        if (done_ids and created_ids <= done_ids and not pending_calls
                and silent_ms > quiet * 1000):
            return
    notes.setdefault("problems", []).append(f"not settled within {timeout}s")


def texts(s: Session, start: int, end: int | None = None) -> dict:
    window = s.events[start:end]
    return {
        "user": [e.get("transcript") for e in window
                 if e["type"] == "conversation.item.input_audio_transcription.completed"],
        "user_partials": sum(1 for e in window
                             if e["type"] == "conversation.item.input_audio_transcription.updated"),
        "rubi": [e.get("transcript") for e in window
                 if e["type"] == "response.output_audio_transcript.done"],
        "errors": [e.get("error") for e in window if e["type"] == "error"],
    }


async def main() -> int:
    if not SECRET or not XAI_KEY:
        print(f"BACKEND_SHARED_SECRET or XAI_API_KEY missing in {ENV_PATH}")
        return 2
    report: dict = {}
    async with httpx.AsyncClient() as client:
        t = time.monotonic()
        prep_response = await client.post(
            f"{BACKEND}/v1/sessions/prepare-live",
            json={"topic_directive": "", "era_id": None, "arc_id": FAMILY_ARC,
                  "moment_id": None, "open_ended": False},
            headers={"X-Life-Bio-Service": SECRET}, timeout=30)
        if prep_response.status_code != 200:
            print("prepare-live failed:", prep_response.status_code, prep_response.text[:300])
            return 1
        prep = prep_response.json()
        instructions = prep["instructions"]
        report["prepare_live"] = {
            "ms": round((time.monotonic() - t) * 1000), "model": prep["model"],
            "voice": prep["voice"], "instructions_chars": len(instructions),
            "instructions_mention_greg": "Greg" in instructions,
            "instructions_mention_marie": "Marie" in instructions,
            "keyterms": len(prep.get("keyterms") or []),
        }
        question, cut_in = await asyncio.gather(tts(client, QUESTION), tts(client, CUT_IN))

        url = f"{XAI_WS}?model={prep['model']}"
        async with websockets.connect(
            url, subprotocols=[f"xai-client-secret.{prep['token']}"],
            max_size=None, open_timeout=20, proxy=None,
        ) as ws:
            s = Session(ws)
            reader = asyncio.create_task(s.reader())

            # 1. Setup, exactly as the app: session.update on open.
            await s.send(session_config(prep))
            ours = await s.wait(lambda e: e["type"] == "session.updated"
                                and e.get("session", {}).get("instructions", "<0 chars>") != "<0 chars>",
                                0, 15)
            report["setup"] = {
                "first_events": [e["type"] for e in s.events[:6]],
                "session_updated": [{"t": e["t"], "instructions": e.get("session", {}).get("instructions")}
                                    for e in s.events if e["type"] == "session.updated"],
                "ours_confirmed_ms": ours and ours["t"],
                "errors": texts(s, 0)["errors"],
            }

            # 2. Greeting.
            start = len(s.events)
            await s.send({"type": "response.create"})
            notes: dict = {}
            sent_at = s.ms()
            await settle(s, client, start, notes)
            first_audio = next((e["t"] for e in s.events[start:]
                                if e["type"] == "response.output_audio.delta"), None)
            report["greeting"] = {"first_audio_ms": first_audio and first_audio - sent_at,
                                  **texts(s, start), **notes}

            # 3. The question that failed on your phone.
            start = len(s.events)
            spoke_at = s.ms()
            await s.speak(question)
            notes = {}
            await settle(s, client, start, notes)
            committed = [e for e in s.events[start:] if e["type"] == "input_audio_buffer.committed"]
            report["question"] = {"spoke_at_ms": spoke_at, "user_items_committed": len(committed),
                                  **texts(s, start), **notes}

            # 4. Barge-in: speak as soon as Rubi's audio starts.
            start = len(s.events)
            await s.send({"type": "conversation.item.create", "item": {
                "type": "message", "role": "user", "content": [{"type": "input_text",
                "text": "In five or six full sentences, tell me what you most want to hear about my family and why."}]}})
            await s.send({"type": "response.create"})
            audio = await s.wait(lambda e: e["type"] == "response.output_audio.delta", start, 20)
            long_id = audio and audio.get("response_id")
            speak_from = s.ms()
            await s.speak(cut_in)
            notes = {}
            await settle(s, client, start, notes)
            window = s.events[start:]
            long_done = next((e for e in window if e["type"] == "response.done"
                              and (e.get("response") or {}).get("id") == long_id), None)
            started = next((e for e in window if e["type"] == "input_audio_buffer.speech_started"
                            and e["t"] >= speak_from), None)
            report["barge_in"] = {
                "rubi_audio_started_ms": audio and audio["t"],
                "you_started_speaking_ms": speak_from,
                "server_heard_you_ms": started and started["t"],
                "rubi_response_done_ms": long_done and long_done["t"],
                "rubi_response_status": long_done and (long_done.get("response") or {}).get("status"),
                "rubi_audio_seconds_generated": round(sum(
                    e.get("audio_bytes", 0) for e in window
                    if e["type"] == "response.output_audio.delta"
                    and e.get("response_id") == long_id) / (RATE * 2), 1),
                **texts(s, start), **notes,
            }

            # 5. input_audio_buffer.commit with server VAD (the app's Finish does this).
            start = len(s.events)
            await s.send({"type": "input_audio_buffer.commit"})
            reply = await s.wait(lambda e: e["type"] in ("error", "input_audio_buffer.committed"), start, 4)
            report["commit_with_server_vad"] = reply

            # 6. grok-transcribe for live captions, then the question again.
            start = len(s.events)
            await s.send(session_config(prep, "grok-transcribe"))
            ack = await s.wait(lambda e: e["type"] in ("session.updated", "error"), start, 6)
            notes = {}
            await s.speak(question)
            await settle(s, client, start, notes)
            report["grok_transcribe"] = {
                "update_reply": ack and {"type": ack["type"], "error": ack.get("error"),
                                         "transcription": ((ack.get("session") or {}).get("audio") or {})
                                         .get("input", {}).get("transcription")},
                **texts(s, start), **notes,
            }

            reader.cancel()

    with open(OUT, "w") as handle:
        json.dump({"report": report, "sent": s.sent, "events": s.events}, handle, indent=1, default=str)

    print(json.dumps(report, indent=1, default=str))
    print(f"\nEvery event: {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
