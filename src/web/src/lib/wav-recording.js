import captureUrl from './seed-voice-capture.js?url&no-inline';
import { openMicrophone, stopMicrophoneStream } from './realtime-web-rtc.js';

const SAMPLE_RATE = 16000;
const MAX_PCM_BYTES = 5 * 60 * SAMPLE_RATE * 2;

function wavBlob(frames, size) {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const tag = (offset, text) => new Uint8Array(header, offset, 4).set(new TextEncoder().encode(text));
  tag(0, 'RIFF');
  view.setUint32(4, 36 + size, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, size, true);
  return new Blob([header, ...frames], { type: 'audio/wav' });
}

export async function startWavRecording({ signal, onInterrupted } = {}) {
  signal?.throwIfAborted();
  const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Audio || !globalThis.AudioWorkletNode) throw new Error('当前浏览器无法录音，请用支持录音的浏览器打开本页。');

  const context = new Audio();
  let stream, input, capture, rejectStart;
  let released = false, frames = [], size = 0, heardSound = false;

  function releaseMicrophone() {
    if (released) return;
    released = true;
    context.onstatechange = null;
    if (capture) {
      capture.port.onmessage = null;
      capture.port.close();
      capture.disconnect();
    }
    input?.disconnect();
    if (stream) {
      for (const track of stream.getAudioTracks()) track.onended = null;
      stopMicrophoneStream(stream);
    }
    context.close().catch(() => {});
  }

  function cancel() {
    releaseMicrophone();
    signal?.removeEventListener('abort', cancel);
    frames = [];
    size = 0;
    heardSound = false;
    rejectStart?.(new DOMException('录音已取消。', 'AbortError'));
  }

  function interrupt(message) {
    if (released) return;
    releaseMicrophone();
    onInterrupted?.(message);
  }

  async function prepare() {
    if (!context.audioWorklet?.addModule) throw new Error('当前浏览器无法录音，请用支持录音的浏览器打开本页。');
    // Start audio within the original button gesture, before the permission dialog.
    await Promise.all([
      context.resume(),
      context.audioWorklet.addModule(captureUrl),
      openMicrophone({ requireRtc: false }).then(granted => {
        if (released) stopMicrophoneStream(granted);
        else stream = granted;
      }),
    ]);
    if (released) return;
    const track = stream.getAudioTracks()[0];
    if (track.readyState === 'ended' || context.state !== 'running') throw new Error('麦克风未能开启，请重试。');
    capture = new AudioWorkletNode(context, 'seed-voice-capture', {
      channelCount: 1, channelCountMode: 'explicit',
    });
    capture.port.onmessage = ({ data }) => {
      if (released) return;
      frames.push(data.pcm);
      size += data.pcm.byteLength;
      if (data.level > 0) heardSound = true;
      if (size >= MAX_PCM_BYTES) interrupt('已录满五分钟，点下方按钮将这段录音转成文字。');
    };
    const deviceInterrupted = () => interrupt('录音已中断，可以使用已录下的内容。');
    capture.onprocessorerror = deviceInterrupted;
    track.onended = deviceInterrupted;
    context.onstatechange = () => { if (context.state !== 'running') deviceInterrupted(); };
    input = context.createMediaStreamSource(stream);
    input.connect(capture);
    capture.connect(context.destination); // The capture worklet outputs silence.
  }

  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([prepare(), new Promise((_, reject) => { rejectStart = reject; })]);
  } catch (error) {
    cancel();
    throw error;
  } finally {
    rejectStart = null;
  }

  return {
    stop() {
      const result = heardSound ? wavBlob(frames, size) : null;
      cancel();
      if (!result) throw new Error('没有录到声音，请再说一次。');
      return result;
    },
    cancel,
  };
}
