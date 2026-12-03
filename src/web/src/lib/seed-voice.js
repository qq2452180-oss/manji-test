import captureUrl from './seed-voice-capture.js?url&no-inline';
import { isCookieOwner, validSessionId } from './browser-session.js';
import { openMicrophone, stopMicrophoneStream } from './realtime-web-rtc.js';
import { normalizeId } from './workflow-api.js';

const CONNECT_TIMEOUT = 30000;
const STOP_TIMEOUT = 12000;
const MAX_SEND_QUEUE = 64000;
const PLAYBACK_RATE = 24000;
const MAX_PLAYBACK_SECONDS = 60;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function startFrame(options) {
  const { owner } = options;
  if (typeof owner !== 'string' || !owner) throw new Error('请先登录后开始语音讲述。');
  const start = { type: 'start' };
  if (isCookieOwner(owner)) {
    start.session_id = owner.slice('cookie:'.length);
    if (!validSessionId(start.session_id)) throw new Error('登录状态已变化，请重新打开页面。');
  } else {
    start.token = owner;
  }
  for (const name of ['resume_kind', 'resume_message_id', 'resume_request_id']) {
    if (options[name] != null) start[name] = options[name];
  }
  return start;
}

export function createSeedVoice({ onEvent = () => {}, onAudioLevel = () => {}, onError = () => {} } = {}) {
  let context, stream, input, capture, socket;
  let preparing, joining, stopping, timer, active = false, closed = false;
  let terminalError;
  let playbackEnd = 0;
  const sources = new Set();
  const canceled = () => new DOMException('语音连接已取消。', 'AbortError');

  function clearPlayback() {
    for (const source of sources) {
      source.onended = null;
      try { source.stop(); } catch { /* The scheduled clip may have just ended. */ }
      source.disconnect();
    }
    sources.clear();
    playbackEnd = 0;
  }

  function releaseMedia() {
    active = false;
    if (capture) {
      capture.onprocessorerror = null;
      capture.port.onmessage = null;
      capture.port.close();
      capture.disconnect();
      capture = null;
    }
    input?.disconnect();
    input = null;
    if (stream) {
      for (const track of stream.getAudioTracks()) track.onended = null;
      stopMicrophoneStream(stream);
      stream = null;
    }
    clearPlayback();
    if (context) {
      context.close().catch(() => {});
      context = null;
    }
    onAudioLevel(0);
  }

  function finish(error) {
    if (closed) return;
    closed = true;
    terminalError = error;
    clearTimeout(timer);
    const report = active && !stopping && error && error.name !== 'AbortError';
    releaseMedia();
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      socket = null;
    }
    preparing?.reject(error || canceled());
    joining?.reject(error || canceled());
    if (error) stopping?.reject(error);
    else stopping?.resolve();
    if (report) onError(error);
  }

  function prepareMicrophone() {
    if (closed) return Promise.reject(terminalError || canceled());
    if (preparing) return preparing.promise;
    preparing = deferred();
    try {
      if (!globalThis.isSecureContext) {
        throw new Error('请通过 HTTPS 或本机 localhost 打开语音讲述。');
      }
      const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Audio || !globalThis.AudioWorkletNode) throw new Error('当前浏览器不支持实时采音，请升级浏览器。');
      context = new Audio();
      if (typeof context.audioWorklet?.addModule !== 'function') {
        throw new Error('当前浏览器不支持实时采音，请升级浏览器。');
      }
      // Resume inside the original click gesture, before the permissions prompt.
      const resumed = context.resume();
      const module = context.audioWorklet.addModule(captureUrl);
      const microphone = openMicrophone({ requireRtc: false }).then(granted => {
        if (closed) { stopMicrophoneStream(granted); return; }
        stream = granted;
        for (const track of stream.getAudioTracks()) {
          track.onended = () => finish(new Error('麦克风连接已中断，请重新开始讲述。'));
        }
      });
      Promise.all([resumed, module, microphone]).then(() => {
        if (closed) return;
        input = context.createMediaStreamSource(stream);
        capture = new AudioWorkletNode(context, 'seed-voice-capture', {
          channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        capture.onprocessorerror = () => finish(new Error('麦克风采音失败，请重新开始讲述。'));
        capture.port.onmessage = ({ data }) => {
          if (!active || closed) return;
          try {
            if (socket.bufferedAmount > MAX_SEND_QUEUE) throw new Error('语音网络拥堵，请重新连接。');
            socket.send(data.pcm);
            onAudioLevel(data.level);
          } catch (error) { finish(error); }
        };
        preparing.resolve();
      }).catch(finish);
    } catch (error) { finish(error); }
    return preparing.promise;
  }

  function play(pcm) {
    if (!active) return;
    if (!(pcm instanceof ArrayBuffer) || !pcm.byteLength || pcm.byteLength % 2) {
      throw new Error('收到的语音分片格式无效。');
    }
    const samples = pcm.byteLength / 2;
    const start = Math.max(context.currentTime, playbackEnd);
    if (start - context.currentTime + samples / PLAYBACK_RATE > MAX_PLAYBACK_SECONDS || sources.size >= 4096) {
      throw new Error('待播放语音过长，请重新连接。');
    }
    const buffer = context.createBuffer(1, samples, PLAYBACK_RATE);
    const output = buffer.getChannelData(0), input = new DataView(pcm);
    for (let i = 0; i < samples; i++) output[i] = input.getInt16(i * 2, true) / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    sources.add(source);
    source.onended = () => { sources.delete(source); source.disconnect(); };
    source.start(start);
    playbackEnd = start + buffer.duration;
  }

  function connect(sessionId, options = {}) {
    if (closed) return Promise.reject(terminalError || canceled());
    if (joining) return joining.promise;
    joining = deferred();
    let id, frame;
    try {
      id = normalizeId(sessionId);
      frame = startFrame(options);
    } catch (error) { finish(error); return joining.promise; }
    prepareMicrophone().then(() => {
      if (closed) return;
      const url = new URL('/api/interviews/' + id + '/voice/ws', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url.href);
      socket.binaryType = 'arraybuffer';
      timer = setTimeout(() => finish(new Error('语音连接超时，请重试。')), CONNECT_TIMEOUT);
      socket.onopen = () => {
        try { socket.send(JSON.stringify(frame)); } catch (error) { finish(error); }
      };
      socket.onmessage = ({ data }) => {
        try {
          if (typeof data !== 'string') { play(data); return; }
          const event = JSON.parse(data);
          if (event.type === 'error') {
            const error = new Error(event.message || '语音服务暂时不可用。');
            error.status = event.status;
            finish(error);
            return;
          }
          if (event.type === 'ready' && !active && !stopping) {
            clearTimeout(timer);
            capture.connect(context.destination);
            input.connect(capture);
            active = true;
            joining.resolve();
          } else if (event.type === 'interrupt') {
            clearPlayback();
          } else if (event.type === 'stopped') {
            if (!active && !stopping) throw new Error('语音连接在接通前已结束，请重试。');
            finish();
            onEvent(event);
            return;
          }
          onEvent(event);
        } catch (error) { finish(error); }
      };
      socket.onerror = socket.onclose = () => finish(new Error(stopping
        ? '语音连接已中断，尚未确认最后一段讲述已保存。' : '语音连接已中断，请检查网络后重试。'));
    }).catch(finish);
    return joining.promise;
  }

  function stop({ unload = false } = {}) {
    if (closed) return Promise.resolve();
    if (stopping) {
      if (unload) finish();
      return stopping.promise;
    }
    stopping = deferred();
    if (!active) { finish(); return stopping.promise; }
    releaseMedia();
    try {
      socket.send(JSON.stringify({ type: 'stop' }));
      if (unload) finish();
      else timer = setTimeout(() => finish(new Error('尚未确认语音讲述已保存，请刷新后核对。')), STOP_TIMEOUT);
    } catch (error) { finish(error); }
    return stopping.promise;
  }

  return { prepareMicrophone, connect, stop, close: () => finish(canceled()) };
}
