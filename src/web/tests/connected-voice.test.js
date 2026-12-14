import { beforeEach, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { useConnectedVoice } from '../src/composables/connected-voice.js';
import { createSeedVoice } from '../src/lib/seed-voice.js';

vi.mock('../src/lib/seed-voice.js', () => ({ createSeedVoice: vi.fn() }));

let transport, sync, onError, events;
beforeEach(() => {
  sessionStorage.setItem('manji.auth_token', 'member');
  transport = { prepareMicrophone: vi.fn(), connect: vi.fn().mockResolvedValue(), close: vi.fn(), stop: vi.fn().mockResolvedValue() };
  sync = vi.fn().mockResolvedValue(); onError = vi.fn();
  createSeedVoice.mockImplementation(callbacks => { events = callbacks; return transport; });
});
function setup() { return useConnectedVoice({ onSessionChange: sync, onError }); }

it('prepares capture before connecting and passes the session identity and resume options', async () => {
  const voice = setup();
  await voice.prepareMicrophone();
  expect(transport.prepareMicrophone).toHaveBeenCalledOnce();
  const resume = { resume_kind: 'pause_replay', resume_message_id: '2' };
  const first = voice.start('41', resume), second = voice.start('41', resume);
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  expect(transport.connect).toHaveBeenCalledExactlyOnceWith('41', { owner: 'member', ...resume });
  events.onEvent({ type: 'speaking' });
  events.onEvent({ type: 'caption', role: 'assistant', text: '那时您住在哪里？' });
  expect(voice.agentState.value).toBe(3);
  expect(voice.caption.value).toBe('那时您住在哪里？');
  events.onEvent({ type: 'interrupt' });
  expect(voice.caption.value).toBe('');
  expect(voice.agentState.value).toBe(1);
  events.onEvent({ type: 'turn.saved' }); await flushPromises();
  expect(sync).toHaveBeenCalledTimes(1);
  voice.dispose();
});

it('shows only the current speaker’s level and clears it on transitions, interruption and pause', async () => {
  const voice = setup(); await voice.start('41');
  events.onEvent({ type: 'ready' });
  events.onAudioLevel(0.03, 0.15);
  expect(voice.level.value).toBe(0.03);
  events.onEvent({ type: 'speaking' });
  expect(voice.level.value).toBe(0);
  events.onAudioLevel(0.03, 0.15);
  expect(voice.level.value).toBe(0.15);
  events.onAudioLevel(0.03, 0);
  expect(voice.level.value).toBe(0);
  events.onAudioLevel(0.03, 0.15);
  events.onEvent({ type: 'interrupt' });
  expect(voice.level.value).toBe(0);
  events.onAudioLevel(0.02, 0.15);
  expect(voice.level.value).toBe(0.02);
  await voice.stop();
  expect(voice.level.value).toBe(0);
});

it('waits for the final saved turn before allowing a new call', async () => {
  const voice = setup(); await voice.start('41');
  let acknowledge;
  transport.stop.mockReturnValue(new Promise(resolve => { acknowledge = resolve; }));
  const stopped = voice.stop();
  expect(voice.settling.value).toBe(true);
  expect(await voice.start('41')).toBe(false);
  expect(sync).not.toHaveBeenCalled();
  acknowledge();
  expect(await stopped).toBe(true);
  expect(voice.settling.value).toBe(false);
  expect(sync).toHaveBeenCalledTimes(1);
});

it('ignores stale startup, captions, levels and saves after the page closes', async () => {
  let accept;
  transport.connect.mockReturnValue(new Promise(resolve => { accept = resolve; }));
  const voice = setup(), connecting = voice.start('41');
  voice.dispose();
  accept();
  expect(await connecting).toBe(false);
  events.onEvent({ type: 'caption', role: 'assistant', text: '上一通' });
  events.onAudioLevel(0.4);
  events.onEvent({ type: 'turn.saved' });
  expect(voice.caption.value).toBe('');
  expect(voice.level.value).toBe(0);
  expect(sync).not.toHaveBeenCalled();
  expect(transport.stop).toHaveBeenCalledExactlyOnceWith({ unload: true });
});

it('reports startup and save errors and allows deliberate retry', async () => {
  const voice = setup();
  transport.connect.mockRejectedValueOnce(new Error('语音配置不完整'));
  expect(await voice.start('41')).toBe(false);
  expect(onError.mock.calls[0][0].message).toBe('语音配置不完整');
  expect(await voice.start('41')).toBe(true);
  transport.stop.mockRejectedValueOnce(new Error('最后一轮未保存'));
  expect(await voice.stop()).toBe(false);
  expect(onError.mock.calls[1][0].message).toBe('最后一轮未保存');
  expect(voice.settling.value).toBe(false);
  expect(await voice.start('41')).toBe(true);
  voice.dispose();
});

it('displays the first follow-up after the greeting has finished without interrupting it on ASR', async () => {
  vi.useFakeTimers();
  const voice = setup(); await voice.start('41');
  const caption = (role, text) => events.onEvent({ type: 'caption', role, text });
  caption('assistant', '您好。');
  caption('user', '我记得那条路。');
  expect(voice.caption.value).toBe('您好。');
  await vi.advanceTimersByTimeAsync(2000);
  expect(voice.caption.value).toBe('');
  caption('assistant', '路边都有什么？');
  expect(voice.caption.value).toBe('路边都有什么？');
  voice.dispose();
});

it('reports an explicit server rejection once and skips callbacks after an account change', async () => {
  const voice = setup();
  await voice.start('41');
  events.onEvent({ type: 'error', status: 401, message: '请登录' });
  events.onError(new Error('重复的错误'));
  expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: '请登录', status: 401 }));
  await voice.start('41');
  sessionStorage.setItem('manji.auth_token', 'new-member');
  events.onEvent({ type: 'turn.saved' });
  events.onEvent({ type: 'caption', role: 'assistant', text: '上一账号' });
  await flushPromises();
  expect(voice.caption.value).toBe('');
  expect(sync).not.toHaveBeenCalled();
  voice.dispose();
});

