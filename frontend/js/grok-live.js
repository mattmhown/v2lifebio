/* Life Bio v2 — Grok Voice 3.0 realtime Live driver.
 *
 * Browser -> wss://api.x.ai/v1/realtime directly. Audio and the
 * ephemeral client secret never touch api.php or FastAPI.
 *
 * Wire notes (Phase 0-validated shapes, from the harness):
 *   - subprotocol `xai-client-secret.<token>`, ?model= in the URL
 *   - session.update carries voice / instructions / tools /
 *     turn_detection {type:'server_vad'} / audio formats
 *   - input audio is JSON base64 `input_audio_buffer.append`
 *   - output audio arrives as base64 PCM16 @ 24 kHz deltas
 *
 * Mandatory rules implemented here:
 *   1. Deadlock-free tool continuation: `load_topic_context` awaits
 *      Promise.all([dossier, activeResponseDone]) BEFORE sending
 *      function_call_output + response.create — never wait for
 *      response.done after the output is sent.
 *   2. Cumulative input transcripts: `.updated` snapshots overwrite
 *      the partial; user turns commit once on `.completed`, deduped
 *      by item_id. Assistant captions commit on
 *      response.output_audio_transcript.done.
 *   3. Half-duplex default: mic frames are dropped while Rubi plays.
 *      Interrupt button stops every AudioBufferSourceNode, sends
 *      response.cancel, marks the active assistant turn
 *      stopped_early, and reopens the mic. Optional headphones
 *      barge-in keeps the mic open during playback and cancels it on
 *      input_audio_buffer.speech_started.
 */

const PLAYBACK_DRAIN_POLL_MS = 250;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pcm16ToBase64(int16) {
  const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
  let binary = '';

  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }

  return btoa(binary);
}

function base64ToPcm16(base64) {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const view = new Uint8Array(buffer);

  for (let index = 0; index < binary.length; index += 1) {
    view[index] = binary.charCodeAt(index);
  }

  return new Int16Array(buffer);
}

export class GrokLive {
  constructor({
    token,
    model,
    voice,
    instructions,
    tools = [],
    keyterms = [],
    startSeq = 0,
    bargeIn = false,
    onUserPartial,
    onUserTurn,
    onAssistantCaption,
    onAssistantTurn,
    onToolLoaded,
    onStatus,
    onError,
    onDrop,
  }) {
    this.token = token;
    this.model = model;
    this.voice = voice;
    this.instructions = instructions;
    this.tools = tools;
    this.keyterms = keyterms;
    this.bargeIn = bargeIn;

    this.onUserPartial = onUserPartial || (() => {});
    this.onUserTurn = onUserTurn || (() => {});
    this.onAssistantCaption = onAssistantCaption || (() => {});
    this.onAssistantTurn = onAssistantTurn || (() => {});
    this.onToolLoaded = onToolLoaded || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onError = onError || (() => {});
    this.onDrop = onDrop || (() => {});

    this.sampleRate = 24000;
    this.ws = null;
    this.context = null;
    this.mic = null;

    this.ready = false;
    this.closed = false;
    this.finishing = false;
    this.interrupted = false;

    this.committedItemIds = new Set();
    // Continues the delta-IndexedDB sequence across reconnects so new
    // turns never overwrite recovery rows written before the drop.
    this.turnSeq = Math.max(0, Number(startSeq) || 0);
    this.userCapture = null;

    this.activeResponseDone = null;
    // Interrupt fence: audio and transcript events of a cancelled
    // response that were already in flight must not play or commit.
    this.activeResponseId = null;
    this.cancelledResponseId = null;
    this.discardingResponse = false;
    this.resolveActiveResponseDone = null;

    this.activeAssistant = null;
    this.pendingToolCalls = 0;
    this.playbackSources = new Set();
    this.playHead = 0;
    this.playing = false;
    this.drainTimer = null;
    this.playbackHinted = false;
  }

  /* ------------------------------------------------------------ setup */

