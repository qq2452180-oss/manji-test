import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedHomePage from '../src/pages/ConnectedHomePage.vue';
import ConnectedLibraryPage from '../src/pages/ConnectedLibraryPage.vue';
import ConnectedHistoryPage from '../src/pages/ConnectedHistoryPage.vue';
import ConnectedInterviewPage from '../src/pages/ConnectedInterviewPage.vue';
import ConnectedOrganizingPage from '../src/pages/ConnectedOrganizingPage.vue';
import ConnectedUtilityPage from '../src/pages/ConnectedUtilityPage.vue';
import cohortCatalogs from '../src/content/home-test-catalog.json';
import { ApiError, getAuthToken, getCurrentUser, setAuthToken } from '../src/lib/api.js';
import * as api from '../src/lib/workflow-api.js';
import { navigate } from '../src/lib/navigation.js';

vi.mock('../src/lib/workflow-api.js', async importOriginal => ({ ...(await importOriginal()), getCatalog: vi.fn(), getBirthDecades: vi.fn(), getBasicInfo: vi.fn(), saveBirthDecade: vi.fn(), getHome: vi.fn(), getBiography: vi.fn(), saveBiography: vi.fn(), getChapter: vi.fn(), getInterview: vi.fn(), ensureIdentity: vi.fn(), getBackgroundFinish: vi.fn(), startBackgroundFinish: vi.fn() }));
vi.mock('../src/lib/api.js', async importOriginal => ({ ...(await importOriginal()), getCurrentUser: vi.fn() }));
vi.mock('../src/lib/navigation.js', () => ({ navigate: vi.fn() }));
const catalog = { birth_decade: 60, chapters: [{ id: 8, title: '数据库中的章节', sort_order: 1, topics: [{ id: 19, chapter_id: 8, title: '数据库中的话题', description: '围绕小时候住处的生活展开。', sort_order: 1, section_title: '第一节 家族起点' }] }] };
const unauthorized = () => new ApiError('登录状态已失效，请重新登录后继续。', { status: 401, code: 'AUTH_REQUIRED' });
beforeEach(() => {
  vi.resetAllMocks();
  api.getCatalog.mockResolvedValue(catalog);
  api.getBirthDecades.mockResolvedValue([50, 60, 70]);
  api.getBasicInfo.mockResolvedValue({ real_name: null, birth_decade: 60, gender: null, occupation: '教师' });
  api.getHome.mockResolvedValue({ unfinished_interview: null, stories: [], topic_progress: [] });
  api.ensureIdentity.mockResolvedValue({ user_id: '1', is_guest: false });
  api.getBackgroundFinish.mockImplementation(async session_id => ({ session_id, status: 'running', selected_topic: { title: '数据库中的话题' } }));
  getCurrentUser.mockResolvedValue({ id: 1, user_id: 1, is_guest: false });
});

