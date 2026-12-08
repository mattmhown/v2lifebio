/* Life Bio v2 — AssemblyAI v3 Record driver (16 kHz, STT only).
 *
 * Connects browser -> streaming.assemblyai.com directly with the
 * short-lived product-restricted token minted by prepare-record.
 * No agent, no TTS — pure transcription for Record mode.
 *
 * Mandatory rules implemented here:
 *   - 50 ms / 800-sample zero-padded residual flush before
 *     ForceEndpoint + Terminate, then wait up to 8 s for Termination
 *     (prevents v3 error 3007 and lost final words).
 *   - Final turns deduplicated by turn_order; cumulative Turn
 *     snapshots overwrite the partial until end_of_turn.
 *   - Finals are kept whether or not they are formatted; a formatted
 *     copy of the same turn wins if it arrives. Words still showing as
 *     a partial when Finish is tapped are kept as the last turn.
 */

const TERMINAL_WAIT_MS = 8000;
const SETUP_TIMEOUT_MS = 20000;

export class RecordEngine {
  constructor({
    websocketUrl,
    token,
    expectedModel,
    onUserPartial,
    onUserTurn,
    onStatus,
    onError,
    onTerminated,
    onDrop,
  }) {
    this.websocketUrl = websocketUrl;
    this.token = token;
    this.expectedModel = expectedModel;

    this.onUserPartial = onUserPartial || (() => {});
    this.onUserTurn = onUserTurn || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onError = onError || (() => {});
    this.onTerminated = onTerminated || (() => {});
    this.onDrop = onDrop || (() => {});

    this.sampleRate = 16000;
    this.ws = null;
    this.context = null;
    this.mic = null;

    this.ready = false;
    this.terminated = false;
    this.terminationError = null;
    this.finishing = false;
    this.closed = false;

    this.committedTurnOrders = new Set();
    this.pendingFinals = new Map();
    this.lastPartial = null;
    this.turnSeq = 0;
    this.terminalWaiters = [];
  }

  async start() {
    this.context = new AudioContext();

    const { MicCapture } = await import('./audio-capture.js');

    this.mic = new MicCapture({
      context: this.context,
      targetRate: this.sampleRate,
      lowpassHz: 7000,
      onFrame: (buffer) => this.queuePcm(buffer),
      // A dead mic track never recovers on its own: report a drop so
      // the timer stops. finish() still sends Terminate on the open
      // socket, so every finalised turn is kept.
      onTrackEnded: () => this.handleClose(),
    });

    await this.openSocket();
    await this.mic.start();
    this.mic.openMic();
  }

