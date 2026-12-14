// At 16 kHz, retain 250 ms of loudspeaker reference plus the current 20 ms frame.
// The duplicated ring lets correlation read across a wrap without allocating or copying a window.
const FRAME = 320, DECIMATE = 8, DELAY = 4000, RING = 8192;
const SHORT = FRAME / DECIMATE, SHORT_RING = RING / DECIMATE;

class EchoReference {
  constructor() {
    this.full = new Float32Array(2 * RING);
    this.low = new Float32Array(2 * SHORT_RING);
    this.micLow = new Float32Array(SHORT);
    this.reset();
  }

  reset() {
    this.pos = 0;
    this.available = 0;
    this.silent = DELAY + FRAME;
  }

  subtract(mic, reference) {
    const pos = this.pos;
    let hasReference = false, micSum = 0;
    for (let i = 0; i < FRAME; i += DECIMATE) {
      let r = 0, m = 0;
      for (let j = i; j < i + DECIMATE; j++) {
        const value = reference[j], at = (pos + j) & (RING - 1);
        this.full[at] = this.full[at + RING] = value;
        r += value;
        m += mic[j];
        if (value !== 0) hasReference = true;
      }
      const at = ((pos + i) / DECIMATE) & (SHORT_RING - 1);
      this.low[at] = this.low[at + SHORT_RING] = r;
      this.micLow[i / DECIMATE] = m;
      micSum += m;
    }
    const maxDelay = Math.min(DELAY, this.available);
    this.available = Math.min(DELAY, this.available + FRAME);
    this.pos = (pos + FRAME) & (RING - 1);
    this.silent = hasReference ? 0 : Math.min(DELAY + FRAME, this.silent + FRAME);
    if (this.silent >= DELAY + FRAME) return;

    // Estimate delay from block averages at 2 kHz, then verify the narrow peak at 16 kHz.
    let micPower = 0;
    for (let i = 0; i < SHORT; i++) {
      this.micLow[i] -= micSum / SHORT;
      micPower += this.micLow[i] * this.micLow[i];
    }
    if (micPower < 1e-9) return;
    const lowStart = this.pos / DECIMATE + SHORT_RING - SHORT;
    let best = 0, coarse = 0;
    for (let lag = 0; lag <= maxDelay / DECIMATE; lag++) {
      const start = lowStart - lag;
      let cross = 0, sum = 0, power = 0;
      for (let i = 0; i < SHORT; i++) {
        const r = this.low[start + i];
        cross += this.micLow[i] * r;
        sum += r;
        power += r * r;
      }
      const variance = power - sum * sum / SHORT;
      if (variance < 1e-9) continue;
      const score = cross * cross / (variance * micPower);
      if (score > best) { best = score; coarse = lag * DECIMATE; }
    }
    if (best < 0.2) return;

    let micVar = 0;
    for (let i = 0; i < FRAME; i++) {
      const m = mic[i] - micSum / FRAME;
      micVar += m * m;
    }
    if (micVar < 1e-9) return;
    const fullStart = this.pos + RING - FRAME;
    // Leave uncertain frames untouched. A linear copy must explain at least 97% of
    // the microphone variance. Subtract only that copy, preserving the residual speech.
    let bestScore = 0, match = -1, gain = 0;
    const last = Math.min(maxDelay, coarse + DECIMATE - 1);
    for (let lag = Math.max(0, coarse - DECIMATE + 1); lag <= last; lag++) {
      const start = fullStart - lag;
      let cross = 0, sum = 0, power = 0;
      for (let i = 0; i < FRAME; i++) {
        const r = this.full[start + i];
        cross += mic[i] * r;
        sum += r;
        power += r * r;
      }
      const variance = power - sum * sum / FRAME;
      if (variance < 1e-9) continue;
      cross -= micSum * sum / FRAME;
      const score = cross * cross / (variance * micVar), scale = cross / variance;
      if (score > bestScore && Math.abs(scale) <= 2) {
        bestScore = score; match = start; gain = scale;
      }
    }
    if (match < 0 || bestScore < 0.5) return;

    // The acoustic delay is seldom an integer number of 16 kHz samples. Fit the two
    // neighboring copies only if their gains represent a fractional delay of one signal.
    let neighbor = match, secondGain = 0;
    for (let offset = -1; offset <= 1; offset += 2) {
      const other = match + offset;
      if (other < fullStart - maxDelay || other > fullStart) continue;
      let aa = 0, bb = 0, ab = 0, ma = 0, mb = 0, sa = 0, sb = 0;
      for (let i = 0; i < FRAME; i++) {
        const a = this.full[match + i], b = this.full[other + i], m = mic[i];
        aa += a * a; bb += b * b; ab += a * b;
        ma += m * a; mb += m * b; sa += a; sb += b;
      }
      aa -= sa * sa / FRAME; bb -= sb * sb / FRAME; ab -= sa * sb / FRAME;
      ma -= micSum * sa / FRAME; mb -= micSum * sb / FRAME;
      const det = aa * bb - ab * ab;
      if (det < 1e-12 * aa * bb || det <= 0) continue;
      const ga = (ma * bb - mb * ab) / det, gb = (mb * aa - ma * ab) / det;
      const score = (ma * ga + mb * gb) / micVar;
      if (score > bestScore && ga * gb >= 0 && Math.abs(ga + gb) <= 2) {
        bestScore = score; gain = ga; secondGain = gb; neighbor = other;
      }
    }
    if (bestScore > 0.97) {
      for (let i = 0; i < FRAME; i++) {
        mic[i] -= gain * this.full[match + i] + secondGain * this.full[neighbor + i];
      }
    }
  }
}

