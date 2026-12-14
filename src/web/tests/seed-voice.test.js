import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeedVoice } from '../src/lib/seed-voice.js';
import { openMicrophone, stopMicrophoneStream } from '../src/lib/realtime-web-rtc.js';

vi.mock('../src/lib/realtime-web-rtc.js', () => ({
  openMicrophone: vi.fn(), stopMicrophoneStream: vi.fn(),
}));

let context, capture, socket, stream, track, sources, input;
let onEvent, onAudioLevel, onError, voice;

beforeEach(() => {
  sources = [];
  input = { connect: vi.fn(), disconnect: vi.fn() };
  track = {};
  stream = { getAudioTracks: () => [track] };
  openMicrophone.mockResolvedValue(stream);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('AudioContext', class {
    constructor() {
      context = this;
      this.destination = {};
      this.currentTime = 1;
      this.state = 'suspended';
      this.resume = vi.fn(async () => { this.state = 'running'; });
      this.audioWorklet = { addModule: vi.fn().mockResolvedValue() };
      this.close = vi.fn().mockResolvedValue();
    }
    createMediaStreamSource() { return input; }
    createBuffer(channels, size, rate) {
      const samples = new Float32Array(size);
      return { duration: size / rate, rate, getChannelData: () => samples };
    }
    createBufferSource() {
      const source = { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() };
      sources.push(source);
      return source;
    }
  });
  vi.stubGlobal('AudioWorkletNode', class {
    constructor() {
      capture = this;
      this.port = { close: vi.fn(), postMessage: vi.fn(() => this.port.onmessage({ data: 'flushed' })) };
      this.connect = vi.fn();
      this.disconnect = vi.fn();
    }
  });
  vi.stubGlobal('WebSocket', class {
    constructor(url) {
      socket = this;
      this.url = url;
      this.bufferedAmount = 0;
      this.send = vi.fn();
      this.close = vi.fn();
    }
    event(message) { this.onmessage({ data: JSON.stringify(message) }); }
  });
  onEvent = vi.fn(); onAudioLevel = vi.fn(); onError = vi.fn();
  voice = createSeedVoice({ onEvent, onAudioLevel, onError });
});

afterEach(() => { voice.close(); vi.unstubAllGlobals(); socket = null; });

async function open(options = { owner: 'legacy-token' }) {
  await voice.prepareMicrophone();
  const ready = voice.connect('41', options);
  await Promise.resolve();
  socket.onopen();
  return { ready };
}

