import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startWavRecording } from '../src/lib/wav-recording.js';
import { openMicrophone, stopMicrophoneStream } from '../src/lib/realtime-web-rtc.js';

vi.mock('../src/lib/realtime-web-rtc.js', () => ({
  openMicrophone: vi.fn(), stopMicrophoneStream: vi.fn(),
}));

let stream, track, capture, context;
beforeEach(() => {
  track = { readyState: 'live' };
  stream = { getAudioTracks: () => [track] };
  openMicrophone.mockResolvedValue(stream);
  vi.stubGlobal('AudioContext', class {
    constructor() { context = this; }
    state = 'running';
    resume = vi.fn().mockResolvedValue();
    close = vi.fn().mockResolvedValue();
    audioWorklet = { addModule: vi.fn().mockResolvedValue() };
    createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  });
  vi.stubGlobal('AudioWorkletNode', class {
    constructor() { capture = this; }
    port = { close: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();
  });
});
afterEach(() => vi.unstubAllGlobals());

it('preserves the captured PCM after a microphone interruption and wraps it in a mono 16 kHz WAV', async () => {
  const interrupted = vi.fn();
  const recording = await startWavRecording({ onInterrupted: interrupted });
  const pcm = Uint8Array.of(0x01, 0x02, 0x03, 0x04);
  capture.port.onmessage({ data: { pcm: pcm.buffer, level: 0.01 } });
  track.onended();
  expect(interrupted).toHaveBeenCalledOnce();
  expect(stopMicrophoneStream).toHaveBeenCalledExactlyOnceWith(stream);
  const file = recording.stop();
  expect(file.type).toBe('audio/wav');
  const bytes = new Uint8Array(await file.arrayBuffer());
  expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
  expect(new TextDecoder().decode(bytes.slice(8, 16))).toBe('WAVEfmt ');
  const header = new DataView(bytes.buffer);
  expect(header.getUint16(22, true)).toBe(1);
  expect(header.getUint32(24, true)).toBe(16000);
  expect(header.getUint16(34, true)).toBe(16);
  expect(header.getUint32(40, true)).toBe(pcm.length);
  expect(bytes.slice(44)).toEqual(pcm);
});

it('rejects an entirely silent recording and releases the microphone', async () => {
  const recording = await startWavRecording();
  capture.port.onmessage({ data: { pcm: new ArrayBuffer(640), level: 0 } });
  expect(() => recording.stop()).toThrow('没有录到声音');
  expect(stopMicrophoneStream).toHaveBeenCalledExactlyOnceWith(stream);
});

it('keeps even one quiet frame surrounded by silence', async () => {
  const recording = await startWavRecording();
  const silence = { data: { pcm: new ArrayBuffer(640), level: 0 } };
  capture.port.onmessage(silence);
  const pcm = new ArrayBuffer(640);
  new DataView(pcm).setInt16(0, 1, true);
  capture.port.onmessage({ data: { pcm, level: 1 / 32768 / Math.sqrt(320) } });
  capture.port.onmessage(silence);
  expect(recording.stop().size).toBe(44 + 3 * 640);
});

it('releases the audio context on cancel even while permission is pending and stops any late stream', async () => {
  let grant;
  openMicrophone.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  const controller = new AbortController();
  const pending = startWavRecording({ signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(context.close).toHaveBeenCalledOnce();
  grant(stream);
  await Promise.resolve();
  expect(stopMicrophoneStream).toHaveBeenCalledExactlyOnceWith(stream);
});