describe('connected catalog and saved writing', () => {
  it('reads the saved catalog and sends its IDs through the existing topic view', async () => {
    api.getCatalog.mockResolvedValueOnce({
      ...catalog,
      chapters: [{ ...catalog.chapters[0], decade_title: '1960—1969年' }],
    });
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    const chapter = wrapper.get('[data-testid="chapter-8"]');
    expect(chapter.get('.chapter-topic-name').text()).toBe('数据库中的章节');
    expect(chapter.get('.chapter-topic-decade').text()).toBe('1960—1969年');
    expect(wrapper.text()).toContain('围绕小时候住处的生活展开。');
    expect(wrapper.get('details').element.open).toBe(true);
    expect(wrapper.get('.prototype-nav-xiaonuan').attributes('href')).toBe('./interview.html');
    expect(wrapper.text()).not.toContain('聊聊这一章');
    expect(wrapper.find('.decade-form').exists()).toBe(false);
    expect(api.getBirthDecades).not.toHaveBeenCalled();
    expect(wrapper.find('.decade-current button').exists()).toBe(false);
    expect(api.getHome).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    const url = new URL(navigate.mock.calls[0][0], 'http://localhost/web/');
    expect(url.searchParams.get('topic_id')).toBe('19');
    expect(url.searchParams.get('chapter_id')).toBe('8');
    expect(url.searchParams.has('content_id')).toBe(false);
  });

  it.each([
    [50, [
      ['童年', '1950年代'], ['少年', '1960年代'], ['青年', '1970年代'],
      ['三十岁前后', '1980年代'], ['四十岁前后', '1990年代'],
      ['五十岁前后', '2000年代'], ['晚年生活', '2010年至今'],
    ]],
    [60, [
      ['童年', '1960年代'], ['少年', '1970年代'], ['青年', '1980年代'],
      ['三十岁前后', '1990年代'], ['四十岁前后', '2000年代'],
      ['退休前后', '2010年代'], ['近些年', '2020年至今'],
    ]],
    [70, [
      ['童年', '1970年代'], ['少年', '1980年代'], ['青年', '1990年代'],
      ['三十岁前后', '2000年代'], ['四十岁前后', '2010年代'], ['近些年', '2020年至今'],
    ]],
  ])('shows each stage and decade label for the %i cohort and opens the corresponding topic by ID', async (decade, expected) => {
    const chapters = cohortCatalogs[decade];
    api.getCatalog.mockResolvedValue({ birth_decade: decade, chapters });
    const page = mount(ConnectedHomePage);
    await flushPromises();
    const cards = page.findAll('[role="tab"]');
    expect(cards).toHaveLength(expected.length);
    for (const [index, [stage, label]] of expected.entries()) {
      const card = cards[index];
      const chapter = chapters[index];
      expect(card.get('.chapter-topic-name').text()).toBe(stage);
      expect(card.get('.chapter-topic-decade').text()).toBe(label);
      await card.trigger('click');
      expect(card.attributes('aria-selected')).toBe('true');
      expect(new URLSearchParams(location.search).get('chapter_id')).toBe(chapter.id);
      const topic = chapter.topics[0];
      const row = page.get('[role="tabpanel"]:not([hidden])').get(`[data-testid="topic-${topic.id}"]`);
      expect(row.text()).toContain(topic.title);
      await row.trigger('click');
      const url = new URL(navigate.mock.lastCall[0], location.href);
      expect(url.searchParams.get('topic_id')).toBe(topic.id);
      expect(url.searchParams.get('chapter_id')).toBe(chapter.id);
    }
  });

  it('retries loading the birth decades and submits a newly registered cohort', async () => {
    api.getCatalog.mockResolvedValue({ birth_decade: null, chapters: [] });
    api.getBirthDecades.mockRejectedValueOnce(new Error('读取失败')).mockResolvedValueOnce([60, 80]);
    api.saveBirthDecade.mockResolvedValueOnce({ ...catalog, birth_decade: 80 });
    const page = mount(ConnectedHomePage);
    await flushPromises();
    expect(page.get('[role="alert"]').text()).toContain('读取失败');
    await page.get('.connected-retry').trigger('click');
    await flushPromises();
    expect(page.findAll('[name="birth-decade"]').map(input => input.element.value)).toEqual(['60', '80']);
    expect(page.text()).toContain('1980—1989');
    await page.get('input[value="80"]').setValue();
    await page.get('input[name="gender"][value="female"]').setValue();
    await page.get('select[name="occupation"]').setValue('教师');
    await page.get('form').trigger('submit');
    await flushPromises();
    expect(api.saveBirthDecade).toHaveBeenCalledWith(80, '教师', 'female');
  });

  it('requires explicit confirmation, retains a failed gender selection, and locks the form after saving', async () => {
    const saved = { ...catalog, gender: 'female', occupation: '教师' };
    api.getBasicInfo.mockResolvedValue(saved);
    api.getCatalog.mockResolvedValueOnce({ birth_decade: null, chapters: [] }).mockResolvedValue(saved);
    api.saveBirthDecade.mockRejectedValueOnce(new Error('未能保存')).mockResolvedValueOnce(saved);
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.find('input:checked').exists()).toBe(false);
    expect(wrapper.get('[type="submit"]').element.disabled).toBe(true);
    expect(wrapper.get('[type="submit"]').text()).toBe('确认并进入访谈');
    expect(wrapper.find('input[name="real_name"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('姓名');
    expect(api.getHome).not.toHaveBeenCalled();
    await wrapper.get('input[value="60"]').setValue();
    await wrapper.get('input[name="gender"][value="female"]').setValue();
    expect(wrapper.find('[role="tablist"]').exists()).toBe(false);
    await wrapper.get('form').trigger('submit');
    expect(api.saveBirthDecade).not.toHaveBeenCalled();
    expect(wrapper.get('[type="submit"]').element.disabled).toBe(true);
    await wrapper.get('select[name="occupation"]').setValue('教师');
    expect(wrapper.get('[type="submit"]').element.disabled).toBe(false);
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('未能保存');
    expect(wrapper.get('input[name="birth-decade"]:checked').element.value).toBe('60');
    expect(wrapper.get('input[name="gender"]:checked').element.value).toBe('female');
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(api.saveBirthDecade.mock.calls).toEqual([[60, '教师', 'female'], [60, '教师', 'female']]);
    expect(wrapper.get('summary').text()).toBe('第一节 家族起点');
    expect(wrapper.find('.decade-form').exists()).toBe(false);
    expect(wrapper.find('.decade-current button').exists()).toBe(false);
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(wrapper.get('.decade-current').text()).toContain('60 后 · 女');
    expect(wrapper.find('.decade-form').exists()).toBe(false);
    expect(api.saveBirthDecade).toHaveBeenCalledTimes(2);
  });

  it('shows the template immediately and adds generated topics without resetting the selected chapter or progress', async () => {
    vi.useFakeTimers();
    setAuthToken('test-owner');
    const secondChapter = { id: 9, title: '青年', topics: [{ id: 21, chapter_id: 9, title: '原有青年话题', section_title: '第一节 职业起步' }] };
    const generating = { ...catalog, occupation: '教师', gender: 'male', occupation_status: 'generating', chapters: [...catalog.chapters, secondChapter] };
    api.getHome.mockResolvedValue({ topic_progress: [{ topic_id: 21, chapter_id: 9, status: 'told', story_id: 31 }] });
    api.getCatalog.mockResolvedValueOnce({ birth_decade: null, occupation: null, chapters: [] });
    let complete;
    api.saveBirthDecade.mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    await wrapper.get('input[value="60"]').setValue();
    await wrapper.get('input[name="gender"][value="male"]').setValue();
    await wrapper.get('select[name="occupation"]').setValue('教师');
    expect(api.saveBirthDecade).not.toHaveBeenCalled();
    await wrapper.get('form').trigger('submit');
    expect(api.saveBirthDecade).toHaveBeenCalledExactlyOnceWith(60, '教师', 'male');
    expect(wrapper.get('fieldset').element.disabled).toBe(true);
    expect(wrapper.get('input[name="gender"][value="male"]').element.matches(':disabled')).toBe(true);
    expect(wrapper.get('[type="submit"]').text()).toBe('正在保存…');
    await wrapper.get('form').trigger('submit');
    expect(api.saveBirthDecade).toHaveBeenCalledTimes(1);
    api.getBasicInfo.mockResolvedValue({ birth_decade: 60, gender: 'male', occupation: '教师' });
    complete(generating);
    await flushPromises();
    expect(wrapper.get('.decade-current').text()).toContain('60 后 · 男 · 教师');
    expect(wrapper.get('[data-testid="topic-19"]').element.disabled).toBe(false);
    expect(wrapper.get('[data-testid="occupation-generating"]').text()).toContain('先讲已有话题');
    await wrapper.get('[data-testid="chapter-9"]').trigger('click');
    const section = wrapper.get('details').element;
    section.open = false;
    expect(wrapper.get('[data-testid="topic-21"]').text()).toContain('已讲述');
    api.getCatalog.mockResolvedValueOnce({ ...generating, occupation_status: 'completed', chapters: [catalog.chapters[0], {
      ...secondChapter, topics: [...secondChapter.topics, { id: 22, chapter_id: 9, title: '第一次独自备课', section_title: '第一节 职业起步' }],
    }] });
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.get('[data-testid="chapter-9"]').attributes('aria-selected')).toBe('true');
    expect(wrapper.get('details').element).toBe(section);
    expect(section.open).toBe(false);
    expect(wrapper.get('[data-testid="topic-22"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="topic-21"]').text()).toContain('已讲述');
    expect(wrapper.find('[data-testid="occupation-generating"]').exists()).toBe(false);
    expect(api.getHome).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
    expect(wrapper.get('.decade-current').text()).toContain('60 后 · 男 · 教师');
    expect(wrapper.find('select[name="occupation"]').exists()).toBe(false);
    expect(wrapper.find('.decade-current button').exists()).toBe(false);
  });

  it('keeps edited profile details separate from the original selection when polling or retrying occupation topics', async () => {
    vi.useFakeTimers();
    const saved = { ...catalog, occupation: '教师', gender: 'female' };
    api.getBasicInfo.mockResolvedValue({ real_name: '王明', birth_decade: 70, gender: 'male', occupation: '工人' });
    api.getCatalog.mockResolvedValueOnce({ ...saved, occupation_status: 'generating' });
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.get('.decade-current').text()).toContain('王明 · 70 后 · 男 · 工人');
    expect(api.saveBirthDecade).not.toHaveBeenCalled();
    api.getCatalog.mockResolvedValueOnce({ ...saved, occupation_status: 'failed', occupation_error: '职业话题暂时未能补充，请重试。' });
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('职业话题暂时未能补充');
    expect(wrapper.get('[data-testid="topic-19"]').element.disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
    api.saveBirthDecade.mockResolvedValueOnce({ ...saved, occupation_status: 'generating' });
    await wrapper.get('[role="alert"] button').trigger('click'); await flushPromises();
    expect(api.saveBirthDecade).toHaveBeenLastCalledWith(60, '教师', 'female');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    api.getCatalog.mockResolvedValueOnce({ ...saved, occupation_status: 'completed' });
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.find('[data-testid="occupation-generating"]').exists()).toBe(false);
    expect(wrapper.get('.decade-current').text()).toContain('王明 · 70 后 · 男 · 工人');
  });

  it('loads the fixed selection after a concurrent confirmation rejects this form', async () => {
    api.getCatalog.mockResolvedValueOnce({ birth_decade: null, occupation: null, chapters: [] })
      .mockResolvedValueOnce({ ...catalog, occupation: '教师', occupation_status: 'completed' });
    api.saveBirthDecade.mockRejectedValueOnce(new ApiError('主人公资料已确定，不可更改。', { status: 409 }));
    const wrapper = mount(ConnectedHomePage); await flushPromises();
    await wrapper.get('input[value="70"]').setValue();
    await wrapper.get('select[name="occupation"]').setValue('工人');
    await wrapper.get('form').trigger('submit');
    expect(api.saveBirthDecade).not.toHaveBeenCalled();
    await wrapper.get('input[name="gender"][value="female"]').setValue();
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(api.saveBirthDecade).toHaveBeenCalledExactlyOnceWith(70, '工人', 'female');
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
    expect(wrapper.get('.decade-current').text()).toContain('60 后 · 教师');
    expect(wrapper.find('.decade-form').exists()).toBe(false);
    expect(wrapper.find('.decade-current button').exists()).toBe(false);
    expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(true);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('retries interrupted generation using the fixed selection without reopening the form', async () => {
    vi.useFakeTimers();
    api.getCatalog.mockResolvedValueOnce({ ...catalog, occupation: '教师', occupation_status: 'generating' });
    const wrapper = mount(ConnectedHomePage); await flushPromises();
    api.getCatalog.mockResolvedValueOnce({ ...catalog, occupation: '教师', occupation_status: 'idle' });
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.find('.decade-form').exists()).toBe(false);
    expect(wrapper.get('.decade-current').text()).toContain('60 后 · 教师');
    expect(wrapper.find('[data-testid="occupation-generating"]').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
    api.saveBirthDecade.mockResolvedValueOnce({ ...catalog, occupation: '教师', occupation_status: 'generating' });
    await wrapper.get('button.connected-retry').trigger('click'); await flushPromises();
    expect(api.saveBirthDecade).toHaveBeenCalledExactlyOnceWith(60, '教师', null);
    expect(wrapper.find('[data-testid="occupation-generating"]').exists()).toBe(true);
    expect(wrapper.find('.decade-form').exists()).toBe(false);
    api.getCatalog.mockResolvedValueOnce({ ...catalog, occupation: '教师', occupation_status: 'completed' });
    await vi.advanceTimersByTimeAsync(3000); await flushPromises();
    expect(wrapper.find('[data-testid="occupation-generating"]').exists()).toBe(false);
    expect(wrapper.find('button.connected-retry').exists()).toBe(false);
  });

  it.each(['account change', 'unmount'])('stops polling and ignores pending results on %s', async ending => {
    vi.useFakeTimers();
    setAuthToken('old-owner');
    api.getCatalog.mockResolvedValueOnce({ ...catalog, occupation: '教师', occupation_status: 'generating' });
    const wrapper = mount(ConnectedHomePage); await flushPromises();
    let finishPoll;
    api.getCatalog.mockReturnValueOnce(new Promise(resolve => { finishPoll = resolve; }));
    await vi.advanceTimersByTimeAsync(3000);
    if (ending === 'account change') {
      api.getCatalog.mockResolvedValueOnce({ birth_decade: null, occupation: null, chapters: [] });
      setAuthToken('new-owner'); await flushPromises();
    } else wrapper.unmount();
    finishPoll({ ...catalog, occupation: '教师', occupation_status: 'generating' });
    await flushPromises();
    const calls = api.getCatalog.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.getCatalog).toHaveBeenCalledTimes(calls);
    if (ending === 'account change') {
      expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(false);
      expect(wrapper.get('.decade-form').isVisible()).toBe(true);
    }
  });

  it('keeps topics available and retries only the profile if its request fails', async () => {
    api.getBasicInfo.mockRejectedValueOnce(new Error('请求超时'));
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').element.disabled).toBe(false);
    expect(wrapper.text()).toContain('主人公资料暂时无法读取');
    await wrapper.get('.connected-retry').trigger('click');
    await flushPromises();
    expect(wrapper.get('.decade-current').text()).toContain('60 后 · 教师');
    expect(api.getCatalog).toHaveBeenCalledOnce();
    expect(api.getBasicInfo).toHaveBeenCalledTimes(2);
  });

  it('refreshes the profile on return and discards a previous user’s pending result', async () => {
    setAuthToken('first');
    let resolve;
    api.getBasicInfo.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    setAuthToken('second');
    await flushPromises();
    resolve({ real_name: '旧账号', birth_decade: 50 });
    await flushPromises();
    expect(wrapper.get('.decade-current').text()).toBe('主人公：60 后 · 教师');
    api.getBasicInfo.mockResolvedValue({ real_name: '张华', birth_decade: 60, gender: 'female', occupation: '教师' });
    window.dispatchEvent(new Event('pageshow'));
    await flushPromises();
    expect(wrapper.get('.decade-current').text()).toBe('主人公：张华 · 60 后 · 女 · 教师');
  });

  it('retries an unavailable catalog without loading demo topics', async () => {
    api.getCatalog.mockRejectedValueOnce(new Error('目录暂时无法读取'));
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('目录暂时无法读取');
    expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(false);
    await wrapper.get('button.connected-retry').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(true);
  });

  it('marks told topics from the complete progress index and removes homepage shortcut sections', async () => {
    setAuthToken('test-owner');
    api.getHome.mockResolvedValue({ unfinished_interview: { session_id: '12', preview: '上次聊到的地方' },
      stories: Array.from({ length: 5 }, (_, index) => ({ story_id: 90 + index, title: '最近的故事' })),
      topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'told', story_id: 31, session_id: null }] });
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').text()).toContain('已讲述');
    for (const text of ['最近的故事', '接着上次聊', '接着整理上次的故事', '上次聊到的地方']) expect(wrapper.text()).not.toContain(text);
    expect(wrapper.find('.connected-saved').exists()).toBe(false);
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('./story.html?story_id=31');
  });

  it('shows the new account form rather than the previous account’s topics or progress', async () => {
    setAuthToken('test-owner');
    let resolve;
    api.getHome.mockReturnValue(new Promise(done => { resolve = done; }));
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    api.getCatalog.mockResolvedValueOnce({ birth_decade: null, chapters: [] });
    setAuthToken('another-owner');
    resolve({ topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'told', story_id: 31 }] });
    await flushPromises();
    expect(wrapper.text()).not.toContain('已讲述');
    expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(false);
    expect(wrapper.find('input:checked').exists()).toBe(false);
    expect(wrapper.get('.decade-form').isVisible()).toBe(true);
  });

  it('reloads a pending member catalog after identity changes without leaving the spinner active', async () => {
    setAuthToken('old-owner');
    let resolve;
    api.getCatalog.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    api.getHome.mockResolvedValue({ topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'told', story_id: 32 }] });
    const wrapper = mount(ConnectedHomePage);
    expect(wrapper.get('[role="status"]').text()).toContain('正在读取');
    setAuthToken('new-owner');
    await flushPromises();
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
    expect(api.getHome).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('已讲述');
    resolve({ chapters: [] });
    await flushPromises();
    expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(true);
    expect(api.getHome).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['in_progress', null, './interview.html?topic_id=19&chapter_id=8&session_id=12'],
    ['organizing', null, null],
    ['in_progress', 31, './story.html?story_id=31'],
    ['organizing', 31, './story.html?story_id=31'],
    ['not_started', null, './interview.html?topic_id=19&chapter_id=8'],
  ])('routes topic progress %s with story %s through the topic row', async (status, storyId, expected) => {
    setAuthToken('test-owner');
    api.getHome.mockResolvedValue({ topic_progress: [{ topic_id: 19, chapter_id: 8, status, story_id: storyId, session_id: status === 'not_started' ? null : 12 }] });
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.text().includes('已讲述')).toBe(Boolean(storyId));
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    if (expected) expect(navigate).toHaveBeenCalledExactlyOnceWith(expected);
    else {
      expect(navigate).not.toHaveBeenCalled();
      expect(wrapper.get('[data-testid="background-finish-notice"]').text()).toContain('讲述已保存，正在整理。');
      expect(api.getBackgroundFinish).toHaveBeenCalledWith('12');
      expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    }
  });

  it('does not start a new interview while progress is loading or unavailable, then retries', async () => {
    setAuthToken('test-owner');
    let reject;
    api.getHome.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    const wrapper = mount(ConnectedHomePage); await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').element.disabled).toBe(true);
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    expect(navigate).not.toHaveBeenCalled();
    reject(new Error('进度暂不可用')); await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').element.disabled).toBe(true);
    await wrapper.get('button.connected-retry').trigger('click'); await flushPromises();
    expect(wrapper.get('[data-testid="topic-19"]').element.disabled).toBe(false);
  });

  it('reloads the told marker when returning from a completed story', async () => {
    setAuthToken('test-owner');
    const wrapper = mount(ConnectedHomePage); await flushPromises();
    expect(wrapper.text()).not.toContain('已讲述');
    api.getHome.mockResolvedValue({ topic_progress: [{ topic_id: 19, chapter_id: 8, status: 'told', story_id: 31 }] });
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(wrapper.text()).toContain('已讲述');
    await wrapper.get('[data-testid="topic-19"]').trigger('click');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('./story.html?story_id=31');
  });

  it('offers login back to the current chapter when progress returns a 401', async () => {
    setAuthToken('expired-owner');
    history.replaceState(null, '', '/web/index.html?chapter_id=8');
    api.getHome.mockRejectedValue(unauthorized());
    const wrapper = mount(ConnectedHomePage);
    await flushPromises();
    expect(wrapper.find('[data-testid="topic-19"]').exists()).toBe(true);
    const login = new URL(wrapper.get('[role="alert"] a').attributes('href'), location.href);
    expect(login.pathname).toBe('/web/login.html');
    expect(login.searchParams.get('next')).toBe('/web/index.html?chapter_id=8');
    expect(wrapper.get('[role="alert"] a').text()).toBe('重新登录后继续');
    expect(getAuthToken()).toBe('expired-owner');
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([null, undefined, '', ' \n '])('shows an empty biography instead of chapter stories when its body is %j', async body => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/biography.html');
    api.getBiography.mockResolvedValue({ body, chapters: [{ chapter_id: 8, title: '青年', story_count: 1 }] });
    api.getChapter.mockResolvedValue({ chapter: { chapter_id: 8, title: '青年' }, stories: [{ story_id: 31, title: '真实成文', body: '第一段真实内容。\n\n第二段真实内容。' }] });
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    expect(api.getChapter).not.toHaveBeenCalled();
    expect(wrapper.get('.prototype-library-empty').text()).toContain('那些值得记下的日子，会在这里慢慢汇成你的传记。');
    expect(wrapper.find('[data-testid="biography-manuscript"]').exists()).toBe(false);
    expect(wrapper.find('.prototype-chapter-story').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('真实成文');
    expect(wrapper.text()).not.toContain('第一段真实内容。');
  });

  it('shows a single chapter in the cover contents without sections', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/biography.html');
    api.getBiography.mockResolvedValue({ body: '一、童年\n\n我记得的第一件事。', chapters: [] });
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    expect(wrapper.get('.book-toc-title').text()).toBe('童年');
    expect(wrapper.get('.book-cover-stats').text()).toBe('1 章');
    expect(wrapper.find('.book-toc-meta').exists()).toBe(false);
    expect(wrapper.find('.biography-contents-trigger').exists()).toBe(false);
  });

  it('shows a book cover and starts reading from the first chapter', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/biography.html');
    api.getBiography.mockResolvedValue({
      body: '一、童年\n\n我记得的第一件事。\n\n（一）上学\n\n走路去学校。\n\n二、青年\n\n后来进城。',
      updated_time: '2026-12-03T10:00:00.000001',
    });
    const wrapper = mount(ConnectedLibraryPage, { attachTo: document.body });
    await flushPromises();
    expect(wrapper.find('.book-cover-hero').exists()).toBe(true);
    expect(wrapper.get('.book-cover-stats').text()).toBe('2 章 · 1 节');
    expect(wrapper.findAll('.book-toc-meta').map(meta => meta.text())).toEqual(['1 节']);
    expect(wrapper.get('.book-cover-actions button').text()).toBe('开始阅读');
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await wrapper.get('.book-cover-actions button').trigger('click');
    await flushPromises();
    expect(wrapper.find('.book-reader-bar').exists()).toBe(true);
    expect(wrapper.find('[data-testid="biography-manuscript"]').exists()).toBe(true);
    expect(wrapper.find('.book-cover-contents').exists()).toBe(false);
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    delete Element.prototype.scrollIntoView;
    wrapper.unmount();
  });

  it('edits a chapter with its sections and updates the contents after a successful save', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/biography.html');
    const firstChapter = '一、童年\n\n住在村里。\n\n（一）上学\n\n走路去学校。';
    const secondChapter = '二、青年\n\n后来进城。';
    const updatedTime = '2026-11-28T10:00:00.000001';
    api.getBiography.mockResolvedValue({ body: firstChapter + '\n\n' + secondChapter, updated_time: updatedTime });
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    await wrapper.get('.book-cover-actions button').trigger('click');
    await flushPromises();
    await wrapper.findAll('button').find(button => button.text() === '自己修改').trigger('click');
    expect(wrapper.get('form input').element.value).toBe('童年');
    expect(wrapper.get('textarea').element.value).toBe('住在村里。\n\n（一）上学\n\n走路去学校。');
    const editedBody = '住在河边。\n\n（一）上学\n\n走过木桥去学校。';
    const expectedManuscript = '一、乡下的童年\n\n' + editedBody + '\n\n' + secondChapter;
    await wrapper.get('form input').setValue('乡下的童年');
    await wrapper.get('textarea').setValue(editedBody);
    api.saveBiography.mockRejectedValueOnce(new Error('暂时无法保存'))
      .mockResolvedValueOnce({ body: expectedManuscript, updated_time: '2026-11-28T10:01:00.000001' });
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('暂时无法保存');
    expect(wrapper.get('textarea').element.value).toBe(editedBody);
    expect(wrapper.get('form input').element.value).toBe('乡下的童年');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(api.saveBiography.mock.calls).toEqual([[expectedManuscript, updatedTime], [expectedManuscript, updatedTime]]);
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.get('#biography-chapter-1').text()).toBe('一、乡下的童年');
    expect(wrapper.findAll('.biography-contents-label').map(item => item.text())).toEqual(['一、乡下的童年', '（一）上学', '二、青年']);
    expect(wrapper.get('[data-testid="biography-manuscript"]').text()).toContain('走过木桥去学校。');
  });

  it('keeps an unheaded draft until the user confirms discarding their changes', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/biography.html');
    api.getBiography.mockResolvedValue({ body: '没有章标题的旧稿。', updated_time: '2026-11-28T10:00:00' });
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    const click = label => wrapper.findAll('button').find(button => button.text() === label).trigger('click');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await click('自己修改');
    expect(wrapper.get('textarea').element.value).toBe('没有章标题的旧稿。');
    await wrapper.get('textarea').setValue('补上一句话。');
    await click('取消');
    expect(wrapper.get('textarea').element.value).toBe('补上一句话。');
    await click('取消');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.get('.prototype-draft-paragraph').text()).toBe('没有章标题的旧稿。');
    expect(api.saveBiography).not.toHaveBeenCalled();
  });

  it('renders the saved whole biography without reloading chapter stories and clears it on account change', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/biography.html');
    api.getBiography.mockResolvedValue({ body: '融合后的童年回忆。\n\n后来进城工作的经历。',
      chapters: [{ chapter_id: 8, title: '青年', story_count: 1 }] });
    const wrapper = mount(ConnectedLibraryPage); await flushPromises();
    expect(wrapper.get('[data-testid="biography-manuscript"]').text()).toContain('融合后的童年回忆。');
    expect(wrapper.find('.biography-contents-trigger').exists()).toBe(false);
    expect(wrapper.findAll('.prototype-draft-paragraph').map(item => item.text()))
      .toEqual(['融合后的童年回忆。', '后来进城工作的经历。']);
    expect(api.getChapter).not.toHaveBeenCalled();
    setAuthToken(''); await flushPromises();
    expect(wrapper.find('[data-testid="biography-manuscript"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('融合后的童年回忆。');
  });

  it.each(['', '?chapter_id=abc', '?chapter_id=0', '?chapter_id=-1', '?chapter_id=9007199254740992', '?chapter_id=8&chapter_id=9'])('shows a safe error for an invalid anonymous chapter link: %s', async query => {
    history.replaceState(null, '', `/web/chapter.html${query}`);
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('章节链接无效');
    expect(wrapper.get('[role="alert"] a').attributes('href')).toBe('./index.html');
    expect(api.getChapter).not.toHaveBeenCalled();
    expect(api.getBiography).not.toHaveBeenCalled();
  });

  it('normalizes a chapter ID before reading it or generating its empty-state link', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/chapter.html?chapter_id=0008');
    api.getChapter.mockResolvedValue({ chapter: { chapter_id: '8', title: '青年' }, stories: [] });
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    expect(api.getChapter).toHaveBeenCalledWith('8');
    expect(wrapper.get('.prototype-library-empty a').attributes('href')).toBe('./index.html?chapter_id=8');
    expect(wrapper.get('.prototype-library-empty a').text()).toBe('选一个话题');
  });

  it('shows existing chapter stories without a separate chapter interview entrance', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/chapter.html?chapter_id=8');
    api.getChapter.mockResolvedValue({ chapter: { chapter_id: '8', title: '青年' }, stories: [{ story_id: 31, title: '学手艺', body: '学手艺的经历。' }] });
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    expect(wrapper.text()).not.toContain('聊聊这一章');
    expect(wrapper.text()).toContain('学手艺的经历。');
  });

  it('offers login recovery on a biography 401 without changing identity', async () => {
    setAuthToken('expired-owner');
    history.replaceState(null, '', '/web/biography.html');
    api.getBiography.mockRejectedValue(unauthorized());
    const wrapper = mount(ConnectedLibraryPage);
    await flushPromises();
    const login = new URL(wrapper.get('[role="alert"] a').attributes('href'), location.href);
    expect(login.pathname).toBe('/web/login.html');
    expect(login.searchParams.get('next')).toBe('/web/biography.html');
    expect(getAuthToken()).toBe('expired-owner');
  });

  it('offers only login recovery for an expired profile without replacing the identity', async () => {
    setAuthToken('expired-owner');
    window.sessionStorage.setItem('manji.workflow.session', '12');
    history.replaceState(null, '', '/web/profile.html?session_id=12');
    getCurrentUser.mockRejectedValue(unauthorized());
    const wrapper = mount(ConnectedUtilityPage);
    await flushPromises();
    expect(wrapper.text()).toContain('登录原来的账号找回记录');
    expect(getAuthToken()).toBe('expired-owner');
    expect(window.sessionStorage.getItem('manji.workflow.session')).toBe('12');
    expect(navigate).not.toHaveBeenCalled();
    expect(wrapper.find('.connected-saved a[href="./interview.html"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="restart-experience"]').exists()).toBe(false);
    expect(wrapper.find('button').exists()).toBe(false);
    const login = new URL(wrapper.get('[role="alert"] a').attributes('href'), location.href);
    expect(login.pathname).toBe('/web/login.html');
    expect(login.searchParams.get('next')).toBe('/web/profile.html?session_id=12');
    expect(api.ensureIdentity).not.toHaveBeenCalled();
  });

  it('preserves the current identity on a temporary profile error and offers retry', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/profile.html');
    getCurrentUser.mockRejectedValueOnce(new Error('暂时无法连接'));
    const wrapper = mount(ConnectedUtilityPage);
    await flushPromises();
    expect(wrapper.find('[data-testid="restart-experience"]').exists()).toBe(false);
    await wrapper.get('button.connected-retry').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(getAuthToken()).toBe('test-owner');
  });

  it('reads saved messages and offers continuation for the same session', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/history.html?session_id=12');
    api.getInterview.mockResolvedValue({ session_id: '12', status: 'interview_replied', selected_topic: { title: '小时候的家' }, messages: [{ id: '1', role: 'assistant', content: '想从哪里聊起？' }, { id: '2', role: 'user', content: '我记得门口那条河。' }] });
    const wrapper = mount(ConnectedHistoryPage);
    await flushPromises();
    expect(api.getInterview).toHaveBeenCalledWith('12');
    expect(wrapper.text()).toContain('我记得门口那条河。');
    expect(wrapper.get('a.prototype-history-action').attributes('href')).toContain('session_id=12');
  });

  it('routes a history list session with pending processing back to the life map', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/history.html');
    api.getHome.mockResolvedValue({ unfinished_interview: { session_id: '12', preview: '等着整理的讲述', needs_processing: true }, stories: [] });
    const wrapper = mount(ConnectedHistoryPage);
    await flushPromises();
    expect(wrapper.get('a[href="./index.html?finish_session_id=12"]').text()).toContain('继续整理');
    expect(wrapper.find('a[href="./interview.html?session_id=12"]').exists()).toBe(false);
  });

  it('keeps archived free interviews accessible before a member has chosen a birth decade', async () => {
    setAuthToken('test-owner');
    api.getCatalog.mockResolvedValue({ birth_decade: null, chapters: [] });
    const wrapper = mount(ConnectedHomePage); await flushPromises();
    expect(wrapper.get('header a[href="./history.html"]').text()).toBe('历史记录');
    expect(api.getHome).not.toHaveBeenCalled();
    expect(api.getBasicInfo).not.toHaveBeenCalled();
    expect(api.getBackgroundFinish).not.toHaveBeenCalled();
  });

  it('lists archived interviews separately from stories even when there is no active interview', async () => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/history.html');
    api.getHome.mockResolvedValue({ unfinished_interview: null, stories: [], archived_interviews: [
      { session_id: '12', status: 'archived_without_story', selected_topic: { title: '小时候的家' }, update_time: '2026-12-11T10:00:00+08:00' },
      { session_id: '13', archived_without_story: true, selected_topic: null },
    ] });
    const wrapper = mount(ConnectedHistoryPage); await flushPromises();
    expect(wrapper.get('a[href="./history.html?session_id=12"]').text()).toContain('小时候的家');
    expect(wrapper.get('a[href="./history.html?session_id=12"]').text()).toContain('2026');
    expect(wrapper.get('a[href="./history.html?session_id=13"]').text()).toContain('自由访谈');
    expect(wrapper.text()).not.toContain('未生成故事');
    expect(wrapper.text()).not.toContain('还没有讲述记录');
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
  });

  it.each([{ status: 'archived_without_story' }, { archived_without_story: true }])('shows archived messages and photos without a continuation action for %j', async result => {
    setAuthToken('test-owner');
    history.replaceState(null, '', '/web/history.html?session_id=12');
    api.getInterview.mockResolvedValue({ session_id: '12', ...result, target_story_id: '31',
      messages: [{ id: '1', role: 'user', content: '先聊到这里吧。', image_ids: ['9'] }] });
    const wrapper = mount(ConnectedHistoryPage, { global: { stubs: { ConnectedInterviewPhoto: true } } });
    await flushPromises();
    expect(wrapper.text()).toContain('先聊到这里吧。');
    expect(wrapper.text()).not.toContain('没有生成故事');
    expect(wrapper.getComponent({ name: 'ConnectedInterviewPhoto' }).props()).toMatchObject({ sessionId: '12', mediaId: '9' });
    expect(wrapper.findAll('a').map(item => item.attributes('href'))).toEqual(['./history.html']);
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
  });

  it('offers login recovery on a saved history 401 without changing identity', async () => {
    setAuthToken('expired-owner');
    history.replaceState(null, '', '/web/history.html?session_id=12');
    api.getInterview.mockRejectedValue(unauthorized());
    const wrapper = mount(ConnectedHistoryPage);
    await flushPromises();
    const login = new URL(wrapper.get('[role="alert"] a').attributes('href'), location.href);
    expect(login.pathname).toBe('/web/login.html');
    expect(login.searchParams.get('next')).toBe('/web/history.html?session_id=12');
    expect(getAuthToken()).toBe('expired-owner');
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    [ConnectedLibraryPage, '/web/biography.html'],
    [ConnectedHistoryPage, '/web/history.html?session_id=12'],
  ])('offers login to read existing anonymous records without starting a guest', async (component, path) => {
    history.replaceState(null, '', path);
    const wrapper = mount(component);
    await flushPromises();
    const link = wrapper.findAll('a').find(item => item.text() === '登录查看已有记录');
    expect(new URL(link.attributes('href'), location.href).searchParams.get('next')).toBe(path);
    expect(getAuthToken()).toBe('');
    expect(api.getBiography).not.toHaveBeenCalled();
    expect(api.getInterview).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    [ConnectedInterviewPage, '/web/interview.html?session_id=12&interaction=text'],
    [ConnectedOrganizingPage, '/web/organizing.html?session_id=12&story_id=31'],
  ])('keeps an existing workflow page as the login return destination after 401', async (component, path) => {
    setAuthToken('expired-owner');
    history.replaceState(null, '', path);
    api.getInterview.mockRejectedValue(unauthorized());
    const wrapper = mount(component);
    await flushPromises();
    const link = wrapper.get('[role="alert"] a');
    expect(link.text()).toBe('重新登录后继续');
    expect(new URL(link.attributes('href'), location.href).searchParams.get('next')).toBe(path);
    expect(getAuthToken()).toBe('expired-owner');
    expect(navigate).not.toHaveBeenCalled();
  });
});
