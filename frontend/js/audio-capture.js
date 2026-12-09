/*
 * Shared microphone capture (plan 6.2 rule 1), ported from v1's
 * prepareAudioContext / startMicrophone / handlePcm / flushResidualAudio.
 *
 * iOS Safari runs the hardware AudioContext at 48 or 44.1 kHz and ignores a
 * forced sample rate, so the existing pcm-worklet.js resamples to the target
 * rate. Two cascaded biquad low-pass filters (Q 0.707) feed it to stop
 * aliasing: 11 kHz for 24 kHz Live, 7 kHz for 16 kHz Record.
 *
 * Frames leave in 50 ms Int16 chunks, only while the mic is open.
 */

const CUTOFF_HZ = { 24000: 11000, 16000: 7000 };

export class AudioCapture {
  constructor({ targetRate, onFrame, onInterrupted }) {
    this.targetRate = targetRate;
    this.cutoff = CUTOFF_HZ[targetRate] || Math.round(targetRate * 0.4375);
    this.onFrame = onFrame;
    this.onInterrupted = onInterrupted || (() => {});

    this.context = null;
    this.stateHandler = null;
    this.stream = null;
    this.source = null;
    this.lowpass = [];
    this.worklet = null;
    this.gain = null;

    this.outgoing = [];
    this.micOpen = false;
    this.stoppingTracks = false;
    this.closed = false;
  }

  /** Call inside the user's tap: iOS only starts audio from a gesture. */
  async prepareContext() {
    const AudioContextClass =
      window.AudioContext || window.webkitAudioContext;

    if (!AudioContextClass) {
      throw new Error('This browser does not support Web Audio.');
    }

    const context = new AudioContextClass();
    this.context = context;

    this.stateHandler = () => {
      if (this.closed) return;
      if (context.state === 'running' || context.state === 'closed') return;
      this.micOpen = false;
      this.onInterrupted('audio');
    };

    context.addEventListener('statechange', this.stateHandler);
    await context.resume();
  }

  async startMicrophone() {
    const context = this.context;
    this.stoppingTracks = false;

    await context.audioWorklet.addModule('./pcm-worklet.js');

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
    });

    this.stream.getAudioTracks().forEach((track) => {
      track.addEventListener('ended', () => {
        if (this.closed || this.stoppingTracks) return;
        this.micOpen = false;
        this.onInterrupted('microphone');
      });
    });

    this.source = context.createMediaStreamSource(this.stream);
    this.worklet = new AudioWorkletNode(context, 'pcm-resampler', {
      processorOptions: { targetSampleRate: this.targetRate },
    });

    this.gain = context.createGain();
    this.gain.gain.value = 0;

    this.worklet.port.onmessage = (event) => {
      this.handlePcm(event.data);
    };

    const lowpassA = context.createBiquadFilter();
    const lowpassB = context.createBiquadFilter();

    for (const filter of [lowpassA, lowpassB]) {
      filter.type = 'lowpass';
      filter.frequency.value = this.cutoff;
      filter.Q.value = 0.707;
    }

    this.lowpass = [lowpassA, lowpassB];

    this.source
      .connect(lowpassA)
      .connect(lowpassB)
      .connect(this.worklet)
      .connect(this.gain)
      .connect(context.destination);
  }

  get running() {
    return Boolean(this.context && this.context.state === 'running');
  }

  get tracksLive() {
    const tracks = this.stream?.getAudioTracks() || [];
    return tracks.length > 0 && tracks.every((track) => track.readyState === 'live');
  }

  open() {
    if (this.closed) return;
    this.micOpen = true;
  }

  /** v1 holdMicrophone: stop sending; optionally drop buffered audio. */
  hold(clearBuffer = true) {
    this.micOpen = false;
    if (clearBuffer) this.outgoing = [];
  }

  handlePcm(arrayBuffer) {
    if (!this.micOpen || this.closed) return;

    this.outgoing.push(new Int16Array(arrayBuffer));
    const samplesPerFrame = Math.round(this.targetRate * 0.05);

    while (this.outgoing.length) {
      const total = this.outgoing.reduce((sum, chunk) => sum + chunk.length, 0);
      if (total < samplesPerFrame) break;

      const frame = new Int16Array(samplesPerFrame);
      let written = 0;

      while (written < samplesPerFrame) {
        const chunk = this.outgoing[0];
        const needed = samplesPerFrame - written;
        const count = Math.min(needed, chunk.length);

        frame.set(chunk.subarray(0, count), written);
        written += count;

        if (count === chunk.length) this.outgoing.shift();
        else this.outgoing[0] = chunk.subarray(count);
      }

      this.onFrame(frame);
    }
  }

  /**
   * v1's residual flush: AssemblyAI v3 rejects binary frames shorter than
   * 20 ms (error 3007), so the remainder is zero-padded to 50 ms
   * (800 samples at 16 kHz) before ForceEndpoint + Terminate.
   */
  flushResidual() {
    const total = this.outgoing.reduce((sum, chunk) => sum + chunk.length, 0);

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
    this.onFrame(frame);
  }

  /** v1 resumeAudio: resume the context; rebuild a dead mic stream. */
  async resume() {
    if (!this.context || this.closed) return;

    await this.context.resume();

    if (!this.tracksLive) {
      this.disconnectGraph();
      this.stoppingTracks = true;
      this.stream?.getTracks().forEach((track) => track.stop());
      this.stream = null;
      await this.startMicrophone();
    }
  }

  disconnectGraph() {
    try { this.source?.disconnect(); } catch {}
    for (const filter of this.lowpass) {
      try { filter.disconnect(); } catch {}
    }
    try { this.worklet?.disconnect(); } catch {}
    try { this.gain?.disconnect(); } catch {}
    this.lowpass = [];
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.micOpen = false;
    this.stoppingTracks = true;
    this.outgoing = [];

    this.stream?.getTracks().forEach((track) => {
      try { track.stop(); } catch {}
    });

    this.disconnectGraph();

    if (this.context) {
      if (this.stateHandler) {
        this.context.removeEventListener('statechange', this.stateHandler);
      }
      if (this.context.state !== 'closed') {
        this.context.close().catch(() => {});
      }
    }
  }
}

/* -------------------------------------------- screen wake lock (v1) */

let wakeLock = null;

export async function acquireWakeLock(stillWanted = () => true) {
  if (!('wakeLock' in navigator)) return;
  if (document.visibilityState !== 'visible') return;
  if (wakeLock && !wakeLock.released) return;

  try {
    const sentinel = await navigator.wakeLock.request('screen');

    if (!stillWanted() || document.hidden) {
      await sentinel.release();
      return;
    }

    wakeLock = sentinel;
    sentinel.addEventListener('release', () => {
      if (wakeLock === sentinel) wakeLock = null;
    });
  } catch {
    wakeLock = null;
  }
}

export async function releaseWakeLock() {
  const sentinel = wakeLock;
  wakeLock = null;
  if (!sentinel || sentinel.released) return;
  try { await sentinel.release(); } catch {}
}
