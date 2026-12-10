/*
 * Grok Voice realtime driver for Live mode (ADR-08).
 *
 * Full duplex, server-driven:
 * - The microphone streams for the whole session. There is no client floor
 *   control: no mic hold, no response.cancel, no input buffer commit.
 * - Grok's server VAD ends the owner's turn, replies on its own, and cancels
 *   its own reply when he talks over Rubi ("In VAD mode, interruptions are
 *   automatic"). On input_audio_buffer.speech_started the browser stops the
 *   audio it has already queued; that is all it does about barge-in.
 * - load_topic_context calls are answered with function_call_output, then
 *   one response.create, unless Grok is already replying to the owner.
 * - Transcript order is speaking order. A slot (seq) is reserved when a turn
 *   STARTS: for the owner at speech_started (keyed by item_id), for Rubi at
 *   response.created (keyed by response id). The final text fills that slot
 *   whenever it arrives.
 * - Rubi's line is marked stopped early when the owner cut its playback, or
 *   when Grok reports the response cancelled or incomplete.
 * - Finish: stop Rubi, keep streaming, wait (bounded) only for owner turns
 *   that started and have no final transcript yet, then close the socket.
 * - An unexpected close is reported as a drop so the app can offer
 *   Reconnect & Continue or Finish & Save Now.
 * - note(text) gives Rubi a background system note (the 30-second
 *   wrap-up) without asking for a reply.
 *
 * Handlers: onUserPartial(text), onUserFinal(text, {seq}),
 * onAssistantCaption(text), onAssistantFinal(text, {stopped, seq}),
 * onAssistantStopped(seq), onSpeaking(bool), onTurnBegin() -> seq,
 * onToolCall(args) -> Promise<string>, onDrop(reason), onError(detail).
 */

const SETUP_TIMEOUT_MS = 20000;
const RATE = 24000;
// Silence that ends the owner's turn. Documented by xAI as
// turn_detection.silence_duration_ms (0-10000); higher values give the
// speaker more time to pause mid-thought, and delay every reply by as much.
const VAD_SILENCE_MS = 1200;
const DRAIN_POLL_MS = 40;
// Finish waits at most this long for the owner's last words: the VAD
// silence, then the transcription.
const FINISH_WAIT_MS = VAD_SILENCE_MS + 2000;
const TOOL_NAME = 'load_topic_context';
const TOOL_FALLBACK =
  '(The archive could not be reached. Continue from the conversation ' +
  'alone; do not invent recorded details.)';