// AudioWorklet runs at the device's rate. Resample both inputs on the same fractional clock.
class SeedVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.mic = new Float64Array(FRAME);
    this.reference = new Float32Array(FRAME);
    this.echo = new EchoReference();
    this.samples = 0;
    this.weight = this.sum = this.refSum = 0;
    this.haveReference = false;
    this.port.onmessage = ({ data }) => {
      if (data !== 'flush') return;
      if (this.samples || this.weight) {
        // Complete the partial 20 ms frame through the same resampler, padding with silence.
        const padding = Math.ceil(((FRAME - this.samples) * sampleRate - this.weight) / 16000);
        this.process([[new Float32Array(padding)]]);
      }
      this.port.postMessage('flushed');
    };
  }

  process(inputs) {
    const mono = inputs[0]?.[0], reference = inputs[1]?.[0];
    if (!mono) {
      this.haveReference = false;
      this.echo.reset();
      return true;
    }
    for (let i = 0; i < mono.length; i++) {
      let remaining = 16000;
      while (remaining > 0) {
        const weight = Math.min(remaining, sampleRate - this.weight);
        this.sum += mono[i] * weight;
        if (reference) {
          this.refSum += reference[i] * weight;
          this.haveReference = true;
        }
        this.weight += weight;
        remaining -= weight;
        if (this.weight !== sampleRate) continue;
        this.mic[this.samples] = this.sum / sampleRate;
        this.reference[this.samples] = this.refSum / sampleRate;
        this.weight = this.sum = this.refSum = 0;
        if (++this.samples !== FRAME) continue;
        // A finished source disconnects before its delayed sound reaches the microphone.
        // Advance its reference with silence for the delay window, including gaps between chunks.
        if (this.haveReference || this.echo.silent < DELAY + FRAME) {
          this.echo.subtract(this.mic, this.reference);
        }
        this.samples = 0;
        this.haveReference = false;
        const pcm = new ArrayBuffer(FRAME * 2), frame = new DataView(pcm);
        let energy = 0, playbackEnergy = 0;
        for (let j = 0; j < FRAME; j++) {
          const v = Math.max(-1, Math.min(1, this.mic[j]));
          frame.setInt16(j * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
          energy += v * v;
          playbackEnergy += this.reference[j] * this.reference[j];
        }
        // 复用此刻实际播放的回声参考，避免年轮跟着提前到达的音频分片跳动。
        this.port.postMessage({
          pcm, level: Math.sqrt(energy / FRAME), playbackLevel: Math.sqrt(playbackEnergy / FRAME),
        }, [pcm]);
      }
    }
    // The output remains silent; only the transferred microphone PCM leaves this node.
    return true;
  }
}

registerProcessor('seed-voice-capture', SeedVoiceCapture);
