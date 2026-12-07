/* Life Bio v2 — shared microphone capture graph.
 *
 * iOS Safari runs the hardware AudioContext at 48/44.1 kHz and ignores
 * forced constructor rates, so we never force one. The phase-preserving
 * pcm-worklet resamples down to the driver target rate instead.
 *
 * Anti-aliasing: dual cascaded biquad low-pass, Q = 0.707 —
 *   11000 Hz for 24 kHz Live (grok-voice-3.0),
 *    7000 Hz for 16 kHz Record (AssemblyAI v3).
 *
 * Mic gating for half-duplex: frames are dropped while `micOpen` is
 * false; the gain node keeps the graph alive during Rubi playback.
 */

export class MicCapture {
  constructor({
    context,
    targetRate,
    lowpassHz,
    onFrame,
    onTrackEnded,
  }) {
    this.context = context;
    this.targetRate = targetRate;
    this.lowpassHz = lowpassHz;
    this.onFrame = onFrame;
    this.onTrackEnded = onTrackEnded;

    this.stream = null;
    this.source = null;
    this.lowpass = [];
    this.worklet = null;
    this.gain = null;
    this.micOpen = false;
    this.stoppingTracks = false;
    this.outgoing = [];
    this.started = false;
    this.wakeLock = null;
  }

  async start() {
    if (this.started) return;

    await this.context.resume();

    await this.context.audioWorklet.addModule('./pcm-worklet.js');

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
    });

    // Keep the screen awake during capture (v1 parity). Ignored where
    // unsupported; released in close().
    try {
      this.wakeLock = await navigator.wakeLock?.request('screen') || null;
    } catch {
      this.wakeLock = null;
    }

    this.stream.getAudioTracks().forEach((track) => {
      track.addEventListener('ended', () => {
        if (this.stoppingTracks) return;

        this.micOpen = false;

        if (this.onTrackEnded) this.onTrackEnded();
      });
    });

    this.source = this.context.createMediaStreamSource(this.stream);

    this.worklet = new AudioWorkletNode(
      this.context,
      'pcm-resampler',
      {
        processorOptions: {
          targetSampleRate: this.targetRate,
        },
      },
    );

    this.gain = this.context.createGain();
    this.gain.gain.value = 1;

    this.worklet.port.onmessage = (event) => {
      if (!this.micOpen) return;

      this.onFrame(event.data);
    };

    const lowpassA = this.context.createBiquadFilter();
    const lowpassB = this.context.createBiquadFilter();

    for (const filter of [lowpassA, lowpassB]) {
      filter.type = 'lowpass';
      filter.frequency.value = this.lowpassHz;
      filter.Q.value = 0.707;
    }

    this.lowpass = [lowpassA, lowpassB];

    this.source
      .connect(lowpassA)
      .connect(lowpassB)
      .connect(this.worklet)
      .connect(this.gain)
      .connect(this.context.destination);

    this.started = true;
  }

  openMic() {
    this.micOpen = true;
  }

  holdMic(clearBuffer = true) {
    this.micOpen = false;
    if (clearBuffer) this.outgoing = [];
  }

  /* Reassembles resampled Int16 chunks into exact 50 ms frames so
   * AssemblyAI v3 never receives a short binary frame (error 3007). */
  queueFrames(int16Chunk, onFrame) {
    this.outgoing.push(new Int16Array(int16Chunk));

    const samplesPerFrame = Math.round(this.targetRate * 0.05);

    while (this.outgoing.length) {
      const total = this.outgoing.reduce(
        (sum, chunk) => sum + chunk.length,
        0,
      );

      if (total < samplesPerFrame) break;

      const frame = new Int16Array(samplesPerFrame);
      let written = 0;

      while (written < samplesPerFrame) {
        const chunk = this.outgoing[0];
        const needed = samplesPerFrame - written;
        const count = Math.min(needed, chunk.length);

        frame.set(chunk.subarray(0, count), written);
        written += count;

        if (count === chunk.length) {
          this.outgoing.shift();
        } else {
          this.outgoing[0] = chunk.subarray(count);
        }
      }

      onFrame(frame);
    }
  }

  /* Zero-pads the residual buffer to one full 50 ms frame (800 samples
   * at 16 kHz) before ForceEndpoint + Terminate so the final words
   * survive AssemblyAI's minimum-frame check. */
  flushResidual(onFrame) {
    if (!this.outgoing.length) return;

    const total = this.outgoing.reduce(
      (sum, chunk) => sum + chunk.length,
      0,
    );

    if (!total) {
      this.outgoing = [];
      return;
    }

    const minSamples = Math.round(this.targetRate * 0.05);
    const frame = new Int16Array(Math.max(total, minSamples));
    let written = 0;

    for (const chunk of this.outgoing) {
      frame.set(chunk, written);
      written += chunk.length;
    }

    this.outgoing = [];
    onFrame(frame);
  }

  close() {
    this.stoppingTracks = true;
    this.micOpen = false;
    this.outgoing = [];

    try { this.wakeLock?.release(); } catch {}
    this.wakeLock = null;

    (this.stream?.getAudioTracks() || []).forEach((track) => {
      try { track.stop(); } catch {}
    });

    try { this.source?.disconnect(); } catch {}

    for (const filter of this.lowpass) {
      try { filter.disconnect(); } catch {}
    }

    try { this.worklet?.disconnect(); } catch {}
    try { this.gain?.disconnect(); } catch {}

    this.stream = null;
    this.source = null;
    this.lowpass = [];
    this.worklet = null;
    this.gain = null;
    this.started = false;
  }
}