  openSocket() {
    const url = new URL(this.websocketUrl);
    url.searchParams.set('token', this.token);

    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Transcription setup timed out.'));
        try { this.ws.close(); } catch {}
      }, SETUP_TIMEOUT_MS);

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.ready = true;
        resolve();
      };

      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };

      this.ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;

        let message;

        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!settled) {
          if (message.type === 'Error') {
            fail(new Error(
              message.error || 'Transcription setup failed.',
            ));
            return;
          }

          if (message.type !== 'Begin') return;

          const configuration = message.configuration || {};

          if (
            this.expectedModel &&
            configuration.model &&
            configuration.model !== this.expectedModel
          ) {
            try { this.ws.close(); } catch {}
            fail(new Error(
              `Unexpected transcription model: ${configuration.model}`,
            ));
            return;
          }

          succeed();
          return;
        }

        this.handleMessage(message);
      };

      this.ws.onclose = () => {
        if (!settled) {
          fail(new Error(
            'The transcription connection closed during setup.',
          ));
          return;
        }

        this.handleClose();
      };

      this.ws.onerror = () => {
        if (!settled) {
          fail(new Error(
            'The transcription connection could not be opened.',
          ));
        }
      };
    });
  }

  handleMessage(message) {
    if (message.type === 'SpeechStarted') return;

    if (message.type === 'Turn') {
      const text = String(message.transcript || '');
      const order = Number.isInteger(message.turn_order)
        ? String(message.turn_order)
        : null;

      // A new turn means every earlier unformatted final is settled.
      this.flushPendingFinals(order);

      if (!message.end_of_turn) {
        this.lastPartial = { order, text };
        this.onUserPartial(text);
        return;
      }

      this.lastPartial = null;
      this.onUserPartial('');

      if (message.turn_is_formatted === false) {
        // Kept, not dropped: committed when a formatted copy of the same
        // turn arrives, when the next turn starts, or at finish.
        if (order !== null && !this.committedTurnOrders.has(order)) {
          this.pendingFinals.set(order, text);
        } else if (order === null) {
          this.commitTurn(null, text);
        }
        return;
      }

      this.pendingFinals.delete(order);
      this.commitTurn(order, text);
      return;
    }

    if (message.type === 'Termination') {
      this.terminated = true;
      this.notifyTerminal();
      return;
    }

    if (message.type === 'Error') {
      const detail = [
        message.error_code || message.code,
        message.error || message.message,
      ].filter(Boolean).join(': ') || 'AssemblyAI streaming error';

      this.terminationError = detail;
      this.onError(detail);
    }
  }

  commitTurn(order, text) {
    const key = order ?? `unknown-${this.turnSeq}`;

    if (this.committedTurnOrders.has(key)) return;
    this.committedTurnOrders.add(key);

    const trimmed = String(text || '').trim();

    if (!trimmed) return;

    this.turnSeq += 1;
    this.onUserTurn({
      seq: this.turnSeq,
      speaker: 'user',
      text: trimmed,
      stopped_early: false,
    });
  }

  flushPendingFinals(exceptOrder = null) {
    for (const [order, text] of [...this.pendingFinals]) {
      if (order === exceptOrder) continue;
      this.pendingFinals.delete(order);
      this.commitTurn(order, text);
    }
  }

  queuePcm(int16Chunk) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;

    this.mic.queueFrames(int16Chunk, (frame) => {
      this.ws.send(frame.buffer);
    });
  }

  /* --------------------------------------------------------- finish */

  waitForTerminal(predicate, timeoutMs) {
    if (predicate()) return Promise.resolve();

    return new Promise((resolve) => {
      const waiter = { predicate, resolve };
      this.terminalWaiters.push(waiter);

      setTimeout(() => {
        const index = this.terminalWaiters.indexOf(waiter);

        if (index >= 0) this.terminalWaiters.splice(index, 1);
        resolve();
      }, timeoutMs);
    });
  }

  notifyTerminal() {
    const waiters = this.terminalWaiters.splice(0);

    for (const waiter of waiters) {
      if (waiter.predicate()) waiter.resolve();
    }
  }

  async finish() {
    if (this.finishing) return;
    this.finishing = true;

    this.mic?.holdMic(false);

    const ws = this.ws;

    if (
      ws?.readyState === WebSocket.OPEN &&
      !this.terminated &&
      !this.terminationError
    ) {
      this.mic?.flushResidual((frame) => {
        try { ws.send(frame.buffer); } catch {}
      });

      try {
        ws.send(JSON.stringify({ type: 'ForceEndpoint' }));
        ws.send(JSON.stringify({ type: 'Terminate' }));
      } catch {}

      await this.waitForTerminal(
        () => this.terminated || Boolean(this.terminationError),
        TERMINAL_WAIT_MS,
      );
    }

    this.closed = true;

    // Keep every word said before Finish: unformatted finals, then any
    // words still showing as a partial.
    this.flushPendingFinals();

    if (this.lastPartial?.text?.trim()) {
      this.commitTurn(this.lastPartial.order, this.lastPartial.text);
    }

    this.lastPartial = null;
    this.onUserPartial('');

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

    if (!this.terminated) {
      this.onDrop();
    }
  }
}
