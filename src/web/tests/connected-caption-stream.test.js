import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedInterviewPage from '../src/pages/ConnectedInterviewPage.vue';
import * as api from '../src/lib/workflow-api.js';

const connections = vi.hoisted(() => []);
vi.mock('../src/lib/seed-voice.js', () => ({
  createSeedVoice: callbacks => {
    const connection = {
      ...callbacks,
      prepareMicrophone: vi.fn().mockResolvedValue(),
      connect: vi.fn().mockResolvedValue(),
      stop: vi.fn().mockResolvedValue(),
      close: vi.fn(),
    };
    connections.push(connection);
    return connection;
  },
}));
vi.mock('../src/lib/workflow-api.js', async original => ({
  ...await original(), ensureIdentity: vi.fn(), getInterview: vi.fn(), updateInterviewMode: vi.fn(),
}));

const session = {
  session_id: '41', status: 'interview_replied', resume_mode: 'voice', save_pending: false,
  selected_topic: null, interview_scope: 'global',
  messages: [
    { id: '1', role: 'assistant', content: '想从哪段往事聊起？' },
    { id: '2', role: 'user', content: '小时候的学校。' },
    { id: '3', role: 'assistant', content: '还记得学校的样子吗？' },
  ],
};
const displayed = page => page.get('[data-testid="call-subtitle"]').findAll('p').map(node => node.text());

async function openCall() {
  history.replaceState(null, '', '/web/interview.html?session_id=41');
  const page = mount(ConnectedInterviewPage);
  await flushPromises();
  await page.get('[data-testid="start-voice-interview"]').trigger('click');
  await flushPromises();
  expect(page.get('[data-testid="voice-call"]').text()).toContain('通话中');
  return page;
}

beforeEach(() => {
  connections.length = 0;
  sessionStorage.setItem('manji.auth_token', 'owner-a');
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  api.ensureIdentity.mockResolvedValue({ user_id: '7', is_guest: false });
  api.getInterview.mockResolvedValue(session);
  api.updateInterviewMode.mockResolvedValue({ session_id: '41', resume_mode: 'voice' });
});

describe('live interview captions', () => {
  it('shows changes to the assistant transcript and keeps saved history out of live captions', async () => {
    const page = await openCall();
    expect(displayed(page)).toEqual([]);
    const { onEvent } = connections.at(-1);
    onEvent({ type: 'speaking' });
    onEvent({ type: 'caption', role: 'assistant', text: '从前的学校' });
    await flushPromises();
    expect(displayed(page)).toEqual(['从前的学校']);
    onEvent({ type: 'caption', role: 'assistant', text: '从前的学校在哪里？' });
    await flushPromises();
    expect(displayed(page)).toEqual(['从前的学校在哪里？']);
    const readsBeforeSave = api.getInterview.mock.calls.length;
    onEvent({ type: 'turn.saved' });
    await flushPromises();
    expect(api.getInterview.mock.calls.length).toBeGreaterThan(readsBeforeSave);
    expect(displayed(page)).not.toContain(session.messages.at(-1).content);
  });

  it('clears the interrupted reply and displays captions from the next answer', async () => {
    const page = await openCall();
    const { onEvent } = connections.at(-1);
    onEvent({ type: 'speaking' });
    onEvent({ type: 'caption', role: 'assistant', text: '还记得学校的校门吗？' });
    await flushPromises();
    expect(displayed(page)).toEqual(['还记得学校的校门吗？']);
    onEvent({ type: 'interrupt' });
    await flushPromises();
    expect(displayed(page)).toEqual([]);
    onEvent({ type: 'listening' });
    onEvent({ type: 'caption', role: 'user', text: '学校就在老家。' });
    await flushPromises();
    expect(displayed(page)).toEqual([]);
    onEvent({ type: 'speaking' });
    onEvent({ type: 'caption', role: 'assistant', text: '那条路是什么样的？' });
    await flushPromises();
    expect(displayed(page)).toEqual(['那条路是什么样的？']);
  });

  it('keeps presenting each sentence after the full transcript has been saved', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const page = await openCall();
    const { onEvent } = connections.at(-1);
    onEvent({ type: 'speaking' });
    onEvent({ type: 'caption', role: 'assistant', text: '还记得吗？慢慢回想。' });
    onEvent({ type: 'turn.saved' });
    await flushPromises();
    expect(displayed(page)).toEqual(['还记得吗？']);
    await vi.advanceTimersByTimeAsync(1300);
    expect(displayed(page)).toEqual(['慢慢回想。']);
    await vi.advanceTimersByTimeAsync(1300);
    expect(displayed(page)).toEqual([]);
  });

  it('isolates captions between a paused connection and the next call', async () => {
    const page = await openCall();
    const first = connections.at(-1);
    first.onEvent({ type: 'speaking' });
    first.onEvent({ type: 'caption', role: 'assistant', text: '第一通电话。' });
    await flushPromises();
    expect(displayed(page)).toEqual(['第一通电话。']);
    await page.get('[data-testid="pause-interview"]').trigger('click');
    await flushPromises();
    expect(displayed(page)).toEqual([]);
    await page.get('[data-testid="start-interview"]').trigger('click');
    await flushPromises();
    const second = connections.at(-1);
    second.onEvent({ type: 'speaking' });
    second.onEvent({ type: 'caption', role: 'assistant', text: '接着聊吧。' });
    first.onEvent({ type: 'caption', role: 'assistant', text: '上一通电话迟到的字幕。' });
    await flushPromises();
    expect(displayed(page)).toEqual(['接着聊吧。']);
  });
});
