import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedHomePage from '../src/pages/ConnectedHomePage.vue';
import { setAuthToken } from '../src/lib/api.js';
import * as api from '../src/lib/workflow-api.js';
import { navigate } from '../src/lib/navigation.js';

vi.mock('../src/lib/workflow-api.js', async importOriginal => ({
  ...(await importOriginal()), getCatalog: vi.fn(), getBasicInfo: vi.fn(), getHome: vi.fn(), ensureIdentity: vi.fn(),
  getBackgroundFinish: vi.fn(), startBackgroundFinish: vi.fn(),
}));
vi.mock('../src/lib/navigation.js', () => ({ navigate: vi.fn() }));

const storageKey = 'manji.background-finishes.v1.1';
const topic = { id: 19, chapter_id: 8, title: '小时候的家', description: '家的记忆', section_title: '第一节 家族起点' };
const catalog = { birth_decade: 60, chapters: [{ id: 8, title: '童年', topics: [topic] }] };
const running = { session_id: '12', status: 'running', selected_topic: topic };
const completed = { ...running, status: 'completed', story_id: '31' };
const toldHome = { topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'told', story_id: '31' }] };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
function home(search = '?finish_session_id=12&chapter_id=8') {
  history.replaceState(null, '', `/web/index.html${search}`);
  return mount(ConnectedHomePage);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  setAuthToken('owner-one');
  api.getCatalog.mockResolvedValue(catalog);
  api.getBasicInfo.mockResolvedValue({ birth_decade: 60 });
  api.getHome.mockResolvedValue({ topic_progress: [] });
  api.ensureIdentity.mockResolvedValue({ user_id: '1', is_guest: false });
  api.getBackgroundFinish.mockResolvedValue(running);
  api.startBackgroundFinish.mockResolvedValue(running);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('background stories on the life map', () => {
  it('reads an accepted job on the map and opens the completed story from its original topic', async () => {
    const wrapper = home(); await flushPromises();
    expect(wrapper.get('h1').text()).toBe('人生访谈');
    expect(wrapper.get('[data-testid="background-finish-notice"]').text()).toBe('讲述已保存，正在整理。');
    expect(api.getBackgroundFinish).toHaveBeenCalledExactlyOnceWith('12');
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(storageKey))).toEqual(['12']);

    api.getBackgroundFinish.mockResolvedValueOnce(completed);
    api.getHome.mockResolvedValue(toldHome);
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.find('[data-testid="background-finish-notice"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="topic-19"]').text()).toContain('已讲述');
    expect(navigate).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBeNull();
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(2);
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('./story.html?story_id=31');
  });

  it.each(['failed', 'idle'])('only restarts a %s job when the user retries', async status => {
    api.getBackgroundFinish.mockResolvedValue({ ...running, status, error: '讲述已保留' });
    const wrapper = home(); await flushPromises();
    await vi.advanceTimersByTimeAsync(9000);
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(1);
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="retry-background-finish"]').trigger('click'); await flushPromises();
    expect(api.startBackgroundFinish).toHaveBeenCalledExactlyOnceWith('12', undefined);
    expect(wrapper.get('[data-testid="background-finish-notice"]').text()).toContain('讲述已保存');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('silently stops tracking an archive and keeps the general history link', async () => {
    const wrapper = home(); await flushPromises();
    expect(localStorage.getItem(storageKey)).toBe('["12"]');
    const archived = { session_id: '12', selected_topic: null, status: 'archived_without_story' };
    api.getBackgroundFinish.mockResolvedValueOnce(archived);
    api.getHome.mockResolvedValue({ topic_progress: [], archived_interviews: [archived] });
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.find('[data-testid="background-finish-notice"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('没有生成故事');
    expect(wrapper.get('header a[href="./history.html"]').text()).toBe('历史记录');
    expect(wrapper.find('[data-testid="retry-background-finish"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('到传记中查看');
    expect(wrapper.get('[data-testid="topic-19"]').text()).not.toContain('已讲述');
    expect(localStorage.getItem(storageKey)).toBeNull();
    await vi.advanceTimersByTimeAsync(9000);
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(2);
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('replaces a failed retry with the saved archive when the server has already ended the interview', async () => {
    api.getBackgroundFinish.mockResolvedValueOnce({ ...running, status: 'failed', error: '整理失败' });
    api.startBackgroundFinish.mockResolvedValueOnce({ ...running, status: 'archived_without_story', target_story_id: '31' });
    const wrapper = home(); await flushPromises();
    await wrapper.get('[data-testid="retry-background-finish"]').trigger('click'); await flushPromises();
    expect(wrapper.find('[data-testid="background-finish-notice"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('整理失败');
    expect(wrapper.find('[data-testid="retry-background-finish"]').exists()).toBe(false);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('hides a status timeout only for the session already listed as archived', async () => {
    localStorage.setItem(storageKey, '["12","13"]');
    api.getHome.mockResolvedValue({ topic_progress: [], archived_interviews: [{ session_id: '12' }] });
    api.getBackgroundFinish.mockImplementation(id => Promise.reject(new Error('超时 ' + id)));
    const wrapper = home(); await flushPromises();
    expect(wrapper.text()).not.toContain('超时 12');
    expect(wrapper.text()).toContain('超时 13');
    expect(wrapper.findAll('[data-testid="retry-background-finish"]')).toHaveLength(1);
  });

  it('only rebases a conflict after an explicit retry and prevents duplicate submissions', async () => {
    api.getBackgroundFinish.mockResolvedValue({ ...running, status: 'conflict', error: '原故事已有更新' });
    const retry = deferred(); api.startBackgroundFinish.mockReturnValue(retry.promise);
    const wrapper = home(); await flushPromises();
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    const button = wrapper.get('[data-testid="retry-background-finish"]');
    expect(button.text()).toBe('按最新故事重新整理');
    await button.trigger('click');
    expect(button.element.disabled).toBe(true);
    await button.trigger('click');
    expect(api.startBackgroundFinish).toHaveBeenCalledExactlyOnceWith('12', { rebase: true });
    retry.resolve(running); await flushPromises();
    expect(wrapper.find('[data-testid="retry-background-finish"]').exists()).toBe(false);
  });

  it('rechecks an unreadable status without starting another writing job', async () => {
    api.getBackgroundFinish.mockRejectedValueOnce(new Error('网络暂时不可用'));
    const wrapper = home(); await flushPromises();
    expect(wrapper.get('[data-testid="background-finish-notice"]').text()).toContain('网络暂时不可用');
    await wrapper.get('[data-testid="retry-background-finish"]').trigger('click'); await flushPromises();
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(2);
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="background-finish-notice"]').text()).toContain('讲述已保存');
  });

  it('restores the same member’s job after leaving the page without the finish query', async () => {
    const first = home(); await flushPromises(); first.unmount();
    api.getBackgroundFinish.mockClear();
    const second = home(''); await flushPromises();
    expect(api.getBackgroundFinish).toHaveBeenCalledExactlyOnceWith('12');
    expect(second.get('[data-testid="background-finish-notice"]').text()).toContain('讲述已保存');
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
  });

  it('clears the old member’s notices and ignores their late result after an account change', async () => {
    const pending = deferred(); api.getBackgroundFinish.mockReturnValueOnce(pending.promise);
    const wrapper = home(); await flushPromises();
    expect(localStorage.getItem(storageKey)).toBe('["12"]');
    api.ensureIdentity.mockResolvedValue({ user_id: '2', is_guest: false });
    setAuthToken('owner-two'); await flushPromises();
    const reads = api.getHome.mock.calls.length;
    pending.resolve(completed); await flushPromises();
    expect(wrapper.find('[data-testid="background-finish-notice"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('已讲述');
    expect(api.getHome).toHaveBeenCalledTimes(reads);
    expect(localStorage.getItem(storageKey)).toBe('["12"]');
    expect(localStorage.getItem('manji.background-finishes.v1.2')).toBeNull();
    await vi.advanceTimersByTimeAsync(9000);
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('suspends status polling while hidden and checks again on return', async () => {
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const wrapper = home(); await flushPromises();
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(12000);
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(1);
    hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(9000);
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(2);
  });

  it('recovers a pending topic directly from home progress without navigating to a status page', async () => {
    api.getHome.mockResolvedValue({ topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'organizing', session_id: '12' }] });
    const wrapper = home(''); await flushPromises();
    expect(api.getBackgroundFinish).toHaveBeenCalledExactlyOnceWith('12');
    await wrapper.get('[data-testid="topic-19"]').trigger('click'); await flushPromises();
    expect(api.getBackgroundFinish).toHaveBeenCalledTimes(1);
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps completed topic progress when an earlier homepage read returns late', async () => {
    const initial = deferred();
    api.getHome.mockReturnValueOnce(initial.promise).mockResolvedValue(toldHome);
    const wrapper = home(); await flushPromises();
    api.getBackgroundFinish.mockResolvedValueOnce(completed);
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').text()).toContain('已讲述');
    initial.resolve({ topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'organizing', session_id: '12' }] });
    await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').text()).toContain('已讲述');
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('./story.html?story_id=31');
  });

  it('does not reopen an accepted job while its queued session still looks in progress', async () => {
    api.getHome.mockResolvedValue({ topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'in_progress', session_id: '12' }] });
    const wrapper = home(); await flushPromises();
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    expect(wrapper.get('[data-testid="background-finish-notice"]').text()).toContain('讲述已保存');
    expect(navigate).not.toHaveBeenCalled();
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
  });
});
