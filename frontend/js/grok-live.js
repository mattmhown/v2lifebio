/*
 * Grok Voice realtime driver for Live mode (plan 6.2 rules 3-6).
 *
 * - Direct browser WebSocket with the server-minted ephemeral secret
 *   (subprotocol xai-client-secret.<token>); no audio touches the Droplet.
 * - Deadlock-free tool continuation: the dossier fetch and the active
 *   response's response.done are awaited together, then
 *   function_call_output + response.create are sent.
 * - Input transcripts are cumulative snapshots (.updated replaces the
 *   partial); user turns commit on .completed, deduplicated by item_id.
 *   Turns are recorded in the order their transcripts arrive.
 * - Safe half-duplex by default: one mic rule (updateMic) holds the owner's
 *   frames while Rubi has the floor (v1's holdMicrophone). Interrupt stops
 *   every scheduled buffer, sends response.cancel and marks the turn
 *   stopped early. The optional headphones mode keeps the mic open and
 *   cancels playback on input_audio_buffer.speech_started.
 * - Finish drains first: Rubi stops, and the owner's last words get a
 *   bounded wait to be transcribed before the socket closes.
 * - An unexpected close is reported as a drop so the app can freeze the
 *   timer and offer Reconnect & Continue or Finish & Save Now.
 *
 * Handlers: onUserPartial(text), onUserFinal(text), onAssistantCaption(text),
 * onAssistantFinal(text, {stopped}), onAssistantStopped(), onSpeaking(bool),
 * onToolCall(args) -> Promise<string>, onDrop(reason).
 */