  async start() {
    this.context = new AudioContext();

    this.mic = new (await this.loadMicCapture())({
      context: this.context,
      targetRate: this.sampleRate,
      lowpassHz: 11000,
      // The worklet posts a bare ArrayBuffer: wrap it as Int16 (a raw
      // buffer encodes to an EMPTY base64 string) and batch it into
      // 50 ms frames instead of hundreds of tiny messages per second.
      onFrame: (buffer) => this.mic.queueFrames(
        new Int16Array(buffer),
        (frame) => this.sendAudioFrame(frame),
      ),
      // A dead mic track (call, Siri, route change) never recovers on
      // its own: treat it as a drop so the reconnect banner appears and
      // the timer freezes, instead of a silent, still-running session.
      onTrackEnded: () => this.handleClose(),
    });

    await this.openSocket();

    await this.mic.start();
    this.mic.openMic();
  }

  async loadMicCapture() {
    const module = await import('./audio-capture.js');
    return module.MicCapture;
  }

  openSocket() {
    const url = `wss://api.x.ai/v1/realtime?model=${
      encodeURIComponent(this.model)
    }`;

    this.ws = new WebSocket(url, [`xai-client-secret.${this.token}`]);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('The voice connection timed out.'));
        try { this.ws.close(); } catch {}
      }, 20000);

      this.ws.onopen = () => {
        this.sendJson(this.sessionUpdate());
      };

      this.ws.onmessage = (event) => {
        let message;

        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!settled && message.type === 'session.updated') {
          settled = true;
          clearTimeout(timeout);
          this.ready = true;
          resolve();
          return;
        }

        if (!settled && message.type === 'error') {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(this.errorText(message)));
          return;
        }

        this.handleEvent(message);
      };

      this.ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(new Error('The voice connection could not be opened.'));
      };

      this.ws.onclose = (event) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(
            `The voice connection closed during setup (code ${event.code}).`,
          ));
          return;
        }

        this.handleClose(event);
      };
    });
  }

  sessionUpdate() {
    return {
      type: 'session.update',
      session: {
        voice: this.voice,
        instructions: this.instructions,
        turn_detection: { type: 'server_vad' },
        tools: this.tools,
        audio: {
          input: {
            format: {
              type: 'audio/pcm',
              rate: this.sampleRate,
            },
            transcription: this.keyterms.length
              ? { keyterms: this.keyterms }
              : {},
          },
          output: {
            format: {
              type: 'audio/pcm',
              rate: this.sampleRate,
            },
          },
        },
      },
    };
  }

  /* ------------------------------------------------------- transport */

  sendJson(object) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(object));
    }
  }

  sendAudioFrame(int16) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    this.sendJson({
      type: 'input_audio_buffer.append',
      audio: pcm16ToBase64(int16),
    });
  }

  /* ---------------------------------------------------------- events */

  handleEvent(message) {
    switch (message.type) {
      case 'session.updated':
        break;

      case 'input_audio_buffer.speech_started':
        this.onUserPartial('');
        if (this.bargeIn && this.playing) {
          this.interrupt();
        }
        break;

      case 'input_audio_buffer.speech_stopped':
        break;

      case 'conversation.item.input_audio_transcription.updated':
        // Cumulative snapshot — always overwrite, never append.
        this.userCapture = {
          item_id: message.item_id,
          transcript: String(message.transcript || ''),
        };
        this.onUserPartial(this.userCapture.transcript);
        break;

      case 'conversation.item.input_audio_transcription.completed':
        this.commitUserTurn(message);
        break;

      case 'response.created':
        this.activeResponseId = message.response?.id || null;
        this.discardingResponse = false;
        this.interrupted = false;
        this.activeResponseDone = new Promise((resolve) => {
          this.resolveActiveResponseDone = resolve;
        });
        this.activeAssistant = {
          itemId: null,
          text: '',
          stoppedEarly: false,
        };
        this.holdMicForPlayback();
        break;

      case 'response.output_audio.delta':
        if (this.isCancelledOutput(message)) break;
        this.playPcm(message.delta);
        break;

      case 'response.output_audio_transcript.delta':
        if (this.isCancelledOutput(message)) break;
        if (!this.activeAssistant) {
          this.activeAssistant = {
            itemId: message.item_id || null,
            text: '',
            stoppedEarly: false,
          };
        }
        this.activeAssistant.text += String(message.delta || '');
        this.activeAssistant.itemId =
          this.activeAssistant.itemId || message.item_id || null;
        this.onAssistantCaption(this.activeAssistant.text);
        break;

      case 'response.output_audio_transcript.done':
        // The interrupted turn was already committed as stopped_early.
        if (this.isCancelledOutput(message)) break;
        this.commitAssistantTurn(
          String(message.transcript || this.activeAssistant?.text || ''),
        );
        // Committed: interrupt() / finish() must not commit it again.
        this.activeAssistant = null;
        this.onAssistantCaption('');
        break;

      case 'response.function_call_arguments.done':
        this.handleToolCall(message);
        break;

      case 'response.done':
        if (this.resolveActiveResponseDone) {
          this.resolveActiveResponseDone();
          this.resolveActiveResponseDone = null;
        }
        this.pollPlaybackDrain();
        break;

      case 'error':
        this.onError(this.errorText(message));
        break;

      default:
        break;
    }
  }

  isCancelledOutput(message) {
    if (message.response_id) {
      return message.response_id === this.cancelledResponseId;
    }
    return this.discardingResponse;
  }

  errorText(message) {
    const detail = message.error ?? message;

    if (typeof detail === 'string') return detail;

    return String(
      detail?.message ||
      detail?.error?.message ||
      'Voice provider error',
    );
  }

  /* ----------------------------------------------------------- turns */

  commitUserTurn(message) {
    const itemId = message.item_id;
    const text = String(message.transcript || '').trim();

    this.userCapture = null;
    this.onUserPartial('');

    if (!text) return;
    if (itemId && this.committedItemIds.has(itemId)) return;

    if (itemId) this.committedItemIds.add(itemId);

    this.turnSeq += 1;
    this.onUserTurn({
      seq: this.turnSeq,
      speaker: 'user',
      text,
      stopped_early: false,
    });
  }

  /* Commits the latest cumulative user snapshot that never reached
   * `.completed` (Finish tapped or socket dropped mid-sentence). The
   * item-id guard in commitUserTurn prevents any duplicate. */
  flushUserCapture() {
    const pending = this.userCapture;

    if (!pending || !String(pending.transcript || '').trim()) return;

    this.commitUserTurn({
      item_id: pending.item_id,
      transcript: pending.transcript,
    });
  }

  commitAssistantTurn(text) {
    const trimmed = String(text || '').trim();
    const stoppedEarly = Boolean(this.interrupted);

    this.onAssistantCaption('');

    if (!trimmed && !stoppedEarly) return;
    if (!trimmed) return;

    if (stoppedEarly) this.interrupted = false;

    this.turnSeq += 1;
    this.onAssistantTurn({
      seq: this.turnSeq,
      speaker: 'assistant',
      text: trimmed,
      stopped_early: stoppedEarly,
    });
  }

  /* ---------------------------------------- tool: load_topic_context */

  async handleToolCall(message) {
    let args = {};

    try {
      args = JSON.parse(message.arguments || '{}');
    } catch {
      args = {};
    }

    const topic = String(args.topic || '').trim();
    // The backend types era_id/arc_id as UUIDs: a hallucinated
    // non-UUID would 422 the whole lookup, so drop it instead.
    const asUuid = (value) => (UUID_PATTERN.test(String(value || ''))
      ? String(value)
      : null);
    const target = {
      topic,
      era_id: asUuid(args.era_id),
      arc_id: asUuid(args.arc_id),
    };
    this.pendingToolCalls += 1;

    // Rule 1: the dossier fetch and the CURRENT response completion are
    // awaited together BEFORE the continuation response is requested.
    const dossierPromise = (async () => {
      const { api } = await import('./api.js');

      if (!topic) {
        return {
          dossier_text: (
            '(No topic phrase was supplied. Continue from the ' +
            'conversation alone.)'
          ),
          recalled_moment_ids: [],
        };
      }

      return api('/v1/archive/dossier', {
        method: 'POST',
        body: target,
      });
    })();

    let dossier;

    try {
      [dossier] = await Promise.all([
        dossierPromise,
        this.activeResponseDone || Promise.resolve(),
      ]);
    } catch (error) {
      dossier = {
        dossier_text: (
          '(The archive could not be reached. Continue from the ' +
          'conversation alone and do not invent recorded details.)'
        ),
        recalled_moment_ids: [],
      };
      this.onError(error.message);
    }

    // The target goes back with the dossier so a reconnect can rebuild
    // the context for the topic actually being discussed.
    this.onToolLoaded(dossier, topic ? target : null);

    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: message.call_id,
        output: JSON.stringify({
          dossier_text: dossier.dossier_text,
        }),
      },
    });

    // Every tool call of a response awaits the same completion; only the
    // last output to land requests the single continuation response.
    this.pendingToolCalls -= 1;
    if (this.pendingToolCalls === 0) {
      this.sendJson({ type: 'response.create' });
    }
  }

  /* -------------------------------------------------------- playback */

  playPcm(base64) {
    if (!this.context || this.context.state === 'closed') return;

    const samples = base64ToPcm16(base64);

    if (!samples.length) return;

    const buffer = this.context.createBuffer(
      1,
      samples.length,
      this.sampleRate,
    );
    const channel = buffer.getChannelData(0);

    for (let index = 0; index < samples.length; index += 1) {
      channel[index] = samples[index] / 32768;
    }

    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);

    const startAt = Math.max(
      this.context.currentTime + 0.02,
      this.playHead,
    );

    source.start(startAt);
    this.playHead = startAt + buffer.duration;
    this.playing = true;
    this.playbackSources.add(source);

    source.onended = () => {
      this.playbackSources.delete(source);
    };
  }

  holdMicForPlayback() {
    if (this.bargeIn || !this.mic) return;
    this.mic.holdMic(false);
  }

  reopenMic() {
    if (this.finishing || !this.mic) return;
    this.mic.openMic();
  }

  pollPlaybackDrain() {
    clearTimeout(this.drainTimer);

    if (this.finishing || this.closed) return;

    const context = this.context;
    const drained = Boolean(
      context &&
      context.state !== 'closed' &&
      this.playbackSources.size === 0 &&
      context.currentTime >= this.playHead,
    );

    if (drained) {
      this.playing = false;
      this.playHead = 0;
      this.reopenMic();
      return;
    }

    this.drainTimer = setTimeout(
      () => this.pollPlaybackDrain(),
      PLAYBACK_DRAIN_POLL_MS,
    );
  }

  /* ------------------------------------------------------- interrupt */

  interrupt() {
    for (const source of this.playbackSources) {
      try { source.stop(); } catch {}
    }
    this.playbackSources.clear();
    this.playing = false;
    this.playHead = this.context?.currentTime || 0;

    // Flag BEFORE committing so the truncated turn is recorded as
    // stopped_early (Trap 3) instead of a complete assistant turn.
    this.interrupted = true;
    this.cancelledResponseId = this.activeResponseId;
    this.discardingResponse = true;

    if (this.activeAssistant && this.activeAssistant.text.trim()) {
      this.commitAssistantTurn(this.activeAssistant.text);
      this.activeAssistant = null;
    }

    this.sendJson({ type: 'response.cancel' });
    this.reopenMic();
  }

  setBargeIn(enabled) {
    this.bargeIn = Boolean(enabled);

    if (this.bargeIn) {
      this.reopenMic();
    } else if (this.playing) {
      this.holdMicForPlayback();
    }
  }

  /* --------------------------------------------------------- finish */

  async finish() {
    this.finishing = true;
    clearTimeout(this.drainTimer);

    this.mic?.holdMic(true);

    this.flushUserCapture();

    // The session is ending mid-response: mark the truncated turn as
    // stopped_early before committing it.
    this.interrupted = true;

    if (this.activeAssistant?.text.trim()) {
      this.commitAssistantTurn(this.activeAssistant.text);
      this.activeAssistant = null;
    }

    for (const source of this.playbackSources) {
      try { source.stop(); } catch {}
    }
    this.playbackSources.clear();
    this.playing = false;

    this.sendJson({ type: 'response.cancel' });

    this.closed = true;

    if (this.ws) {
      try { this.ws.close(); } catch {}
    }

    this.mic?.close();

    if (this.context && this.context.state !== 'closed') {
      this.context.close().catch(() => {});
    }
  }

  handleClose() {
    if (this.finishing || this.closed) return;

    this.closed = true;
    clearTimeout(this.drainTimer);
    this.mic?.holdMic(true);

    this.flushUserCapture();

    this.onDrop();
  }
}
