const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: nextTick } = require('node:timers/promises');

function device(t) {
  const recorderEvents = {}, socketEvents = {}, sent = [], sources = [], events = [], states = [], errors = [];
  const token = 't'.repeat(43);
  let params, handshake, recording = false, holdWrites = false;
  const writes = [];
  const mic = {
    onStart(fn) { recorderEvents.start = fn; },
    onFrameRecorded(fn) { recorderEvents.frame = fn; },
    onInterruptionBegin(fn) { recorderEvents.interrupt = fn; },
    onStop(fn) { recorderEvents.stop = fn; },
    onError(fn) { recorderEvents.error = fn; },
    start(options) { params = options; recording = true; recorderEvents.start(); },
    stop() { recording = false; }, // Native onStop/final frames arrive later.
  };
  const socket = {
    onOpen(fn) { socketEvents.open = fn; },
    onMessage(fn) { socketEvents.message = fn; },
    onClose(fn) { socketEvents.close = fn; },
    onError(fn) { socketEvents.error = fn; },
    send({ data, success }) {
      sent.push(data);
      if (success) { if (holdWrites) writes.push(success); else success(); }
    },
    close() {},
  };
  const context = {
    currentTime: 0, destination: {}, state: 'running',
    createBuffer(channels, samples, rate) {
      assert.equal(channels, 1);
      assert.equal(rate, 24000);
      const data = new Float32Array(samples);
      return { getChannelData: () => data };
    },
    createBufferSource() {
      const source = { connect() {}, start(at) { this.at = at; }, stop() { this.stopped = true; }, disconnect() {} };
      sources.push(source);
      return source;
    },
    close() { this.closed = true; },
  };
  const oldWx = global.wx;
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getStorageSync: () => ({ token }),
    authorize({ success }) { success(); },
    getRecorderManager: () => mic,
    createWebAudioContext: () => context,
    connectSocket(options) { handshake = options; return socket; },
  };
  const path = require.resolve('../../miniprogram/lib/voice');
  delete require.cache[path];
  const { createVoice } = require(path);
  const voice = createVoice({ interviewId: 41, onEvent: e => events.push(e), onState: s => states.push(s), onError: e => errors.push(e) });
  t.after(() => { voice.dispose(); global.wx = oldWx; delete require.cache[path]; });
  const message = data => socketEvents.message({ data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data) });
  return {
    voice, sent, sources, events, states, errors, context, recorderEvents, socketEvents, message,
    get recording() { return recording; },
    frame(bytes) { recorderEvents.frame({ frameBuffer: Uint8Array.from(bytes).buffer }); },
    blockWrites() { holdWrites = true; },
    flushWrites() { holdWrites = false; while (writes.length) writes.shift()(); },
    async connect() {
      const joined = voice.start({ resume_kind: 'home_return', token: 'ignore' });
      await nextTick();
      assert.equal(params.format, 'PCM');
      assert.equal(params.sampleRate, 16000);
      assert.equal(params.duration, 600000);
      assert.ok(handshake.url.endsWith('/api/interviews/41/voice/mini-ws'));
      assert.ok(!handshake.url.includes(token));
      assert.equal(handshake.header.Authorization, 'Bearer ' + token);
      socketEvents.open();
      assert.deepEqual(JSON.parse(sent[0]), { type: 'start', resume_kind: 'home_return' });
      message({ type: 'ready' });
      await joined;
    },
  };
}

