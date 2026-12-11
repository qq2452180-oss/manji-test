const { getToken, wsUrl } = require('./api');

const FRAME_BYTES = 640; // mono PCM16, 16 kHz, 20 ms per server frame
const PLAYBACK_RATE = 24000;
const CONNECT_TIMEOUT = 30000;
const STOP_TIMEOUT = 12000;
const OUTPUT_RESUME_TIMEOUT = 4000;
const RECORDING_DURATION = 600000;
const MAX_PENDING_BYTES = 64000;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// RecorderManager is global and its event API only provides on* methods.
// Keep one subscription for the lifetime of the app, including across page hides.
let recorder;
let recordingOwner;
function claimRecorder(owner) {
  if (recordingOwner) throw new Error('上一段录音正在结束，请稍后重试。');
  if (!recorder) {
    recorder = wx.getRecorderManager();
    recorder.onStart(() => { if (recordingOwner) recordingOwner.started(); });
    recorder.onFrameRecorded(event => { if (recordingOwner) recordingOwner.frame(event.frameBuffer); });
    recorder.onInterruptionBegin(() => { if (recordingOwner) recordingOwner.interrupted(); });
    recorder.onStop(() => {
      const current = recordingOwner;
      recordingOwner = null;
      if (current) current.ended();
    });
    recorder.onError(() => {
      const current = recordingOwner;
      recordingOwner = null;
      if (current) current.failed();
    });
  }
  recordingOwner = owner;
  try {
    const device = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : {};
    recorder.start({
      duration: RECORDING_DURATION, sampleRate: 16000, numberOfChannels: 1, encodeBitRate: 48000,
      format: 'PCM', frameSize: 1, audioMode: 'voiceChat',
      audioSource: device.platform === 'android' ? 'voice_communication' : 'auto',
    });
  } catch (error) {
    recordingOwner = null;
    throw error;
  }
}

function microphonePermission() {
  return new Promise((resolve, reject) => wx.authorize({
    scope: 'scope.record', success: resolve,
    fail: () => reject(new Error('需要麦克风权限。请在小程序设置中允许录音后重试。')),
  }));
}

