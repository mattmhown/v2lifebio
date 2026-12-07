class PCMResampler extends AudioWorkletProcessor {
  constructor(options) {
    super();

    const settings = options.processorOptions || {};
    this.targetSampleRate = settings.targetSampleRate || 24000;
    this.ratio = sampleRate / this.targetSampleRate;

    this.previousInput = 0;
    this.position = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];

    if (!channel || !channel.length) {
      return true;
    }

    // Preserve interpolation phase and the boundary sample between quanta.
    const input = new Float32Array(channel.length + 1);
    input[0] = this.previousInput;
    input.set(channel, 1);

    const output = [];

    while (this.position < channel.length) {
      const leftIndex = Math.floor(this.position);
      const fraction = this.position - leftIndex;

      const left = input[leftIndex];
      const right = input[
        Math.min(leftIndex + 1, input.length - 1)
      ];

      const sample = left + (right - left) * fraction;
      const clamped = Math.max(-1, Math.min(1, sample));

      output.push(
        clamped < 0
          ? Math.round(clamped * 0x8000)
          : Math.round(clamped * 0x7fff),
      );

      this.position += this.ratio;
    }

    this.position -= channel.length;
    this.previousInput = channel[channel.length - 1];

    if (output.length) {
      const pcm = new Int16Array(output);
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }

    return true;
  }
}

registerProcessor('pcm-resampler', PCMResampler);