function base64FromInt16(frame) {
  const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function int16FromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = () => {};

export class GrokLive {
  constructor({ prep, capture, handlers = {} }) {
    this.prep = prep;
    this.capture = capture;
    this.h = {
      onUserPartial: noop,
      onUserFinal: noop,
      onAssistantCaption: noop,
      onAssistantFinal: noop,
      onAssistantStopped: noop,
      onSpeaking: noop,
      onTurnBegin: () => null,
      onToolCall: async () => TOOL_FALLBACK,
      onDrop: noop,
      onError: noop,
      ...handlers,
    };

    this.ws = null;
    this.ready = false;
    this.closing = false;
    this.finishing = false;

    this.sources = new Map(); // queued AudioBufferSourceNode -> response id
    this.playbackEnd = 0;
    this.speaking = false;
    this.drainTimer = null;
    this.drainDeadline = 0;

    this.responses = new Map(); // response id -> Rubi turn
    this.active = null; // the most recently created Rubi turn
    this.users = new Map(); // item_id -> owner turn
    this.userOrder = []; // owner turns in the order they started
    this.anonymous = 0;
  }

  connect() {
    const url =
      `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(this.prep.model)}`;
    const ws = new WebSocket(url, [`xai-client-secret.${this.prep.token}`]);
    this.ws = ws;

    return new Promise((resolve, reject) => {
      let settled = false;

      const failSetup = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };

      const timer = setTimeout(() => {
        failSetup(new Error('Voice setup timed out.'));
        try { ws.close(); } catch {}
      }, SETUP_TIMEOUT_MS);

      ws.addEventListener('open', () => {
        this.send({
          type: 'session.update',
          session: {
            instructions: this.prep.instructions,
            voice: this.prep.voice,
            turn_detection: { type: 'server_vad', silence_duration_ms: VAD_SILENCE_MS },
            tools: this.prep.tools || [],
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: RATE },
                transcription: this.transcription(),
              },
              output: { format: { type: 'audio/pcm', rate: RATE } },
            },
          },
        });
      });

      ws.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!settled) {
          if (message.type === 'session.updated') {
            settled = true;
            clearTimeout(timer);
            this.ready = true;
            resolve();
          } else if (message.type === 'error') {
            failSetup(new Error(message.error?.message || 'Voice setup failed.'));
            try { ws.close(); } catch {}
          }
          return;
        }

        this.handle(message);
      });

      ws.addEventListener('close', (event) => {
        if (!settled) {
          failSetup(new Error('The voice connection closed during setup.'));
          return;
        }
        this.ready = false;
        if (!this.closing) {
          this.closing = true;
          clearTimeout(this.drainTimer);
          this.stopPlayback();
          this.capture.hold();
          console.warn('Grok Voice closed:', event?.code, event?.reason || '');
          this.h.onDrop('The voice connection dropped.');
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) failSetup(new Error('The voice connection could not be opened.'));
      });
    });
  }

  /*
   * grok-transcribe turns on the streaming .updated events (live caption,
   * and the in-flight words kept if the socket drops or Finish lands before
   * the final). Key terms bias speech-to-text toward the archive's names.
   */
  transcription() {
    const keyterms = (this.prep.keyterms || [])
      .map((term) => String(term || '').trim())
      .filter(Boolean);
    return keyterms.length
      ? { model: 'grok-transcribe', keyterms }
      : { model: 'grok-transcribe' };
  }

  /** The mic opens once and stays open. greet=true asks Rubi to open. */
  start({ greet }) {
    this.capture.open();
    if (greet) this.send({ type: 'response.create' });
  }

  /*
   * A background note Rubi reads before her next reply (a system message
   * item). No response.create: it never interrupts the owner.
   */
  note(text) {
    if (!this.ready || this.closing || this.finishing) return;
    this.send({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text }],
      },
    });
  }

  send(payload) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  sendAudio(frame) {
    if (!this.ready || this.closing) return;
    this.send({ type: 'input_audio_buffer.append', audio: base64FromInt16(frame) });
  }

  beginTurn() {
    const seq = this.h.onTurnBegin();
    return Number.isFinite(seq) ? seq : null;
  }

  /* --------------------------------------------------------- events */

  handle(message) {
    const type = String(message.type || '');
    const responseId = message.response_id || message.response?.id || null;

    // Finishing: Rubi has been stopped; only the owner's words still count.
    if (this.finishing && type.startsWith('response.')) return;

    switch (type) {
      case 'response.created':
        this.onResponseCreated(responseId);
        break;

      case 'response.output_audio.delta': {
        const turn = this.turnFor(responseId);
        if (turn?.cut) return;
        if (message.delta) this.play(message.delta, turn ? turn.id : responseId);
        break;
      }

      case 'response.output_audio_transcript.delta': {
        const turn = this.turnFor(responseId);
        if (!turn || turn.cut || turn.committed) return;
        turn.caption += message.delta || '';
        if (turn === this.active) this.h.onAssistantCaption(turn.caption);
        break;
      }

      case 'response.output_audio_transcript.done': {
        const turn = this.turnFor(responseId);
        if (!turn || turn.committed) return;
        // After a cut, keep only the words that arrived before the owner
        // spoke; the full generated text was never played.
        const text = turn.cut ? turn.caption : (message.transcript || turn.caption);
        this.commitAssistant(turn, text, turn.cut);
        break;
      }

      case 'response.function_call_arguments.done':
        this.onFunctionCall(message, responseId);
        break;

      case 'response.done':
        this.onResponseDone(responseId, message.response?.status);
        break;

      case 'input_audio_buffer.speech_started':
        this.onSpeechStarted(message.item_id);
        break;

      case 'conversation.item.input_audio_transcription.updated':
        this.onUserPartial(message.item_id, message.transcript);
        break;

      case 'conversation.item.input_audio_transcription.completed':
        this.onUserCompleted(message.item_id, message.transcript);
        break;

      case 'error': {
        // A fatal problem closes the socket, which the app handles as a
        // drop. Anything else is shown on screen; the session goes on.
        const detail = message.error?.message || 'The voice service reported an error.';
        console.warn('Grok Voice:', message.error || message);
        if (!this.finishing && !this.closing) this.h.onError(String(detail));
        break;
      }

      default:
        break;
    }
  }

  /* ---------------------------------------------------- Rubi's turns */

  turnFor(responseId) {
    return (responseId && this.responses.get(responseId)) || this.active;
  }

  onResponseCreated(id) {
    clearTimeout(this.drainTimer);

    let resolve;
    const done = new Promise((r) => { resolve = r; });
    const turn = {
      id,
      seq: this.beginTurn(),
      caption: '',
      committed: false,
      cut: false,
      finished: false,
      done,
      resolve,
      calls: [],
      answering: false,
    };
    if (id) this.responses.set(id, turn);
    this.active = turn;
    this.setSpeaking(true);
  }

  commitAssistant(turn, text, stopped) {
    turn.committed = true;
    turn.caption = '';
    if (turn === this.active) this.h.onAssistantCaption('');
    const clean = String(text || '').trim();
    if (clean) this.h.onAssistantFinal(clean, { stopped: Boolean(stopped), seq: turn.seq });
  }

  onResponseDone(id, status) {
    const turn = this.turnFor(id);
    if (!turn) return;

    if (!turn.finished) {
      turn.finished = true;
      turn.resolve();
    }

    const serverStopped = status === 'cancelled' || status === 'incomplete';
    if (!turn.committed) {
      this.commitAssistant(turn, turn.caption, turn.cut || serverStopped);
    } else if (serverStopped && !turn.cut) {
      this.h.onAssistantStopped(turn.seq);
    }

    if (turn.calls.length) this.answerCalls(turn);
    if (turn === this.active) this.waitForDrain();
  }

  /* ---------------------------------------------------- owner's turns */

  /** Reserve the owner's slot the moment he starts speaking. */
  reserveUser(itemId) {
    const key = itemId || `anonymous-${(this.anonymous += 1)}`;
    const existing = this.users.get(key);
    if (existing) return existing;
    const turn = { seq: this.beginTurn(), done: false };
    this.users.set(key, turn);
    this.userOrder.push(turn);
    return turn;
  }

  /** The turn an event belongs to: by item_id, else the oldest still open. */
  findUser(itemId) {
    if (itemId && this.users.has(itemId)) return this.users.get(itemId);
    const open = this.userOrder.find((turn) => !turn.done) || null;
    if (open && itemId) this.users.set(itemId, open);
    return open;
  }

  hasOpenUser() {
    return this.userOrder.some((turn) => !turn.done);
  }

  /** Slot of the newest owner turn without a final, for in-flight words. */
  openUserSeq() {
    for (let index = this.userOrder.length - 1; index >= 0; index -= 1) {
      if (!this.userOrder[index].done) return this.userOrder[index].seq;
    }
    return null;
  }

  onSpeechStarted(itemId) {
    this.reserveUser(itemId);

    // Grok cancels its own reply; the browser stops what it already queued
    // and ignores the rest of that reply's audio.
    const cut = new Set(this.sources.values());
    if (this.active && !this.active.finished) cut.add(this.active.id);
    if (!cut.size) return;

    this.stopPlayback();
    for (const id of cut) this.markCut(this.turnFor(id));
    this.setSpeaking(false);
  }

  markCut(turn) {
    if (!turn || turn.cut) return;
    turn.cut = true;
    if (turn.committed) this.h.onAssistantStopped(turn.seq);
  }

  onUserPartial(itemId, transcript) {
    const text = String(transcript || '');
    let turn = this.findUser(itemId);
    if (!turn && text.trim()) turn = this.reserveUser(itemId);
    // Cumulative snapshot: always replace, never append.
    if (turn && !turn.done) this.h.onUserPartial(text);
  }

  onUserCompleted(itemId, transcript) {
    const turn = this.findUser(itemId) || this.reserveUser(itemId);
    turn.done = true;
    this.h.onUserPartial('');
    const text = String(transcript || '').trim();
    // A second final for the same item replaces the first (same seq).
    if (text) this.h.onUserFinal(text, { seq: turn.seq });
  }

  /* ------------------------------------------------------- tool call */

  onFunctionCall(message, responseId) {
    let args = {};
    try {
      args = JSON.parse(message.arguments || '{}');
    } catch {
      args = {};
    }

    const known = !message.name || message.name === TOOL_NAME;
    const output = known
      ? Promise.resolve().then(() => this.h.onToolCall(args)).catch(() => TOOL_FALLBACK)
      : Promise.resolve(TOOL_FALLBACK);

    const turn = this.turnFor(responseId);
    if (!turn) return;
    turn.calls.push({ callId: message.call_id, output });
    // Normally response.done follows and answers the calls. If it came
    // first, answer now.
    if (turn.finished) this.answerCalls(turn);
  }

  /*
   * Every call of a response is answered before one response.create (xAI:
   * resolve all function calls before emitting response.create). If the
   * owner spoke meanwhile and Grok is already replying, the output is still
   * sent, so the call is never left open, but no second reply is asked for.
   */
  async answerCalls(turn) {
    if (turn.answering) return;
    turn.answering = true;

    let sent = turn.sentCalls || 0;
    while (sent < turn.calls.length) {
      const batch = turn.calls.slice(sent);
      const outputs = await Promise.all(batch.map((call) => call.output));
      if (this.closing || this.finishing || !this.ready) {
        turn.answering = false;
        return;
      }
      batch.forEach((call, index) => {
        this.send({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: call.callId,
            output: String(outputs[index] || TOOL_FALLBACK),
          },
        });
      });
      sent += batch.length;
    }
    turn.sentCalls = sent;
    turn.answering = false;

    const replying = this.active && this.active !== turn && !this.active.finished;
    if (!replying) this.send({ type: 'response.create' });
  }

  /* -------------------------------------------------------- playback */

  play(base64, responseId) {
    const context = this.capture.context;
    if (!context || context.state === 'closed') return;

    const pcm = int16FromBase64(base64);
    if (!pcm.length) return;

    const buffer = context.createBuffer(1, pcm.length, RATE);
    const channel = buffer.getChannelData(0);
    for (let index = 0; index < pcm.length; index += 1) {
      channel[index] = pcm[index] / 32768;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);

    const startAt = Math.max(context.currentTime + 0.015, this.playbackEnd);
    source.start(startAt);
    this.playbackEnd = startAt + buffer.duration;
    this.sources.set(source, responseId);

    source.onended = () => {
      this.sources.delete(source);
      try { source.disconnect(); } catch {}
    };
  }

  stopPlayback() {
    for (const source of this.sources.keys()) {
      try { source.stop(); } catch {}
      try { source.disconnect(); } catch {}
    }
    this.sources.clear();
    const context = this.capture.context;
    this.playbackEnd = context ? context.currentTime : 0;
  }

  /** response.done is delivery, not playback: Rubi is speaking until drained. */
  waitForDrain() {
    clearTimeout(this.drainTimer);
    const context = this.capture.context;
    const remainingMs = context
      ? Math.max(0, (this.playbackEnd - context.currentTime) * 1000)
      : 0;
    this.drainDeadline = performance.now() + remainingMs + 1500;
    this.pollDrain();
  }

  pollDrain() {
    if (this.closing) return;
    if (this.active && !this.active.finished) return;

    const context = this.capture.context;
    const drained =
      (this.sources.size === 0 &&
        (!context || context.currentTime >= this.playbackEnd)) ||
      performance.now() > this.drainDeadline;

    if (drained) {
      this.setSpeaking(false);
      return;
    }

    this.drainTimer = setTimeout(() => this.pollDrain(), DRAIN_POLL_MS);
  }

  /** UI state only ("Rubi is speaking…"); it gates nothing. */
  setSpeaking(value) {
    if (this.speaking === value) return;
    this.speaking = value;
    this.h.onSpeaking(value);
  }

  /*
   * Finish, before the socket closes: stop Rubi (her line is marked stopped
   * if it was still playing), ignore any new response, and keep streaming
   * so server VAD hears the owner stop. Wait only for owner turns that had
   * started by now and have no final yet, and never longer than
   * FINISH_WAIT_MS. Words still without a final are kept by the app from
   * the live caption (commitInFlight).
   */
  async drain(ms = FINISH_WAIT_MS) {
    clearTimeout(this.drainTimer);
    this.finishing = true;

    const playing = new Set(this.sources.values());
    this.stopPlayback();
    for (const id of playing) this.markCut(this.turnFor(id));

    const pending = this.userOrder.filter((turn) => !turn.done);
    const deadline = performance.now() + ms;
    while (
      pending.some((turn) => !turn.done) &&
      this.ready &&
      performance.now() < deadline
    ) {
      await wait(DRAIN_POLL_MS);
    }
  }

  close() {
    this.closing = true;
    this.ready = false;
    clearTimeout(this.drainTimer);
    this.stopPlayback();
    this.capture.hold();
    try { this.ws?.close(1000, 'Session finished'); } catch {}
  }
}