test('sends ordered 640-byte PCM frames, drains the microphone tail and waits for the saved acknowledgement', async t => {
  const d = device(t);
  await d.connect();
  d.blockWrites();
  const input = Uint8Array.from({ length: 1700 }, (_, n) => n % 251);
  d.frame(input.slice(0, 1024));
  let saved = false;
  const stopping = d.voice.stop().then(() => { saved = true; });
  assert.equal(d.recording, false);
  d.frame(input.slice(1024)); // last native chunk after stop()
  d.recorderEvents.stop();
  assert.deepEqual(d.sent.slice(1).map(frame => frame.byteLength), [640, 640, 640]);
  const pcm = Buffer.concat(d.sent.slice(1).map(frame => Buffer.from(frame)));
  assert.deepEqual(pcm.subarray(0, 1700), Buffer.from(input));
  assert.ok(pcm.subarray(1700).every(value => value === 0));
  d.flushWrites();
  assert.deepEqual(JSON.parse(d.sent.at(-1)), { type: 'stop' });
  await nextTick();
  assert.equal(saved, false);
  d.message({ type: 'turn.saved', turn_id: 'abc' });
  d.message({ type: 'stopped' });
  await stopping;
  assert.equal(saved, true);
  assert.ok(d.context.closed);
  assert.deepEqual(d.states, ['connecting', 'listening', 'stopping', 'stopped']);
  assert.ok(d.events.some(event => event.type === 'turn.saved'));
});

test('schedules consecutive playback buffers, defers listening and clears audio on interrupt', async t => {
  const d = device(t);
  await d.connect();
  d.message({ type: 'speaking' });
  d.message(new Int16Array(480).buffer);
  d.message(new Int16Array(480).buffer);
  d.message({ type: 'listening' });
  assert.deepEqual(d.sources.map(source => source.at), [0, 0.02]);
  assert.equal(d.states.at(-1), 'speaking');
  d.sources[0].onended();
  d.sources[1].onended();
  assert.equal(d.states.at(-1), 'listening');
  d.message({ type: 'speaking' });
  d.message(new Int16Array(480).buffer);
  d.message({ type: 'interrupt' });
  assert.equal(d.sources.at(-1).stopped, true);
  assert.equal(d.states.at(-1), 'listening');
  d.message({ type: 'stopped' });
});

test('a hide stops capture and asks the server to save while suppressing late callbacks', async t => {
  const d = device(t);
  await d.connect();
  const events = d.events.slice();
  d.voice.dispose();
  assert.equal(d.recording, false);
  d.recorderEvents.stop();
  assert.equal(JSON.parse(d.sent.at(-1)).type, 'stop');
  d.message({ type: 'turn.saved', turn_id: 'late' });
  d.message({ type: 'stopped' });
  assert.deepEqual(d.events, events);
  assert.deepEqual(d.errors, []);
});

test('rejects stop on a disconnect before the server confirms the last turn', async t => {
  const d = device(t);
  await d.connect();
  const stopping = d.voice.stop();
  d.recorderEvents.stop();
  d.socketEvents.close();
  await assert.rejects(stopping, /语音连接已断开/);
  assert.equal(d.states.at(-1), 'error');
});

test('native recording duration or system stop preserves the session and allows a new call after save', async t => {
  const d = device(t);
  await d.connect();
  d.recorderEvents.stop();
  assert.ok(d.events.some(event => event.type === 'recording.ended'));
  assert.equal(JSON.parse(d.sent.at(-1)).type, 'stop');
  d.message({ type: 'stopped' });
  assert.equal(d.states.at(-1), 'stopped');
});

test('lost audio focus with a hanging native resume stops capture and saves the turn', async t => {
  const d = device(t);
  await d.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  d.context.state = 'suspended';
  d.context.resume = () => new Promise(() => {});
  d.context.onstatechange();
  await nextTick();
  t.mock.timers.tick(4000);
  assert.equal(d.recording, false);
  assert.ok(d.events.some(event => event.type === 'recording.ended'));
  d.recorderEvents.stop();
  assert.deepEqual(JSON.parse(d.sent.at(-1)), { type: 'stop' });
  d.message({ type: 'stopped' });
  assert.equal(d.states.at(-1), 'stopped');
});

test('server suspension timeout tells the user recording has stopped', async t => {
  const d = device(t);
  await d.connect();
  d.message({ type: 'stopped', reason: 'frame_idle' });
  assert.ok(d.events.some(event => event.type === 'recording.ended' && event.message.includes('录音传输已中断')));
  assert.equal(d.recording, false);
});
