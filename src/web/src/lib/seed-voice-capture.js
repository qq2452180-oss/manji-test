// AudioWorklet runs at the device's rate (commonly 44.1 or 48 kHz). Keep the
// fractional sample position across render blocks, including non-integer ratios.
class SeedVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new DataView(new ArrayBuffer(640));
    this.samples = 0;
    this.weight = 0;
    this.sum = 0;
    this.energy = 0;
  }

  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const sample of mono) {
      let remaining = 16000;
      while (remaining > 0) {
        const weight = Math.min(remaining, sampleRate - this.weight);
        this.sum += sample * weight;
        this.weight += weight;
        remaining -= weight;
        if (this.weight !== sampleRate) continue;
        const value = Math.max(-1, Math.min(1, this.sum / sampleRate));
        const pcm = Math.round(value * (value < 0 ? 32768 : 32767));
        this.frame.setInt16(this.samples * 2, pcm, true);
        this.samples++;
        this.energy += value * value;
        this.weight = 0;
        this.sum = 0;
        if (this.samples === 320) {
          const pcm = this.frame.buffer;
          this.port.postMessage({ pcm, level: Math.sqrt(this.energy / 320) }, [pcm]);
          this.frame = new DataView(new ArrayBuffer(640));
          this.samples = 0;
          this.energy = 0;
        }
      }
    }
    // The Web Audio output remains silent; only the transferred PCM leaves this node.
    return true;
  }
}

registerProcessor('seed-voice-capture', SeedVoiceCapture);