describe('浏览器实时语音连接', () => {
  it('预授权只申请一次；同源握手只在首帧传公开登录标识与续播字段；ready 后才上传', async () => {
    await Promise.all([voice.prepareMicrophone(), voice.prepareMicrophone()]);
    expect(openMicrophone).toHaveBeenCalledExactlyOnceWith({ requireRtc: false });
    const id = 'a'.repeat(64);
    const { ready } = await open({ owner: 'cookie:' + id, resume_kind: 'home_return',
      resume_request_id: 'r', resume_message_id: 'm', other: 'ignored' });
    expect(socket.url).toBe('ws://localhost/api/interviews/41/voice/ws');
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({
      type: 'start', session_id: id, resume_kind: 'home_return', resume_request_id: 'r', resume_message_id: 'm',
    });
    expect(input.connect).not.toHaveBeenCalled();
    const pcm = new ArrayBuffer(640);
    capture.port.onmessage({ data: { pcm, level: 0.3 } });
    expect(socket.send).toHaveBeenCalledTimes(1);
    socket.event({ type: 'ready' });
    await ready;
    expect(input.connect).toHaveBeenCalledWith(capture);
    capture.port.onmessage({ data: { pcm, level: 0.3, playbackLevel: 0 } });
    expect(socket.send).toHaveBeenLastCalledWith(pcm);
    expect(onAudioLevel).toHaveBeenLastCalledWith(0.3, 0);
    expect(onEvent).toHaveBeenCalledWith({ type: 'ready' });
  });

  it('旧登录 token 只进首帧，PCM 按 24kHz 排队，interrupt 清空已排音频', async () => {
    const { ready } = await open();
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({ type: 'start', token: 'legacy-token' });
    expect(socket.url).not.toContain('legacy-token');
    socket.event({ type: 'ready' });
    await ready;
    const pcm = new ArrayBuffer(960);
    new DataView(pcm).setInt16(0, -16384, true);
    socket.onmessage({ data: pcm });
    socket.onmessage({ data: pcm });
    expect(sources[0].buffer.rate).toBe(24000);
    expect(sources[0].connect.mock.calls).toEqual([[context.destination], [capture, 0, 1]]);
    expect(sources[0].buffer.getChannelData(0)[0]).toBe(-0.5);
    expect(sources[1].start).toHaveBeenCalledWith(1.02);
    socket.event({ type: 'interrupt' });
    expect(sources.every(s => s.stop.mock.calls.length === 1)).toBe(true);
    socket.onmessage({ data: pcm });
    expect(sources[2].start).toHaveBeenCalledWith(1);
  });

  it('照片续聊在 ready 前不上行麦克风，播报片段都接入回声参考', async () => {
    const { ready } = await open();
    const pcm = new ArrayBuffer(640);
    capture.port.onmessage({ data: { pcm, level: 0.3 } });
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(input.connect).not.toHaveBeenCalled();
    socket.event({ type: 'ready', photo: true }); await ready;
    socket.event({ type: 'speaking' });
    socket.onmessage({ data: new ArrayBuffer(960) });
    expect(sources[0].connect.mock.calls).toEqual([[context.destination], [capture, 0, 1]]);
    capture.port.onmessage({ data: { pcm, level: 0.3 } });
    expect(socket.send).toHaveBeenLastCalledWith(pcm);
    socket.event({ type: 'interrupt' });
    socket.onmessage({ data: new ArrayBuffer(960) });
    expect(sources[1].connect.mock.calls).toEqual([[context.destination], [capture, 0, 1]]);
  });

  it('服务端要先播开场时，开场播完才上行麦克风', async () => {
    const { ready } = await open();
    const pcm = new ArrayBuffer(640);
    socket.event({ type: 'ready', opening: true }); await ready;
    const sent = socket.send.mock.calls.length;
    capture.port.onmessage({ data: { pcm, level: 0.3 } });
    expect(socket.send).toHaveBeenCalledTimes(sent);
    expect(onAudioLevel).not.toHaveBeenCalled();
    socket.event({ type: 'speaking' });
    socket.onmessage({ data: new ArrayBuffer(960) });
    capture.port.onmessage({ data: { pcm, level: 0.3, playbackLevel: 0.12 } });
    expect(socket.send).toHaveBeenCalledTimes(sent);
    expect(onAudioLevel).toHaveBeenLastCalledWith(0, 0.12);
    sources[0].onended();
    capture.port.onmessage({ data: { pcm, level: 0.3, playbackLevel: 0 } });
    expect(onAudioLevel).toHaveBeenLastCalledWith(0.3, 0);
    expect(socket.send).toHaveBeenCalledTimes(sent + 1);
    expect(socket.send).toHaveBeenLastCalledWith(pcm);
  });

  it.each(['listening', 'interrupt'])('暂停续聊开场与%s后的新播报都接入回声参考', async signal => {
    const { ready } = await open({ owner: 'legacy-token', resume_kind: 'pause_continue', resume_message_id: '7' });
    socket.event({ type: 'ready' }); await ready;
    socket.event({ type: 'speaking' });
    const pcm = new ArrayBuffer(960);
    socket.onmessage({ data: pcm });
    expect(sources[0].connect.mock.calls).toEqual([[context.destination], [capture, 0, 1]]);
    expect(input.connect).toHaveBeenCalledWith(capture);
    socket.event({ type: signal });
    socket.event({ type: 'speaking' });
    socket.onmessage({ data: pcm });
    expect(sources[1].connect.mock.calls).toEqual([[context.destination], [capture, 0, 1]]);
  });

  it('获取麦克风改变音频状态时再次恢复，运行后才允许拨号', async () => {
    let grant, resume;
    openMicrophone.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    const preparing = voice.prepareMicrophone();
    expect(context.resume).toHaveBeenCalledOnce();
    context.state = 'interrupted';
    context.resume.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    grant(stream); await Promise.resolve();
    expect(context.resume).toHaveBeenCalledTimes(2);
    expect(input.connect).not.toHaveBeenCalled();
    context.state = 'running'; resume();
    await preparing;
  });

  it('中断时只发起一次恢复，保留待播声音，最后一段结束后再提示小暖在听', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    const pcm = new ArrayBuffer(960);
    socket.event({ type: 'speaking' });
    socket.onmessage({ data: pcm });
    let resume;
    context.resume.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    context.state = 'interrupted'; context.onstatechange();
    socket.onmessage({ data: pcm });
    socket.event({ type: 'listening' });
    expect(context.resume).toHaveBeenCalledTimes(2);
    expect(sources.every(source => source.stop.mock.calls.length === 0)).toBe(true);
    context.state = 'running'; context.onstatechange(); resume(); await Promise.resolve();
    sources[0].onended();
    expect(onEvent).not.toHaveBeenCalledWith({ type: 'listening' });
    sources[1].onended();
    expect(onEvent).toHaveBeenLastCalledWith({ type: 'listening' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('迟到的播放结束不覆盖新一轮说话、真正打断或主动停止', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    const queue = () => {
      socket.onmessage({ data: new ArrayBuffer(960) });
      socket.event({ type: 'listening' });
      return sources.at(-1).onended;
    };
    const oldEnd = queue();
    socket.event({ type: 'speaking' }); oldEnd();
    expect(onEvent).toHaveBeenLastCalledWith({ type: 'speaking' });
    const interruptedEnd = queue();
    socket.event({ type: 'interrupt' }); interruptedEnd();
    expect(onEvent).toHaveBeenLastCalledWith({ type: 'interrupt' });
    const stoppedEnd = queue();
    const stopped = voice.stop();
    stoppedEnd(); socket.event({ type: 'listening' });
    expect(onEvent).not.toHaveBeenCalledWith({ type: 'listening' });
    socket.event({ type: 'stopped' }); await stopped;
  });

  it('系统没有恢复且不发状态事件时，收到音频仍会尝试恢复并在有界时间内提示重试', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    vi.useFakeTimers();
    context.state = 'suspended';
    context.resume.mockImplementationOnce(() => new Promise(() => {}));
    socket.onmessage({ data: new ArrayBuffer(960) });
    expect(context.resume).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0].message).toContain('重试');
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('获取麦克风后系统不允许播放时，拨号会在有界时间内失败并释放设备', async () => {
    vi.useFakeTimers();
    openMicrophone.mockImplementationOnce(async () => {
      context.state = 'interrupted';
      context.resume.mockImplementation(() => new Promise(() => {}));
      return stream;
    });
    const failed = expect(voice.connect('41', { owner: 'legacy' })).rejects.toThrow('重试');
    await vi.advanceTimersByTimeAsync(5000); await failed;
    expect(stopMicrophoneStream).toHaveBeenCalledWith(stream);
    expect(socket).toBeNull();
  });

  it('音频设备暂时拒绝恢复，稍后再次恢复后仍然保留原来的播放', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    vi.useFakeTimers();
    socket.onmessage({ data: new ArrayBuffer(960) });
    context.state = 'interrupted';
    context.resume.mockRejectedValueOnce(new Error('暂时占用'));
    context.onstatechange();
    await vi.advanceTimersByTimeAsync(650);
    expect(context.state).toBe('running');
    expect(sources[0].stop).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('人工暂停后，迟到的状态事件、恢复回调和超时都不能重启通话', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    vi.useFakeTimers();
    const lateStateChange = context.onstatechange;
    let resume;
    context.resume.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    context.state = 'suspended'; lateStateChange();
    const stopped = voice.stop();
    lateStateChange(); resume();
    await vi.advanceTimersByTimeAsync(4500);
    expect(context.resume).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    socket.event({ type: 'stopped' }); await stopped;
  });

  it('挂断立即释放声音资源并保留连接，直到收到最后字幕与停止确认', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    const stopped = voice.stop();
    expect(voice.stop()).toBe(stopped);
    expect(JSON.parse(socket.send.mock.lastCall[0])).toEqual({ type: 'stop' });
    expect(context.close).toHaveBeenCalledOnce();
    expect(stopMicrophoneStream).toHaveBeenCalledExactlyOnceWith(stream);
    expect(capture.port.close).toHaveBeenCalledOnce();
    expect(socket.close).not.toHaveBeenCalled();
    const last = { type: 'caption', role: 'user', text: '最后一句' };
    socket.event(last);
    socket.event({ type: 'stopped' });
    await stopped;
    expect(onEvent).toHaveBeenCalledWith(last);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('挂断请求无响应时报告连接超时', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    vi.useFakeTimers();
    capture.port.postMessage.mockImplementationOnce(() => {});
    const failed = expect(voice.stop()).rejects.toThrow('请求超时');
    await vi.advanceTimersByTimeAsync(13000);
    await failed;
    expect(socket.send.mock.calls.slice(1)).toEqual([[JSON.stringify({ type: 'stop' })]]);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('服务端主动正常停止会通知页面退出通话', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    socket.event({ type: 'stopped' });
    expect(onEvent).toHaveBeenLastCalledWith({ type: 'stopped' });
    expect(onError).not.toHaveBeenCalled();
    expect(stopMicrophoneStream).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('等待保存期间断线，挂断操作拒绝且不报告保存成功', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    const stopped = voice.stop();
    socket.onclose();
    await expect(stopped).rejects.toThrow('语音连接已中断');
    expect(onEvent).not.toHaveBeenCalledWith({ type: 'stopped' });
  });

  it('用户停止时兼容旧服务返回的尾音未确认状态', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    const stopped = voice.stop();
    socket.event({ type: 'error', status: 503, code: 'VOICE_TAIL_UNCONFIRMED', message: '末句待核对' });
    await stopped;
    expect(onError).not.toHaveBeenCalled();
  });

  it('停止麦克风后先送缓冲的尾帧，再发停止请求', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    capture.port.postMessage.mockImplementationOnce(() => {});
    const stopped = voice.stop();
    expect(stopMicrophoneStream).toHaveBeenCalledWith(stream);
    expect(capture.port.postMessage).toHaveBeenCalledWith('flush');
    const tail = new ArrayBuffer(640);
    capture.port.onmessage({ data: { pcm: tail, level: 0.001 } });
    capture.port.onmessage({ data: 'flushed' });
    expect(socket.send.mock.calls.slice(1)).toEqual([[tail], [JSON.stringify({ type: 'stop' })]]);
    socket.event({ type: 'stopped' }); await stopped;
  });

  it('不安全页面、缺少工作线程、非法访谈编号均在打开麦克风前拒绝', async () => {
    await expect(voice.connect('../1', { owner: 'legacy' })).rejects.toThrow('编号无效');
    vi.stubGlobal('isSecureContext', false);
    await expect(createSeedVoice().prepareMicrophone()).rejects.toThrow('HTTPS');
    vi.stubGlobal('isSecureContext', true);
    const close = vi.fn().mockResolvedValue();
    vi.stubGlobal('AudioContext', class { constructor() { this.close = close; } });
    await expect(createSeedVoice().prepareMicrophone()).rejects.toThrow('实时采音');
    expect(close).toHaveBeenCalledOnce();
    expect(openMicrophone).not.toHaveBeenCalled();
  });

  it('离开页面时尽力发送停止指令，无须等待确认', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    await voice.stop({ unload: true });
    expect(JSON.parse(socket.send.mock.lastCall[0])).toEqual({ type: 'stop' });
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('握手失败把 HTTP 状态交回拨号处，并释放麦克风', async () => {
    const { ready } = await open();
    socket.event({ type: 'error', status: 403, message: '请重新登录' });
    await expect(ready).rejects.toMatchObject({ status: 403, message: '请重新登录' });
    expect(stopMicrophoneStream).toHaveBeenCalledWith(stream);
    expect(onError).not.toHaveBeenCalled();
  });

  it('运行中上行拥堵立即停止，错误只通知一次', async () => {
    const { ready } = await open();
    socket.event({ type: 'ready' }); await ready;
    socket.bufferedAmount = 1024 * 1024;
    capture.port.onmessage({ data: { pcm: new ArrayBuffer(640), level: 0.5 } });
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0].message).toContain('网络');
    expect(socket.close).toHaveBeenCalledOnce();
    expect(stopMicrophoneStream).toHaveBeenCalledOnce();
  });

  it('授权等待中取消会立即结束准备，并在迟到的授权返回时释放设备', async () => {
    let grant;
    openMicrophone.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    const waiting = voice.prepareMicrophone();
    voice.close();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    grant(stream); await Promise.resolve();
    expect(stopMicrophoneStream).toHaveBeenCalledExactlyOnceWith(stream);
    expect(socket).toBeNull();
  });
});