function createVoice({ interviewId, onEvent = () => {}, onState = () => {}, onError = () => {} }) {
  let starting, stopping, terminalError, ready = false, closed = false, disposed = false;
  let socket, context, timer, ownerToken, startFrame, pendingBytes = 0, stopSent = false;
  let tail = new Uint8Array(0), playUntil = 0, pendingListening = false;
  // 首段播报（已保存的首问/恢复开场）期间不上行麦克风：外放时喇叭声会被
  // 服务端判停当成用户插话，把整段开场取消掉。播完立即恢复。
  let openingHold = false, openingTimer;
  let resumeAttempt = null, recordingSince = 0;
  const sources = new Set();

  function state(value) { if (!disposed) onState(value); }
  function emit(event) { if (!disposed) onEvent(event); }

  function releaseOpeningHold() {
    openingHold = false;
    clearTimeout(openingTimer);
  }

  function clearPlayback() {
    releaseOpeningHold();
    pendingListening = false;
    for (const source of sources) {
      source.onended = null;
      try { source.stop(); } catch { /* Already ended. */ }
      source.disconnect();
    }
    sources.clear();
    playUntil = 0;
  }

  function releaseRecorder() {
    if (recordingOwner === microphone) recorder.stop();
  }

  function finish(error) {
    if (closed) return;
    closed = true;
    terminalError = error;
    clearTimeout(timer);
    releaseOpeningHold();
    if (resumeAttempt) { clearTimeout(resumeAttempt.timer); resumeAttempt = null; }
    releaseRecorder();
    clearPlayback();
    if (context) {
      context.onstatechange = null;
      Promise.resolve(context.close()).catch(() => {});
      context = null;
    }
    if (socket) { socket.close({}); socket = null; }
    if (error) {
      if (starting) starting.reject(error);
      if (stopping) stopping.reject(error);
      state('error');
      if (!disposed) onError(error);
    } else {
      if (stopping) stopping.resolve();
      state('stopped');
    }
  }

  function sendStopWhenDrained() {
    if (!stopping || closed || !ready || recordingOwner === microphone || pendingBytes || stopSent) return;
    stopSent = true;
    socket.send({ data: JSON.stringify({ type: 'stop' }), fail: () => finish(new Error('停止请求发送失败，请重新读取访谈记录。')) });
  }

  function sendPcm(buffer) {
    pendingBytes += buffer.byteLength;
    if (pendingBytes > MAX_PENDING_BYTES) throw new Error('语音网络拥堵，请重新连接。');
    socket.send({
      data: buffer,
      success() { pendingBytes -= buffer.byteLength; sendStopWhenDrained(); },
      fail() { finish(new Error('录音发送失败，请重新读取访谈记录。')); },
    });
  }

  function capture(buffer) {
    if (!ready || closed || stopSent || !buffer || !buffer.byteLength || openingHold) return;
    const bytes = new Uint8Array(tail.length + buffer.byteLength);
    bytes.set(tail);
    bytes.set(new Uint8Array(buffer), tail.length);
    let offset = 0;
    while (offset + FRAME_BYTES <= bytes.length && !closed) {
      sendPcm(bytes.buffer.slice(offset, offset + FRAME_BYTES));
      offset += FRAME_BYTES;
    }
    tail = bytes.slice(offset);
  }

  function play(pcm) {
    if (stopping || !ready) return;
    if (!(pcm instanceof ArrayBuffer) || !pcm.byteLength || pcm.byteLength % 2) throw new Error('收到的语音分片格式无效。');
    const samples = pcm.byteLength / 2;
    const startAt = Math.max(context.currentTime, playUntil);
    if (startAt - context.currentTime + samples / PLAYBACK_RATE > 60 || sources.size >= 4096) {
      throw new Error('待播放语音过长，请重新连接。');
    }
    const buffer = context.createBuffer(1, samples, PLAYBACK_RATE);
    const output = buffer.getChannelData(0), input = new DataView(pcm);
    for (let i = 0; i < samples; i++) output[i] = input.getInt16(i * 2, true) / 32768;
    if (openingHold) clearTimeout(openingTimer);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    sources.add(source);
    source.onended = () => {
      if (!sources.delete(source)) return;
      source.disconnect();
      if (!sources.size) releaseOpeningHold();
      if (!sources.size && pendingListening && !stopping && !closed) {
        pendingListening = false;
        state('listening');
        emit({ type: 'listening' });
      }
    };
    source.start(startAt);
    playUntil = startAt + samples / PLAYBACK_RATE;
  }

  function receive(data) {
    if (closed) return;
    if (typeof data !== 'string') { play(data); return; }
    const event = JSON.parse(data);
    if (event.type === 'error') {
      const error = new Error(event.message || '语音服务暂时不可用。');
      error.status = event.status;
      finish(error);
      return;
    }
    if (event.type === 'stopped') {
      if (!ready) throw new Error('语音尚未接通，请重试。');
      if (event.reason === 'frame_idle') emit({ type: 'recording.ended', message: '录音传输已中断，可以继续讲述。' });
      finish();
      emit(event);
      return;
    }
    if (stopping && event.type !== 'turn.saved') return;
    if (event.type === 'ready') {
      clearTimeout(timer);
      if (event.opening === true) {
        openingHold = true;
        clearTimeout(openingTimer);
        // 开场没真正播出来时也要把麦克风放出来。
        openingTimer = setTimeout(releaseOpeningHold, 5000);
      }
      ready = true;
      state('listening');
      starting.resolve();
    } else if (event.type === 'speaking') {
      pendingListening = false;
      state('speaking');
    } else if (event.type === 'listening') {
      if (sources.size) { pendingListening = true; return; }
      state('listening');
    } else if (event.type === 'interrupt') {
      clearPlayback();
      state('listening');
    }
    emit(event);
  }

  function connect() {
    if (closed) { releaseRecorder(); return; }
    try {
      recordingSince = Date.now();
      if (getToken() !== ownerToken) throw new Error('登录状态已变化，请重新打开访谈。');
      socket = wx.connectSocket({
        url: wsUrl('/api/interviews/' + interviewId + '/voice/mini-ws'),
        header: { Authorization: 'Bearer ' + ownerToken },
        fail: () => finish(new Error('语音连接失败，请检查网络后重试。')),
      });
      socket.onOpen(() => {
        if (closed) return;
        socket.send({ data: JSON.stringify(startFrame), fail: () => finish(new Error('语音连接失败，请重试。')) });
      });
      socket.onMessage(({ data }) => {
        try { receive(data); } catch (error) { finish(error); }
      });
      socket.onError(() => finish(new Error('语音连接中断，请重新读取访谈记录。')));
      socket.onClose(() => finish(new Error('语音连接已断开，请重新读取访谈记录。')));
    } catch (error) { finish(error); }
  }

  const microphone = {
    started: connect,
    frame(buffer) {
      try { capture(buffer); } catch (error) { finish(error); }
    },
    ended() {
      if (closed) return;
      try {
        if (!ready) { finish(new Error('录音在接通前已结束，请重试。')); return; }
        // Pad the last partial frame so the last syllable is sent before stop.
        if (tail.length) {
          const padded = new Uint8Array(FRAME_BYTES);
          padded.set(tail);
          tail = new Uint8Array(0);
          sendPcm(padded.buffer);
        }
        // RecorderManager also stops itself when its recording duration expires.
        if (!stopping) {
          const reachedLimit = Date.now() - recordingSince >= RECORDING_DURATION - 1000;
          emit({ type: 'recording.ended', message: reachedLimit
            ? '本段录音已到 10 分钟，保存后可继续讲述。' : '录音已结束，保存后可继续讲述。' });
          stop().catch(() => {});
        }
        sendStopWhenDrained();
      } catch (error) { finish(error); }
    },
    interrupted() {
      if (closed || stopping) return;
      emit({ type: 'recording.ended', message: '录音被系统中断，保存后可继续讲述。' });
      stop().catch(() => {});
    },
    failed() { finish(new Error('麦克风录音失败，请检查录音权限后重试。')); },
  };

  function pauseForOutputLoss() {
    if (closed || stopping) return;
    if (!ready) { finish(new Error('语音播放未就绪，请重试。')); return; }
    emit({ type: 'recording.ended', message: '语音播放被中断，保存后可继续讲述。' });
    stop().catch(() => {});
  }

  function start(options = {}) {
    if (closed || disposed) return Promise.reject(terminalError || new Error('语音连接已关闭。'));
    if (starting) return starting.promise;
    starting = deferred();
    state('connecting');
    (async () => {
      if (!/^[1-9]\d*$/.test(String(interviewId))) throw new Error('访谈编号无效。');
      ownerToken = getToken();
      if (!ownerToken) throw new Error('请先登录后开始语音讲述。');
      if (typeof wx.createWebAudioContext !== 'function') throw new Error('请升级微信后再开始语音讲述。');
      await microphonePermission();
      if (closed) return;
      startFrame = { type: 'start' };
      for (const key of ['resume_kind', 'resume_message_id', 'resume_request_id']) {
        if (options[key] != null) startFrame[key] = options[key];
      }
      timer = setTimeout(() => finish(new Error('语音连接超时，请重试。')), CONNECT_TIMEOUT);
      context = wx.createWebAudioContext();
      if (context.state === 'suspended') await context.resume();
      if (closed) return;
      // Some devices suspend the output when RecorderManager takes the microphone.
      const output = context;
      output.onstatechange = () => {
        if (closed || stopping || output.state !== 'suspended' || resumeAttempt) return;
        const attempt = {};
        resumeAttempt = attempt;
        // A native resume may never settle when focus was taken by another app.
        // Stop sampling and settle the transcript if output cannot be restored.
        function settled() {
          if (resumeAttempt !== attempt) return;
          clearTimeout(attempt.timer);
          resumeAttempt = null;
          if (!closed && !stopping && output.state !== 'running') pauseForOutputLoss();
        }
        attempt.timer = setTimeout(settled, OUTPUT_RESUME_TIMEOUT);
        Promise.resolve().then(() => {
          if (!closed && !stopping) return output.resume();
        }).then(settled, settled);
      };
      if (!closed) claimRecorder(microphone);
    })().catch(finish);
    return starting.promise;
  }

  function stop() {
    if (closed) return terminalError ? Promise.reject(terminalError) : Promise.resolve();
    if (stopping) return stopping.promise;
    if (!ready) {
      const error = new Error('语音尚未接通，连接已取消。');
      finish(error);
      return Promise.reject(error);
    }
    stopping = deferred();
    state('stopping');
    clearTimeout(timer);
    timer = setTimeout(() => finish(new Error('通话结束请求超时，请重试。')), STOP_TIMEOUT);
    clearPlayback();
    releaseRecorder();
    sendStopWhenDrained();
    return stopping.promise;
  }

  function dispose() {
    disposed = true;
    return closed ? Promise.resolve() : stop().catch(() => {});
  }

  return { start, stop, dispose };
}

module.exports = { createVoice };
