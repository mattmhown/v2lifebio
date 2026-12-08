/*
 * AssemblyAI Streaming v3 driver for Record mode (plan 6.2 rule 7),
 * ported from v1's openSttSocket / handleSttMessage / finishCapture.
 *
 * The browser connects directly with a short-lived server-minted token;
 * no audio passes through the Droplet. Finish sends the zero-padded 50 ms
 * residual frame (AudioCapture.flushResidual), then ForceEndpoint +
 * Terminate, and waits up to 8 s for Termination.
 *
 * A finished turn is committed on end_of_turn whether or not it is
 * formatted: v2's stream URL does not ask for formatting, so waiting for a
 * formatted copy (as v1 did) would drop every word. If a formatted copy of
 * the same turn arrives later, it replaces the text. Partials and finals
 * both carry the turn's order, so the app can match them.
 */

const SETUP_TIMEOUT_MS = 20000;
export const TERMINAL_WAIT_MS = 8000;

export class AaiRecorder {
  constructor({ stt, onPartial, onFinal, onTerminated, onError }) {
    this.stt = stt;
    this.onPartial = onPartial;
    this.onFinal = onFinal;
    this.onTerminated = onTerminated || (() => {});
    this.onError = onError || (() => {});

    this.ws = null;
    this.ready = false;
    this.terminated = false;
    this.error = null;
    this.closing = false;
    this.turns = new Map(); // turn_order -> {formatted}
    this.partial = '';
    this.partialOrder = null;
    this.endWaiters = [];
  }

  connect() {
    const url = new URL(this.stt.websocket_url);
    url.searchParams.set('token', this.stt.token);
    const expectedModel = url.searchParams.get('speech_model');

    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    return new Promise((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        failSetup(new Error('Transcription setup timed out.'));
        try { ws.close(); } catch {}
      }, SETUP_TIMEOUT_MS);

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const failSetup = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };

      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;

        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!settled) {
          if (message.type === 'Error') {
            failSetup(new Error(message.error || 'Transcription setup failed.'));
            return;
          }

          if (message.type !== 'Begin') return;

          const configuration = message.configuration || {};
          if (
            expectedModel &&
            configuration.model &&
            configuration.model !== expectedModel
          ) {
            failSetup(new Error(
              `Unexpected transcription model: ${configuration.model}`,
            ));
            try { ws.close(); } catch {}
            return;
          }

          this.ready = true;
          succeed();
          return;
        }

        this.handleMessage(message);
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          failSetup(new Error('The transcription connection closed during setup.'));
          return;
        }
        this.handleClosed();
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          failSetup(new Error('The transcription connection could not be opened.'));
        }
      });
    });
  }

  get open() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Binary 16 kHz PCM; never wrapped in JSON or base64. */
  sendFrame(frame) {
    if (!this.open || this.terminated) return;
    this.ws.send(frame.buffer);
  }

  handleMessage(message) {
    if (message.type === 'Turn') {
      const text = String(message.transcript || '').trim();
      const order = Number.isInteger(message.turn_order)
        ? message.turn_order
        : `unknown-${this.turns.size}`;

      if (!message.end_of_turn) {
        this.partial = text;
        this.partialOrder = order;
        this.onPartial(text, order);
        return;
      }

      const formatted = message.turn_is_formatted === true;
      const seen = this.turns.get(order);

      // An unformatted final is kept; a formatted copy of the same turn
      // replaces it; anything else for a known turn is a duplicate.
      if (seen && (seen.formatted || !formatted)) return;

      // Only the turn whose partial is on screen clears it: a late
      // formatted copy of an earlier turn must not wipe the words being
      // spoken now.
      if (this.partialOrder === null || this.partialOrder === order) {
        this.partial = '';
        this.partialOrder = null;
        this.onPartial('');
      }

      this.turns.set(order, { formatted });

      if (text) this.onFinal(text, { order });
      return;
    }

    if (message.type === 'Termination') {
      this.terminated = true;
      this.notifyEnd();
      this.onTerminated();
      return;
    }

    if (message.type === 'Error') {
      const detail = [
        message.error_code || message.code,
        message.error || message.message,
      ].filter(Boolean).join(': ') || 'AssemblyAI streaming error';
      this.fail(detail);
    }
  }

  fail(detail) {
    if (!this.error) this.error = detail;
    this.ready = false;
    this.notifyEnd();
    if (!this.closing) this.onError(this.error);
  }

  handleClosed() {
    this.notifyEnd();
    if (this.terminated || this.closing) return;
    this.fail('The transcription connection ended unexpectedly');
  }

  notifyEnd() {
    for (const resolve of this.endWaiters.splice(0)) resolve();
  }

  /**
   * ForceEndpoint + Terminate, then wait up to 8 s for Termination.
   * Returns true when AssemblyAI confirmed the final delivery.
   */
  async finish() {
    if (this.terminated) return true;
    if (!this.open || this.error) return false;

    try {
      this.ws.send(JSON.stringify({ type: 'ForceEndpoint' }));
      this.ws.send(JSON.stringify({ type: 'Terminate' }));
    } catch {
      return false;
    }

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, TERMINAL_WAIT_MS);
      this.endWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });

    return this.terminated;
  }

  /** pagehide: ask for the last turn without waiting. */
  endpointNow() {
    if (!this.open || this.terminated) return;
    try {
      this.ws.send(JSON.stringify({ type: 'ForceEndpoint' }));
      this.ws.send(JSON.stringify({ type: 'Terminate' }));
    } catch {}
  }

  close() {
    this.closing = true;
    this.notifyEnd();
    try { this.ws?.close(); } catch {}
  }
}