function captureFrames(deviceRate) {
  const worklet = readFileSync('src/lib/seed-voice-capture.js', 'utf8');
  let Processor;
  runInNewContext(worklet, {
    sampleRate: deviceRate, AudioWorkletProcessor: class { port = {}; }, registerProcessor: (_, Ctor) => { Processor = Ctor; },
  });
  const node = new Processor();
  const frames = [];
  node.port.postMessage = frame => frames.push(frame);
  return { node, frames };
}

it('采音工作线程按实际放音计算独立的音量，播放参考断开后归零', () => {
  const { node, frames } = captureFrames(48000);
  const mic = new Float32Array(960).fill(0.125);
  const playback = new Float32Array(960).fill(0.25).fill(-0.25, 480);
  node.process([[mic], [playback]]);
  node.process([[mic]]);
  expect(frames[0]).toMatchObject({ level: 0.125, playbackLevel: 0.25 });
  expect(frames[1]).toMatchObject({ level: 0.125, playbackLevel: 0 });
});

it.each([44100, 48000])('采音工作线程在 %d Hz 跨渲染块生成 20ms 的小端 PCM 帧', deviceRate => {
  const { node, frames } = captureFrames(deviceRate);
  const samples = new Float32Array(deviceRate / 10).fill(-0.5);
  for (let i = 0; i < samples.length; i += 128) node.process([[samples.subarray(i, i + 128)]]);
  expect(frames).toHaveLength(5);
  for (const { pcm, level } of frames) {
    expect(pcm.byteLength).toBe(640);
    expect(new DataView(pcm).getInt16(0, true)).toBe(-16384);
    expect(level).toBeCloseTo(0.5);
  }
  node.process([[new Float32Array(deviceRate / 100).fill(0.001)]]);
  node.port.onmessage({ data: 'flush' });
  expect(frames).toHaveLength(7);
  const tail = new DataView(frames[5].pcm);
  expect(tail.getInt16(159 * 2, true)).toBe(33);
  expect(tail.getInt16(160 * 2, true)).toBe(0);
  expect(frames[6]).toBe('flushed');
});
