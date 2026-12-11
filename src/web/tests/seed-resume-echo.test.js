import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const code = readFileSync('src/lib/seed-voice-capture.js', 'utf8');
const rate = 48000, count = rate;

// Non-periodic, speech-band signals. A separate seed generates an unrelated speaker.
function signal(seed, size = count) {
  let a = 0, b = 0;
  return Float32Array.from({ length: size }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    a += 0.35 * ((seed / 0x100000000 - 0.5) - a);
    b += 0.25 * (a - b);
    return b;
  });
}

function capture(mic, reference, deviceRate = rate, gap = () => false) {
  let Processor;
  runInNewContext(code, {
    sampleRate: deviceRate, AudioWorkletProcessor: class { port = {}; },
    registerProcessor: (_, Ctor) => { Processor = Ctor; },
    Math, Float32Array, Float64Array, ArrayBuffer, DataView,
  });
  const processor = new Processor(), frames = [], pcm = [];
  processor.port = { postMessage: ({ pcm: bytes, level }) => {
    frames.push(level);
    const frame = new DataView(bytes);
    for (let j = 0; j < 320; j++) pcm.push(frame.getInt16(2 * j, true));
  } };
  for (let i = 0; i < mic.length; i += 128) {
    const inputs = [[mic.subarray(i, i + 128)]];
    if (reference && i < reference.length && !gap(i)) inputs.push([reference.subarray(i, i + 128)]);
    processor.process(inputs);
  }
  return { frames, pcm };
}

function delayed(ref, samples, gain) {
  return ref.map((_, i) => i >= samples ? gain * ref[i - samples] : 0);
}

function energy(x, start) {
  let sum = 0;
  for (let i = start; i < x.length; i++) sum += x[i] ** 2;
  return sum;
}

describe('恢复播报的扬声器回声参考', () => {
  it.each([[rate, 0, 0.12], [rate, 1737, 0.7], [44100, 8761, 0.4], [rate, 11688, -0.45]])(
    '设备 %i Hz、延迟 %i 个采样、增益 %f 的线性回声可以消除',
    (deviceRate, delay, gain) => {
      const ref = signal(2718, deviceRate), mic = delayed(ref, delay, gain);
      const raw = capture(mic, null, deviceRate), corrected = capture(mic, ref, deviceRate);
      expect(corrected.frames).toHaveLength(50);
      // A partial first echo frame need not match before the full reference window is available.
      expect(energy(corrected.pcm, 4800)).toBeLessThan(energy(raw.pcm, 4800) * 0.03);
    },
  );

  it('没有第二输入时与原始 PCM 相同，有参考时独立插话也完整透传', () => {
    const mic = signal(1, 16000), ref = signal(900, 16000);
    const raw = capture(mic, null, 16000);
    const expected = Array.from(mic, n => Math.round(n * (n < 0 ? 32768 : 32767)) || 0);
    expect(raw.pcm).toEqual(expected);
    expect(capture(mic, ref, 16000)).toEqual(raw);
  });

  it('同样响亮的用户插话叠到回声上时，保留整个混合输入', () => {
    const ref = signal(17), user = signal(2026), echo = delayed(ref, 2400, 0.4);
    const mix = user.map((v, i) => 0.4 * v + echo[i]);
    expect(capture(mix, ref)).toEqual(capture(mix, null));
  });

  it('超过 250 ms 的延迟或无声参考不会使麦克风被静音', () => {
    const ref = signal(1958), mic = delayed(ref, Math.round(0.32 * rate), 0.8);
    const raw = capture(mic, null);
    expect(capture(mic, ref)).toEqual(raw);
    expect(capture(mic, new Float32Array(count))).toEqual(raw);
  });

  it('很轻的用户插话与强回声混合时，只消除匹配的参考分量', () => {
    const ref = signal(42), user = signal(369).map(v => v * 0.04);
    const echo = delayed(ref, 3120, 0.6), mix = user.map((v, i) => echo[i] + v);
    const corrected = capture(mix, ref), wanted = capture(user, null);
    const error = corrected.pcm.map((v, i) => v - wanted.pcm[i]);
    const baseline = energy(wanted.pcm, 4000);
    expect(energy(error, 4000)).toBeLessThan(baseline * 0.05);
    expect(energy(corrected.pcm, 4000)).toBeGreaterThan(baseline * 0.85);
  });

  it('参考断开后的回声尾音仍可匹配，窗口过去后恢复原样', () => {
    const ref = signal(101), end = 128 * 180, delay = 5760;
    const mic = delayed(ref.map((v, i) => i < end ? v : 0), delay, 0.6);
    const user = signal(202), after = end + delay;
    for (let i = after; i < mic.length; i++) mic[i] = user[i];
    const raw = capture(mic, null), corrected = capture(mic, ref.subarray(0, end));
    const tailStart = Math.ceil(end / 3), tailEnd = Math.floor(after / 3);
    expect(energy(corrected.pcm.slice(tailStart, tailEnd), 0))
      .toBeLessThan(energy(raw.pcm.slice(tailStart, tailEnd), 0) * 0.02);
    expect(corrected.pcm.slice(tailEnd + 320)).toEqual(raw.pcm.slice(tailEnd + 320));
  });

  it('两个播放分片短暂脱开时按零参考推进，不丢失前一片的延迟回声', () => {
    const ref = signal(88), gap = i => i >= 128 * 120 && i < 128 * 131;
    const mic = delayed(ref.map((v, i) => gap(i) ? 0 : v), 4800, 0.65);
    const raw = capture(mic, null), output = capture(mic, ref, rate, gap);
    expect(energy(output.pcm, 3200)).toBeLessThan(energy(raw.pcm, 3200) * 0.01);
  });
});