it('refreshes history when the server ends an idle call', async () => {
  const voice = setup();
  await voice.start('41');
  events.onEvent({ type: 'stopped' });
  await flushPromises();
  expect(voice.phase.value).toBe('paused');
  expect(transport.close).toHaveBeenCalledOnce();
  expect(sync).toHaveBeenCalledTimes(1);
  voice.dispose();
});

it('ignores a history error from a previous call after another call connects', async () => {
  const voice = setup(); await voice.start('41');
  let rejectHistory;
  sync.mockReturnValueOnce(new Promise((resolve, reject) => { rejectHistory = reject; }));
  events.onEvent({ type: 'turn.saved' });
  await flushPromises();
  await voice.stop({ unload: true });
  await voice.start('41');
  rejectHistory(new Error('上一通的历史读取失败'));
  await flushPromises();
  expect(voice.phase.value).toBe('connected');
  expect(onError).not.toHaveBeenCalled();
  voice.dispose();
});

it('does not perform another shutdown when the stopped acknowledgement is emitted during pause', async () => {
  const voice = setup(); await voice.start('41');
  transport.stop.mockImplementationOnce(() => {
    events.onEvent({ type: 'stopped' });
    return Promise.resolve();
  });
  expect(await voice.stop()).toBe(true);
  expect(transport.stop).toHaveBeenCalledTimes(1);
  expect(transport.close).not.toHaveBeenCalled();
  expect(sync).toHaveBeenCalledTimes(1);
});

it('lets the end-call dialog read history once after stopping', async () => {
  const voice = setup(); await voice.start('41');
  transport.stop.mockImplementationOnce(async () => {
    events.onEvent({ type: 'stopped' });
  });
  expect(await voice.stop({ refreshSession: false })).toBe(true);
  expect(voice.phase.value).toBe('paused');
  expect(sync).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  voice.dispose();
});

it('discards late captions from an interrupted turn when the server supplies turn IDs', async () => {
  const voice = setup(); await voice.start('41');
  const caption = (turnId, text) => events.onEvent({ type: 'caption', role: 'assistant', turn_id: turnId, text });
  caption(1, '您那时');
  events.onEvent({ type: 'interrupt' });
  caption(1, '取消的旧句子');
  expect(voice.caption.value).toBe('');
  caption(2, '我们聊聊新的话题。');
  caption(1, '又到了一条旧字幕');
  expect(voice.caption.value).toBe('我们聊聊新的话题。');
  events.onEvent({ type: 'interrupt' });
  expect(voice.caption.value).toBe('');
  voice.dispose();
});