const SETUP_TIMEOUT_MS = 20000;
const RATE = 24000;
const DRAIN_POLL_MS = 40;
const FINISH_TRANSCRIPT_WAIT_MS = 1500;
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
  constructor({ prep, capture, bargeIn = false, handlers = {} }) {
    this.prep = prep;
    this.capture = capture;
    this.bargeIn = bargeIn;
    this.h = {
      onUserPartial: noop,
      onUserFinal: noop,
      onAssistantCaption: noop,
      onAssistantFinal: noop,
      onAssistantStopped: noop,
      onSpeaking: noop,
      onToolCall: async () => TOOL_FALLBACK,
      onDrop: noop,
      ...handlers,
    };

    this.ws = null;
    this.ready = false;
    this.closing = false;
    this.finishing = false;

    this.sources = new Set();
    this.playbackEnd = 0;
    this.drainTimer = null;
    this.drainDeadline = 0;

    this.responses = new Map(); // response id -> entry
    this.active = null; // {id, caption, committed, entry}
    this.cancelled = new Set();
    this.toolPending = 0;
    this.speaking = false;
    this.requested = false; // response.create sent, response.created not yet

    this.userItems = new Set();
    this.userTurnOpen = false;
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
            turn_detection: { type: 'server_vad' },
            tools: this.prep.tools || [],
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: RATE },
                transcription: {},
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

      ws.addEventListener('close', () => {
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
          this.h.onDrop('The voice connection dropped.');
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) failSetup(new Error('The voice connection could not be opened.'));
      });
    });
  }

  /** greet=true asks Rubi to open; a reconnect continues without one. */
  start({ greet }) {
    if (greet) this.requestResponse();
    else this.updateMic();
  }

  requestResponse() {
    this.send({ type: 'response.create' });
    this.requested = true;
    this.updateMic();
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

  /*
   * The one mic rule. Rubi has the floor while a tool call is pending and,
   * in loudspeaker mode, from the moment a response is requested until her
   * playback drains. Otherwise the owner's mic is open.
   */
  updateMic() {
    const rubiHasFloor =
      this.toolPending > 0 || (!this.bargeIn && (this.requested || this.speaking));

    if (this.closing || rubiHasFloor) this.capture.hold();
    else this.capture.open();
  }

  /* --------------------------------------------------------- events */

  handle(message) {
    const type = String(message.type || '');
    const responseId = message.response_id || message.response?.id || null;

    // Finishing: Rubi has been stopped; only the owner's words still count.
    if (this.finishing && type.startsWith('response.')) return;

    switch (type) {
      case 'response.created':
        this.onResponseCreated(message.response?.id || null);
        break;

      case 'response.output_audio.delta':
        if (this.isCancelled(responseId)) return;
        if (message.delta) this.play(message.delta);
        break;

      case 'response.output_audio_transcript.delta':
        if (this.isCancelled(responseId) || !this.active) return;
        this.active.caption += message.delta || '';
        this.h.onAssistantCaption(this.active.caption);
        break;

      case 'response.output_audio_transcript.done': {
        if (this.isCancelled(responseId) || !this.active) return;
        const text = String(message.transcript || this.active.caption || '').trim();
        this.active.committed = true;
        this.active.caption = '';
        this.h.onAssistantCaption('');
        if (text) this.h.onAssistantFinal(text, { stopped: false });
        break;
      }

      case 'response.function_call_arguments.done':
        this.runTool(message, responseId);
        break;

      case 'response.done':
        this.onResponseDone(responseId);
        break;

      case 'input_audio_buffer.speech_started':
        this.userTurnOpen = true;
        if (this.bargeIn && this.speaking) this.interrupt();
        break;

      case 'conversation.item.input_audio_transcription.updated': {
        // Cumulative snapshot: always replace, never append.
        const text = String(message.transcript || '');
        if (text.trim()) this.userTurnOpen = true;
        this.h.onUserPartial(text);
        break;
      }

      case 'conversation.item.input_audio_transcription.completed':
        this.onUserCompleted(message.item_id, message.transcript);
        break;

      case 'error':
        // Logged, not surfaced: a fatal problem closes the socket, which
        // the app handles as a drop. A failed request must not leave the
        // owner muted, so the floor goes back to them.
        console.warn('Grok Voice:', message.error?.message || message.error || message);
        this.requested = false;
        if (!this.active || this.active.entry.finished) this.updateMic();
        break;

      default:
        break;
    }
  }

  isCancelled(responseId) {
    return Boolean(responseId && this.cancelled.has(responseId));
  }

  onResponseCreated(id) {
    this.requested = false;
    clearTimeout(this.drainTimer);

    let resolve;
    const done = new Promise((r) => { resolve = r; });
    const entry = { done, resolve, finished: false };
    if (id) this.responses.set(id, entry);

    this.active = { id, caption: '', committed: false, entry };
    this.setSpeaking(true);
  }

  onResponseDone(id) {
    const entry = (id && this.responses.get(id)) || this.active?.entry;
    if (entry && !entry.finished) {
      entry.finished = true;
      entry.resolve();
    }
    if (id) this.responses.delete(id);

    if (this.active && (!id || this.active.id === id)) {
      // A response cut off mid-caption still leaves its words on record.
      if (!this.active.committed && this.active.caption.trim()) {
        this.h.onAssistantFinal(this.active.caption.trim(), {
          stopped: this.isCancelled(id),
        });
        this.h.onAssistantCaption('');
      }
      this.active.committed = true;
      this.active.caption = '';
      this.waitForDrain();
    }
  }

  onUserCompleted(itemId, transcript) {
    if (itemId && this.userItems.has(itemId)) return;
    if (itemId) this.userItems.add(itemId);

    this.userTurnOpen = false;
    this.h.onUserPartial('');
    const text = String(transcript || '').trim();
    if (text) this.h.onUserFinal(text);
  }

  /* ------------------------------------------------------- tool call */

  async runTool(message, responseId) {
    const entry =
      (responseId && this.responses.get(responseId)) || this.active?.entry;
    const activeResponseDone = entry && !entry.finished
      ? entry.done
      : Promise.resolve();

    let args = {};
    try {
      args = JSON.parse(message.arguments || '{}');
    } catch {
      args = {};
    }

    this.toolPending += 1;
    this.updateMic();

    const dossierPromise = Promise.resolve()
      .then(() => this.h.onToolCall(args))
      .catch(() => TOOL_FALLBACK);

    // Never wait for response.done AFTER sending the output: both are
    // awaited together, then the continuation is sent.
    const [dossierText] = await Promise.all([dossierPromise, activeResponseDone]);

    this.toolPending -= 1;
    if (this.closing || this.finishing || !this.ready) return;

    this.send({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: message.call_id,
        output: String(dossierText || TOOL_FALLBACK),
      },
    });
    this.requestResponse();
  }

  /* -------------------------------------------------------- playback */

  play(base64) {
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
    this.sources.add(source);

    source.onended = () => {
      this.sources.delete(source);
      try { source.disconnect(); } catch {}
    };
  }

  stopPlayback() {
    for (const source of this.sources) {
      try { source.stop(); } catch {}
      try { source.disconnect(); } catch {}
    }
    this.sources.clear();
    const context = this.capture.context;
    this.playbackEnd = context ? context.currentTime : 0;
  }

  /** response.done is delivery, not playback: reopen the mic once drained. */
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
    if (this.active && !this.active.entry.finished) return;

    const context = this.capture.context;
    const drained =
      (this.sources.size === 0 &&
        (!context || context.currentTime >= this.playbackEnd)) ||
      performance.now() > this.drainDeadline;

    if (drained && !this.toolPending) {
      this.setSpeaking(false);
      return;
    }

    this.drainTimer = setTimeout(() => this.pollDrain(), DRAIN_POLL_MS);
  }

  setSpeaking(value) {
    if (this.speaking !== value) {
      this.speaking = value;
      this.h.onSpeaking(value);
    }
    this.updateMic();
  }

  setBargeIn(value) {
    this.bargeIn = Boolean(value);
    this.updateMic();
  }

  /** Interrupt Rubi: stop audio now, cancel upstream, reopen the mic. */
  interrupt() {
    const response = this.active;
    this.stopPlayback();
    clearTimeout(this.drainTimer);

    if (response) {
      if (!response.entry.finished) this.send({ type: 'response.cancel' });
      if (response.id) this.cancelled.add(response.id);

      if (!response.committed) {
        const text = response.caption.trim();
        response.committed = true;
        response.caption = '';
        this.h.onAssistantCaption('');
        if (text) this.h.onAssistantFinal(text, { stopped: true });
      } else {
        // Her caption finished before the audio did: the last assistant
        // turn on record was still cut off.
        this.h.onAssistantStopped();
      }

      // A cancelled response may never send response.done.
      if (!response.entry.finished) {
        response.entry.finished = true;
        response.entry.resolve();
      }
    }

    this.setSpeaking(false);
  }

  /*
   * Before Finish closes the socket: stop Rubi, ignore any new response,
   * and give the owner's last words up to FINISH_TRANSCRIPT_WAIT_MS to be
   * transcribed. The mic stays as it was meanwhile, so the server's VAD
   * hears the pause that ends the owner's turn.
   */
  async drain(ms = FINISH_TRANSCRIPT_WAIT_MS) {
    this.stopPlayback();
    clearTimeout(this.drainTimer);
    this.finishing = true;

    const deadline = performance.now() + ms;
    while (this.userTurnOpen && this.ready && performance.now() < deadline) {
      await wait(DRAIN_POLL_MS);
    }
  }

  close() {
    this.closing = true;
    this.ready = false;
    clearTimeout(this.drainTimer);
    this.stopPlayback();
    this.capture.hold();
    try { this.ws?.close(); } catch {}
  }
}
