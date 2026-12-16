import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedInterviewPage from '../src/pages/ConnectedInterviewPage.vue';
import * as api from '../src/lib/workflow-api.js';
import { navigate } from '../src/lib/navigation.js';
import { finishingHomeUrl } from '../src/lib/workflow-navigation.js';

vi.mock('../src/lib/workflow-api.js', async importOriginal => ({
  ...await importOriginal(),
  ensureIdentity: vi.fn(), getCatalog: vi.fn(), getStory: vi.fn(), startInterview: vi.fn(), updateInterviewMode: vi.fn(),
  getInterview: vi.fn(), submitText: vi.fn(), retryInterview: vi.fn(), finishInterview: vi.fn(), startBackgroundFinish: vi.fn(),
  uploadInterviewPhoto: vi.fn(), getInterviewPhoto: vi.fn(),
}));
vi.mock('../src/lib/navigation.js', () => ({ navigate: vi.fn() }));

const topic = { id: '12', chapter_id: '3', title: '学过的一门手艺', description: '学手艺时的尝试，以及记得的人和事。' };
const opening = { id: 1, role: 'assistant', content: '您刚才选的这门手艺，是怎么开始学的？', image_ids: [] };
const answer = { id: 2, role: 'user', content: '那年我跟着师傅学木工。', image_ids: [] };
const reply = { id: 3, role: 'assistant', content: '您说起师傅时，想起的是哪件事？', image_ids: [] };
const session = (messages = [opening], extra = {}) => ({ session_id: '41', status: 'awaiting_first_input',
  messages, selected_topic: topic, resume_mode: 'text', save_pending: false, next_node: null, ...extra });
const globalOpening = { ...opening, content: '最近有没有想起来的一段往事？' };
const globalSession = (messages = [globalOpening], extra = {}) => session(messages, { selected_topic: null, interview_scope: 'global', ...extra });
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function open(search = '?topic_id=12&chapter_id=3') {
  const params = new URLSearchParams(search); params.set('interaction', 'text');
  history.replaceState(null, '', '/web/interview.html?' + params); return mount(ConnectedInterviewPage);
}
async function resume(page) { await flushPromises(); await page.get('[data-testid="start-text-interview"]').trigger('click'); await flushPromises(); }
let hidden;
beforeEach(() => {
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  sessionStorage.setItem('manji.auth_token', 'owner-a');
  api.ensureIdentity.mockResolvedValue({ user_id: '7', is_guest: false });
  api.getCatalog.mockResolvedValue({ chapters: [{ id: '3', title: '青年生活', topics: [topic] }] });
  api.getStory.mockResolvedValue({ story_id: '81', title: '木工师傅', selected_topic: topic, active_supplement: null });
  api.getInterview.mockResolvedValue(session());
  api.startInterview.mockResolvedValue({ session_id: '41', status: 'awaiting_first_input', opening_text: opening.content });
  api.retryInterview.mockResolvedValue({ session_id: '41', status: 'interview_replied', assistant_text: reply.content });
  api.submitText.mockResolvedValue({ session_id: '41', status: 'interview_replied', assistant_text: reply.content });
  api.startBackgroundFinish.mockResolvedValue({ session_id: '41', status: 'running' });
  api.uploadInterviewPhoto.mockResolvedValue({ session_id: '41', status: 'interview_replied' });
  api.getInterviewPhoto.mockResolvedValue(new Blob(['photo'], { type: 'image/png' }));
});

describe('connected story supplementation', () => {
  it('shows the target story and only starts a bound supplement after an explicit click', async () => {
    api.getInterview.mockResolvedValue(session([opening], { target_story_id: '81' }));
    history.replaceState(null, '', '/web/interview.html?topic_id=12&chapter_id=3&story_id=81');
    const page = mount(ConnectedInterviewPage); await flushPromises();
    const choice = page.get('[data-testid="interview-entry-choice"]');
    expect(choice.get('h1').text()).toBe('补充《木工师傅》');
    expect(choice.findAll('button').map(button => button.text())).toEqual(['语音讲述', '文字讲述', '上传照片讲述']);
    expect(page.find('textarea').exists()).toBe(false);
    expect(page.get('.prototype-interview-back').text()).toBe('返回故事');
    expect(page.get('.prototype-interview-back').attributes('href')).toBe('./story.html?story_id=81');
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(api.getCatalog).not.toHaveBeenCalled();
    await page.get('[data-testid="start-text-interview"]').trigger('click'); await flushPromises();
    expect(api.startInterview).toHaveBeenCalledExactlyOnceWith('12', { resumeMode: 'text', targetStoryId: '81' });
    expect(page.get('textarea').element.disabled).toBe(false);
    expect(new URLSearchParams(location.search).get('story_id')).toBe('81');
    expect(new URLSearchParams(location.search).get('session_id')).toBe('41');
  });

  it.each([
    '?topic_id=12&story_id=81',
    '?topic_id=12&chapter_id=3&session_id=41&story_id=81',
  ])('resumes the existing supplement with its draft after choosing text from %s', async search => {
    api.getStory.mockResolvedValue({ story_id: '81', title: '木工师傅', selected_topic: topic,
      active_supplement: { session_id: '41', status: 'in_progress' } });
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied', target_story_id: '81' }));
    sessionStorage.setItem('manji.connected.draft.41', JSON.stringify({ owner: 'owner-a', text: '后来还发生了一件事。' }));
    history.replaceState(null, '', '/web/interview.html' + search);
    const page = mount(ConnectedInterviewPage); await flushPromises();
    expect(page.get('[data-testid="interview-entry-choice"] h1').text()).toBe('补充《木工师傅》');
    expect(page.find('textarea').exists()).toBe(false);
    await page.get('[data-testid="start-text-interview"]').trigger('click'); await flushPromises();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(page.get('textarea').element.value).toBe('后来还发生了一件事。');
    expect(page.get('textarea').element.disabled).toBe(false);
  });

  it('restores the target from the server snapshot even when the URL only has a session ID', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied', target_story_id: '81' }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.get('.prototype-interview-back').attributes('href')).toBe('./story.html?story_id=81');
    expect(page.get('[data-testid="supplement-target"]').text()).toContain('木工师傅');
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(api.startBackgroundFinish).toHaveBeenCalledExactlyOnceWith('41');
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('41', { chapterId: '3', storyId: '81' }));
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it('preserves the target and failed opening session on retry', async () => {
    api.startInterview.mockRejectedValueOnce(Object.assign(new Error('首问生成失败'), { sessionId: '41' }));
    api.getInterview.mockResolvedValue(session([opening], { target_story_id: '81' }));
    const page = open('?topic_id=12&story_id=81'); await resume(page);
    expect(location.search).toContain('story_id=81');
    expect(location.search).toContain('session_id=41');
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(api.startInterview).toHaveBeenCalledTimes(1);
  });

  it('rejects a session belonging to a different target story', async () => {
    api.getInterview.mockResolvedValue(session([opening], { target_story_id: '82' }));
    const page = open('?session_id=41&story_id=81'); await flushPromises();
    expect(page.get('[role="alert"]').text()).toContain('不一致');
    expect(page.find('textarea').exists()).toBe(false);
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it('does not create a new identity to supplement an existing story', async () => {
    sessionStorage.removeItem('manji.auth_token');
    api.ensureIdentity.mockRejectedValue(Object.assign(new Error('请登录原来的账号'), { status: 401 }));
    const page = open('?topic_id=12&story_id=81'); await flushPromises();
    expect(page.get('[role="alert"]').text()).toContain('登录原来的账号');
    expect(api.ensureIdentity).toHaveBeenCalled();
    expect(api.getStory).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it('routes pending post-processing back home before starting a supplement', async () => {
    api.getStory.mockResolvedValue({ story_id: '81', title: '木工师傅', selected_topic: topic,
      pending_processing: { session_id: '40' } });
    const page = open('?topic_id=12&story_id=81'); await flushPromises();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('40', { storyId: '81' }));
    expect(api.startInterview).not.toHaveBeenCalled();
    page.unmount();
  });

  it.each(['writing_pending', 'revision_conflict', 'completed'])('shows only the result path for a supplement in %s', async status => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status, target_story_id: '81', story_id: status === 'completed' ? '81' : undefined }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.find('textarea').exists()).toBe(false);
    expect(page.find('[data-testid="start-text-interview"]').exists()).toBe(false);
    expect(page.find('[data-testid="start-voice-interview"]').exists()).toBe(false);
    expect(page.get('[data-testid="interview-result"]').attributes('href')).toBe(status === 'completed'
      ? './story.html?story_id=81&session_id=41' : finishingHomeUrl('41', { storyId: '81' }));
  });
});

describe('connected text interview', () => {
  it('follows a keyboard pan after resize and resets when the keyboard closes', async ({ onTestFinished }) => {
    const viewport = Object.assign(new EventTarget(), { scale: 1, height: 667, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    onTestFinished(() => vi.unstubAllGlobals());
    const page = open();
    await resume(page);
    const style = page.get('.is-text-screen').element.style;
    const change = async (event, values) => {
      Object.assign(viewport, values);
      viewport.dispatchEvent(new Event(event));
      await flushPromises();
    };

    await change('resize', { height: 320 });
    expect(style.getPropertyValue('--connected-text-height')).toBe('320px');
    await change('scroll', { offsetTop: 285 });
    expect(style.getPropertyValue('--connected-text-top')).toBe('285px');
    await change('resize', { height: 667, offsetTop: 0 });
    expect(style.getPropertyValue('--connected-text-top')).toBe('0px');
    expect(style.getPropertyValue('--connected-text-height')).toBe('667px');

    await change('resize', { scale: 2, height: 300, offsetTop: 100 });
    expect(style.getPropertyValue('--connected-text-top')).toBe('0px');
    expect(style.getPropertyValue('--connected-text-height')).toBe(`${window.innerHeight}px`);
  });

  it('returns a fresh topic deep link to the selection form if the account has no decade', async () => {
    api.getCatalog.mockResolvedValueOnce({ birth_decade: null, chapters: [] });
    open('?topic_id=19&chapter_id=3'); await flushPromises();
    expect(navigate).toHaveBeenCalledWith('./index.html', { replace: true });
    expect(api.startInterview).not.toHaveBeenCalled();
  });
  it.each([
    ['awaiting_first_input', null], ['interview_replied', null],
    ['reply_pending', 'interview'], ['writing_pending', 'writing'],
  ])('keeps a legacy topicless %s session and its draft read-only', async (status, nextNode) => {
    sessionStorage.setItem('manji.connected.draft.41', JSON.stringify({ owner: 'owner-a', text: '尚未提交的旧草稿', error: '', pendingInput: null }));
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status, next_node: nextNode, selected_topic: null }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(page.get('textarea').element.value).toBe('尚未提交的旧草稿');
    expect(page.get('textarea').element.readOnly).toBe(true);
    expect(page.get('textarea').element.disabled).toBe(false);
    expect(page.get('[data-testid="legacy-select-topic"]').attributes('href')).toBe('./index.html');
    for (const action of ['start-voice-interview', 'start-text-interview', 'send-answer', 'finish-interview', 'retry-reply', 'interview-result']) {
      expect(page.find(`[data-testid="${action}"]`).exists()).toBe(false);
    }
    expect(new URLSearchParams(location.search).get('session_id')).toBe('41');
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(api.submitText).not.toHaveBeenCalled();
    expect(api.retryInterview).not.toHaveBeenCalled();
    expect(api.finishInterview).not.toHaveBeenCalled();
  });

  it.each(['memory_update', 'summary'])('keeps organization available for a topicless story pending %s', async nextNode => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'writing_pending', next_node: nextNode, selected_topic: null }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.get('[data-testid="interview-result"]').attributes('href')).toBe(finishingHomeUrl('41'));
    expect(page.find('[data-testid="legacy-select-topic"]').exists()).toBe(false);
    expect(page.find('textarea').exists()).toBe(false);
  });

  it('keeps a completed topicless story accessible', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'completed', story_id: '81', selected_topic: null }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.get('[data-testid="interview-result"]').attributes('href')).toBe('./story.html?story_id=81&session_id=41');
    expect(page.find('[data-testid="legacy-select-topic"]').exists()).toBe(false);
  });

  it.each(['', '?chapter_id=3'])('shows the global entrance or disabled chapter choices without starting a session at %s', async search => {
    sessionStorage.removeItem('manji.auth_token');
    const page = open(search); await flushPromises();
    if (search) {
      expect(page.find('[data-testid="interview-entry-choice"]').exists()).toBe(true);
      expect(page.get('h1').text()).toBe('青年生活');
      expect(page.find('[data-testid="interview-entry-choice"] p').exists()).toBe(false);
    } else {
      expect(page.find('[data-testid="interview-entry-choice"]').exists()).toBe(false);
      expect(page.get('h1').text()).toBe('和小暖聊聊');
      expect(page.get('h1 + .prototype-interview-description').text())
        .toBe('想起点什么随时可以从这里开始，不用再回去找讲述的章节。如果有上次没有讲完的经历，我会提醒您具体讲到哪里了。');
      expect(page.find('.prototype-interview-label').exists()).toBe(false);
    }
    expect(document.title).toBe(search ? '慢记 · 青年生活' : '慢记 · 和小暖聊聊');
    expect(page.get('.prototype-interview-back').attributes('href'))
      .toBe(search ? './index.html?chapter_id=3' : './index.html');
    expect(page.find('[data-testid="select-topic"]').exists()).toBe(false);
    expect(page.get('[data-testid="start-text-interview"]').element.disabled).toBe(Boolean(search));
    expect(page.get('[data-testid="start-voice-interview"]').element.disabled).toBe(Boolean(search));
    expect(page.get('[data-testid="start-text-interview"]').text()).toBe(search ? '文字访谈' : '文字讲述');
    expect(page.get('[data-testid="start-voice-interview"]').text()).toBe(search ? '语音访谈' : '语音讲述');
    expect(page.text()).not.toContain(topic.title);
    expect(page.find('textarea').exists()).toBe(false);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    expect(page.find('[data-testid="interview-entry-choice"]').exists()).toBe(Boolean(search));
    if (search) expect(api.getCatalog).toHaveBeenCalled();
    else expect(api.getCatalog).not.toHaveBeenCalled();
    expect(api.ensureIdentity).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it('starts a global text interview, exchanges two turns, and restores the same conversation after refresh', async () => {
    api.getInterview.mockResolvedValue(globalSession());
    const page = open(''); await flushPromises();
    expect(api.startInterview).not.toHaveBeenCalled();
    await resume(page);
    expect(api.startInterview).toHaveBeenCalledExactlyOnceWith(undefined, { resumeMode: 'text' });
    expect(new URLSearchParams(location.search).get('session_id')).toBe('41');
    expect(page.get('h1').text()).toBe('和小暖聊聊');
    expect(page.find('.prototype-interview-label').exists()).toBe(false);
    expect(page.get('textarea').element.readOnly).toBe(false);

    const messages = [globalOpening];
    for (const [text, response] of [
      [answer.content, reply.content],
      ['师傅第一次让我独立做了一张椅子。', '那张椅子做完时，您是什么心情？'],
    ]) {
      await page.get('textarea').setValue(text);
      messages.push({ id: messages.length + 1, role: 'user', content: text },
        { id: messages.length + 2, role: 'assistant', content: response });
      api.getInterview.mockResolvedValue(globalSession([...messages], { status: 'interview_replied' }));
      await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
      expect(api.submitText).toHaveBeenLastCalledWith('41', text);
      expect(page.get('textarea').element.value).toBe('');
      expect(page.text()).toContain(response);
    }
    expect(api.submitText).toHaveBeenCalledTimes(2);
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(false);
    await page.get('textarea').setValue('后来我还做过一张桌子。');
    window.dispatchEvent(new Event('pagehide')); await flushPromises();
    expect(JSON.parse(sessionStorage.getItem('manji.connected.draft.41')).text).toBe('后来我还做过一张桌子。');
    page.unmount();

    const restored = open('?session_id=41'); await flushPromises();
    expect(restored.get('h1').text()).toBe('和小暖聊聊');
    expect(document.title).toBe('慢记 · 和小暖聊聊');
    expect(restored.find('.prototype-interview-label').exists()).toBe(false);
    expect(restored.findAll('[data-testid="message"]')).toHaveLength(5);
    expect(restored.get('textarea').element.value).toBe('后来我还做过一张桌子。');
    expect(restored.get('textarea').element.readOnly).toBe(false);
    expect(restored.get('[data-testid="finish-interview"]').element.disabled).toBe(true);
    await resume(restored);
    expect(restored.get('textarea').element.disabled).toBe(false);
    expect(api.startInterview).toHaveBeenCalledTimes(1);
    expect(api.finishInterview).not.toHaveBeenCalled();
  });

  it('keeps an existing session readable when its older snapshot has no selected topic', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied', selected_topic: null }));
    const page = open('?session_id=41'); await flushPromises();
    expect(api.getInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(page.get('h1').text()).toBe('讲述');
    expect(page.find('[data-testid="select-topic"]').exists()).toBe(false);
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it.each([false, true])('reloads the selected topic after the initial catalog read is hidden (return before response: %s)', async returnBeforeResponse => {
    sessionStorage.removeItem('manji.auth_token');
    const pending = deferred(); api.getCatalog.mockReturnValueOnce(pending.promise);
    const page = open(); await flushPromises();
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    if (returnBeforeResponse) {
      hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
      expect(api.getCatalog).toHaveBeenCalledTimes(1);
    }
    pending.resolve({ chapters: [{ id: '3', title: '旧目录响应', topics: [{ ...topic, title: '过期的话题标题' }] }] });
    await flushPromises();
    if (!returnBeforeResponse) {
      expect(api.getCatalog).toHaveBeenCalledTimes(1);
      hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    }
    expect(api.getCatalog).toHaveBeenCalledTimes(2);
    expect(document.title).toBe(`慢记 · ${topic.title}`);
    expect(page.find('[data-testid="interview-entry-choice"]').exists()).toBe(true);
    expect(page.get('h1').text()).toBe('直接和小暖讲述您的经历');
    expect(page.text()).not.toContain(topic.description);
    expect(page.text()).not.toContain('过期的话题标题');
    expect(page.get('[data-testid="start-text-interview"]').element.disabled).toBe(false);
    expect(api.ensureIdentity).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it('only reads the catalog on arrival and creates exactly once after an explicit start', async () => {
    const pending = deferred(); api.startInterview.mockReturnValue(pending.promise);
    const page = open(); await flushPromises();
    expect(page.get('[data-testid="interview-entry-choice"]').findAll('button').map(button => button.text()))
      .toEqual(['语音讲述', '文字讲述', '上传照片讲述']);
    expect(page.findAll('button')).toHaveLength(3);
    expect(page.get('h1').text()).toBe('直接和小暖讲述您的经历');
    expect(page.find('[data-testid="interview-entry-choice"] p').exists()).toBe(false);
    expect(page.text()).not.toContain(topic.description);
    expect(page.find('textarea').exists()).toBe(false);
    expect(page.find('[data-testid="finish-interview"]').exists()).toBe(false);
    expect(api.ensureIdentity).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
    const button = page.get('[data-testid="start-text-interview"]').element;
    button.click(); button.click(); await flushPromises();
    expect(api.startInterview).toHaveBeenCalledExactlyOnceWith('12', { resumeMode: 'text' });
    pending.resolve({ session_id: '41', status: 'awaiting_first_input', opening_text: opening.content });
    await flushPromises();
    expect(new URLSearchParams(location.search).get('session_id')).toBe('41');
    expect(page.get('h1').text()).toBe(topic.title);
    expect(page.get('[data-testid="message"]').text()).toContain(opening.content);
  });

  it('keeps the failed opening session and retries it instead of creating another', async () => {
    api.startInterview.mockRejectedValueOnce(Object.assign(new Error('首问生成失败，请重试'), { sessionId: '41' }));
    const page = open(); await flushPromises();
    await page.get('[data-testid="start-text-interview"]').trigger('click'); await flushPromises();
    expect(location.search).toContain('session_id=41');
    expect(page.get('[role="alert"]').text()).toContain('首问生成失败');
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(api.startInterview).toHaveBeenCalledTimes(1);
    expect(page.text()).toContain(opening.content);
  });

  it('renders server history after refresh and retains a draft when leaving and returning', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const page = open('?session_id=41'); await resume(page);
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(page.find('[data-testid="switch-interview-mode"]').exists()).toBe(false);
    expect(page.find('[data-testid="start-voice-interview"]').exists()).toBe(false);
    await page.get('textarea').setValue('还有一件事想接着说。');
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(page.find('[data-testid="interview-entry-choice"]').exists()).toBe(false);
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(page.get('textarea').element.value).toBe('还有一件事想接着说。');
    expect(page.get('textarea').element.disabled).toBe(false);
    expect(page.find('[data-testid="switch-interview-mode"]').exists()).toBe(false);
    expect(page.find('[data-testid="start-voice-interview"]').exists()).toBe(false);
    expect(page.find('[data-testid="pause-interview"]').exists()).toBe(false);
    expect(page.get('[data-testid="upload-photo"]').element.disabled).toBe(false);
    expect(api.submitText).not.toHaveBeenCalled();
    page.unmount();
    const restored = open('?session_id=41'); await flushPromises();
    expect(restored.find('[data-testid="interview-entry-choice"]').exists()).toBe(true);
    expect(restored.find('textarea').exists()).toBe(false);
    expect(restored.find('[data-testid="message"]').exists()).toBe(false);
    expect(restored.find('[data-testid="finish-interview"]').exists()).toBe(false);
    expect(JSON.parse(sessionStorage.getItem('manji.connected.draft.41')).text).toBe('还有一件事想接着说。');
    await resume(restored);
    expect(restored.get('textarea').element.value).toBe('还有一件事想接着说。');
    expect(restored.get('textarea').element.disabled).toBe(false);
    expect(restored.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(api.startInterview).not.toHaveBeenCalled();
  });

  it('reconciles a timed-out input with saved history and never resends it', async () => {
    const page = open('?session_id=41'); await resume(page);
    await page.get('textarea').setValue(answer.content);
    api.submitText.mockRejectedValueOnce(Object.assign(new Error('请求超时'), { code: 'REQUEST_TIMEOUT' }));
    api.getInterview.mockResolvedValueOnce(session([opening, answer, reply], { status: 'interview_replied' }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(api.submitText).toHaveBeenCalledExactlyOnceWith('41', answer.content);
    expect(page.get('textarea').element.value).toBe('');
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(page.find('[role="alert"]').exists()).toBe(false);
    expect(api.retryInterview).not.toHaveBeenCalled();
  });

  it('retries a saved pending turn without appending the user text again', async () => {
    const page = open('?session_id=41'); await resume(page);
    await page.get('textarea').setValue(answer.content);
    api.submitText.mockRejectedValueOnce(new Error('回复失败'));
    api.getInterview.mockResolvedValueOnce(session([opening, answer], { status: 'reply_pending', next_node: 'interview' }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(page.get('textarea').element.value).toBe('');
    api.getInterview.mockResolvedValueOnce(session([opening, answer, reply], { status: 'interview_replied' }));
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.submitText).toHaveBeenCalledTimes(1);
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
  });

  it('shows the safe model-account error after confirming the global answer was saved and retries without resending', async () => {
    api.getInterview.mockResolvedValue(globalSession());
    const page = open('?session_id=41'); await resume(page);
    await page.get('textarea').setValue(answer.content);
    const detail = '模型账户暂不可用，请检查账户状态或余额后重试。';
    api.submitText.mockRejectedValueOnce(Object.assign(new Error(detail), {
      code: 'MODEL_ACCOUNT_UNAVAILABLE', status: 503,
    }));
    api.getInterview.mockResolvedValueOnce(globalSession([globalOpening, answer], {
      status: 'reply_pending', next_node: 'interview',
    }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(page.get('[role="alert"]').text()).toBe(`文字已收到并保存。${detail}`);
    expect(page.get('textarea').element.value).toBe('');
    expect(page.findAll('[data-testid="message"]')).toHaveLength(2);

    api.getInterview.mockResolvedValueOnce(globalSession([globalOpening, answer, reply], {
      status: 'interview_replied',
    }));
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.submitText).toHaveBeenCalledExactlyOnceWith('41', answer.content);
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(page.findAll('[data-testid="message"]')).toHaveLength(3);
    expect(page.find('[role="alert"]').exists()).toBe(false);
  });

  it('keeps uncertain text and blocks another send until a fresh read succeeds', async () => {
    const page = open('?session_id=41'); await resume(page);
    await page.get('textarea').setValue(answer.content);
    api.submitText.mockRejectedValueOnce(new Error('请求超时'));
    api.getInterview.mockRejectedValueOnce(new Error('暂时无法连接'));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(page.get('textarea').element.value).toBe(answer.content);
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
    expect(page.get('[role="alert"]').text()).toContain('先重新读取记录');
    api.getInterview.mockResolvedValueOnce(session([opening, answer, reply], { status: 'interview_replied' }));
    await page.get('[data-testid="refresh-interview"]').trigger('click'); await flushPromises();
    expect(page.get('textarea').element.value).toBe('');
    expect(api.submitText).toHaveBeenCalledTimes(1);
  });

  it('restores an uncertain input warning and pending input together with the draft', async () => {
    const pendingInput = { text: answer.content, ids: [String(opening.id)] };
    const warning = '尚未确认这段文字已保存，请核对记录后再发送。';
    sessionStorage.setItem('manji.connected.draft.41', JSON.stringify({ owner: 'owner-a',
      text: answer.content, error: warning, pendingInput }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.find('[data-testid="interview-entry-choice"]').exists()).toBe(true);
    expect(page.find('textarea').exists()).toBe(false);
    expect(page.get('[role="alert"]').text()).toBe(warning);
    const saved = JSON.parse(sessionStorage.getItem('manji.connected.draft.41'));
    expect(saved.text).toBe(answer.content);
    expect(saved.pendingInput).toEqual(pendingInput);
    expect(saved.error).toBe(warning);
    await resume(page);
    expect(page.get('textarea').element.value).toBe(answer.content);
    expect(api.submitText).not.toHaveBeenCalled();
  });

  it('returns home only after the background finish request has been accepted', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const pending = deferred(); api.startBackgroundFinish.mockReturnValueOnce(pending.promise);
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(api.startBackgroundFinish).toHaveBeenCalledExactlyOnceWith('41');
    expect(navigate).not.toHaveBeenCalled();
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(true);
    pending.resolve({ session_id: '41', status: 'running' }); await flushPromises();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('41', { chapterId: '3' }));
    expect(api.finishInterview).not.toHaveBeenCalled();
  });

  it.each([false, true])('returns home after a hidden finish is accepted without reading the locked interview (visible before acceptance: %s)', async visibleBeforeAcceptance => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const pending = deferred(); api.startBackgroundFinish.mockReturnValueOnce(pending.promise);
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    const previousReads = api.getInterview.mock.calls.length;
    hidden = true; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    if (visibleBeforeAcceptance) {
      hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
      expect(navigate).not.toHaveBeenCalled();
      expect(api.getInterview).toHaveBeenCalledTimes(previousReads);
    }
    pending.resolve({ session_id: '41', status: 'running' }); await flushPromises();
    if (!visibleBeforeAcceptance) {
      expect(navigate).not.toHaveBeenCalled();
      hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    }
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('41', { chapterId: '3' }));
    expect(api.getInterview).toHaveBeenCalledTimes(previousReads);
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(api.getInterview).toHaveBeenCalledTimes(previousReads);
  });

  it.each(['account change', 'unmount'])('discards a hidden accepted destination after %s', async invalidation => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const pending = deferred(); api.startBackgroundFinish.mockReturnValueOnce(pending.promise);
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    const previousReads = api.getInterview.mock.calls.length;
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    pending.resolve({ session_id: '41', status: 'running' }); await flushPromises();
    if (invalidation === 'account change') {
      sessionStorage.setItem('manji.auth_token', 'owner-b');
      window.dispatchEvent(new Event('manji:auth-changed'));
    } else page.unmount();
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
    expect(api.getInterview).toHaveBeenCalledTimes(previousReads);
  });

  it('does not navigate when background acceptance arrives after unmount', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const pending = deferred(); api.startBackgroundFinish.mockReturnValueOnce(pending.promise);
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    page.unmount();
    pending.resolve({ session_id: '41', status: 'running' }); await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('only organizes a global interview after the explicit end-and-organize action', async () => {
    api.getInterview.mockResolvedValue(globalSession([globalOpening, answer, reply], { status: 'interview_replied' }));
    const page = open('?session_id=41'); await resume(page);
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(api.finishInterview).not.toHaveBeenCalled();
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(api.startBackgroundFinish).toHaveBeenCalledExactlyOnceWith('41');
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('41'));
    expect(api.finishInterview).not.toHaveBeenCalled();
  });

  it('keeps the narration available when the task is not accepted and allows an explicit retry', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    api.startBackgroundFinish.mockRejectedValueOnce(new Error('网络暂时不可用，请重试。'));
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
    expect(page.get('[role="alert"]').text()).toContain('网络暂时不可用');
    expect(page.text()).toContain(answer.content);
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(false);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(api.startBackgroundFinish).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('41', { chapterId: '3' }));
  });

  it.each(['failed', 'conflict', 'idle'])('does not leave the page when the task response is %s', async status => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    api.startBackgroundFinish.mockResolvedValueOnce({ session_id: '41', status, error: '讲述已保留，请重试。' });
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
    expect(page.get('[role="alert"]').text()).toContain('讲述已保留');
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(false);
  });

  it('preserves the assigned chapter when a global background task has already completed', async () => {
    api.getInterview.mockResolvedValue(globalSession([globalOpening, answer, reply], { status: 'interview_replied' }));
    api.startBackgroundFinish.mockResolvedValueOnce({ session_id: '41', status: 'completed', story_id: '81', selected_topic: topic });
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(navigate).toHaveBeenCalledExactlyOnceWith(finishingHomeUrl('41', { chapterId: '3' }));
  });

  it('accepts an already archived job without requiring a story id', async () => {
    api.getInterview.mockResolvedValue(globalSession([globalOpening, answer, reply], { status: 'interview_replied' }));
    api.startBackgroundFinish.mockResolvedValueOnce({ session_id: '41', status: 'archived_without_story' });
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('./index.html');
    expect(page.find('[role="alert"]').exists()).toBe(false);
  });

  it.each([
    { selected_topic: null, interview_scope: 'global' }, { selected_topic: null }, { target_story_id: '81' },
  ])('opens an archived session as a read-only record with %j', async extra => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'archived_without_story', ...extra }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.text()).toContain(answer.content);
    expect(page.text()).not.toContain('没有生成故事');
    expect(page.text()).not.toContain('整理后会更新');
    expect(page.get('[data-testid="interview-result"]').attributes('href')).toBe('./history.html?session_id=41');
    expect(page.find('textarea, input, [data-testid="finish-interview"], [data-testid="start-voice-interview"], [data-testid="start-text-interview"]').exists()).toBe(false);
    expect(api.getStory).not.toHaveBeenCalled();
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('ignores an accepted finish result after the account changes', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const pending = deferred(); api.startBackgroundFinish.mockReturnValueOnce(pending.promise);
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    sessionStorage.setItem('manji.auth_token', 'owner-b');
    window.dispatchEvent(new Event('manji:auth-changed')); await flushPromises();
    pending.resolve({ session_id: '41', status: 'running' }); await flushPromises();
    expect(navigate).not.toHaveBeenCalled();
    expect(page.text()).toContain('登录状态已变化');
  });

  it.each(['writing', 'memory_update', 'summary'])('offers only continued organization for an ended session pending %s', async nextNode => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], {
      status: 'writing_pending', next_node: nextNode, story_id: nextNode === 'writing' ? undefined : '81',
    }));
    const page = open('?session_id=41'); await flushPromises();
    const result = page.get('[data-testid="interview-result"]');
    expect(result.text()).toBe('继续整理');
    expect(result.attributes('href')).toBe(finishingHomeUrl('41'));
    expect(page.find('textarea').exists()).toBe(false);
    expect(page.find('[data-testid="send-answer"]').exists()).toBe(false);
    expect(page.find('[data-testid="start-text-interview"]').exists()).toBe(false);
    expect(page.find('[data-testid="start-voice-interview"]').exists()).toBe(false);
    expect(api.submitText).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(api.finishInterview).not.toHaveBeenCalled();
  });

  it('does not show an old reply after the account changes', async () => {
    const page = open('?session_id=41'); await resume(page);
    const pending = deferred(); api.submitText.mockReturnValueOnce(pending.promise);
    await page.get('textarea').setValue(answer.content);
    await page.get('[data-testid="send-answer"]').trigger('click');
    sessionStorage.setItem('manji.auth_token', 'owner-b'); window.dispatchEvent(new Event('manji:auth-changed'));
    pending.resolve({ session_id: '41', assistant_text: '旧账号的私密内容' }); await flushPromises();
    expect(page.text()).not.toContain(opening.content);
    expect(page.text()).not.toContain('旧账号的私密内容');
    expect(page.find('textarea').exists()).toBe(false);
    expect(page.text()).toContain('登录状态已变化');
  });

  it('does not apply a hidden or unmounted response and requires reconciliation on return', async () => {
    const page = open('?session_id=41'); await resume(page);
    const pending = deferred(); api.submitText.mockReturnValueOnce(pending.promise);
    await page.get('textarea').setValue(answer.content);
    await page.get('[data-testid="send-answer"]').trigger('click');
    const previousReads = api.getInterview.mock.calls.length;
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    pending.resolve({ session_id: '41', assistant_text: '迟到的回复' }); await flushPromises();
    expect(api.getInterview).toHaveBeenCalledTimes(previousReads);
    expect(page.text()).not.toContain('迟到的回复');
    api.getInterview.mockResolvedValueOnce(session([opening, answer, reply], { status: 'interview_replied' }));
    hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    expect(page.text()).toContain(reply.content);
    expect(page.get('textarea').element.value).toBe('');
    page.unmount();
    window.dispatchEvent(new Event('pageshow')); await flushPromises();
    expect(api.getInterview).toHaveBeenCalledTimes(previousReads + 1);
  });

  it('requires login when starting a new interview without a token', async () => {
    sessionStorage.removeItem('manji.auth_token');
    api.ensureIdentity.mockRejectedValue(Object.assign(new Error('请登录原来的账号'), { status: 401 }));
    const page = open(); await flushPromises();
    await page.get('[data-testid="start-text-interview"]').trigger('click'); await flushPromises();
    expect(api.ensureIdentity).toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(page.get('[role="alert"]').text()).toContain('登录原来的账号');
    expect(page.get('a[href*="login.html"]').attributes('href')).toContain('next=');
  });

  it('does not create a guest identity when reopening an existing session without a token', async () => {
    sessionStorage.removeItem('manji.auth_token');
    api.ensureIdentity.mockRejectedValue(Object.assign(new Error('请登录原来的账号'), { status: 401 }));
    const page = open('?session_id=41'); await flushPromises();
    expect(page.get('[role="alert"]').text()).toContain('登录原来的账号');
    expect(api.ensureIdentity).toHaveBeenCalled();
    expect(api.getInterview).not.toHaveBeenCalled();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(new URLSearchParams(location.search).get('session_id')).toBe('41');
    await page.get('[data-testid="start-text-interview"]').trigger('click'); await flushPromises();
    expect(api.ensureIdentity).toHaveBeenCalled();
  });
});

describe('connected text photo messages', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC', 'base64');
  const file = (name = 'old-memory.png', type = 'image/png') => new File([png], name, { type });
  const photoMessage = (text = '') => ({ id: 4, role: 'user', content: text, image_ids: [9] });
  const photoReply = { id: 5, role: 'assistant', content: '这张照片是在什么地方拍的？', image_ids: [] };
  async function returnPhoto(input, image) {
    Object.defineProperty(input.element, 'files', { configurable: true, value: image ? [image] : [] });
    await input.trigger('change'); await flushPromises();
  }
  async function choosePhoto(page, image) {
    await page.get('[data-testid="upload-photo"]').trigger('click');
    await returnPhoto(page.get('[data-testid="photo-input"]'), image);
  }
  beforeEach(() => {
    let nextUrl = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:interview-photo-${++nextUrl}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  it('previews locally, keeps the draft on replacement and sends one first photo with text', async () => {
    const page = open('?topic_id=12&story_id=81'); await flushPromises();
    const input = page.get('[data-testid="photo-input"]');
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(input, null);
    expect(page.find('.photo-start').exists()).toBe(false);
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(input, file());
    expect(page.get('.photo-preview img').attributes('src')).toBe('blob:interview-photo-1');
    expect(page.find('textarea').exists()).toBe(false);
    await page.get('[data-testid="photo-text"]').trigger('click');
    const send = page.get('[data-testid="send-first-photo"]');
    await page.get('textarea').setValue('  ');
    expect(send.element.disabled).toBe(true);
    await page.get('textarea').setValue('  外婆家。 ');
    const replacement = file('home.png');
    await page.get('.photo-start header .photo-link').trigger('click');
    await returnPhoto(input, replacement);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:interview-photo-1');
    expect(page.get('textarea').element.value).toBe('  外婆家。 ');
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();

    api.startInterview.mockResolvedValueOnce({ session_id: '41', status: 'awaiting_photo', resume_mode: 'text' });
    api.getInterview.mockResolvedValue(session([photoMessage('外婆家。'), photoReply], {
      status: 'interview_replied', target_story_id: '81',
    }));
    const upload = deferred();
    api.uploadInterviewPhoto.mockReturnValueOnce(upload.promise);
    send.element.click(); send.element.click(); await flushPromises();
    expect(page.get('.photo-start .photo-progress').text()).toBe('正在与小暖分享这段回忆');
    expect(page.get('.photo-caption').text()).toBe('外婆家。');
    expect(page.find('[data-testid="send-first-photo"]').exists()).toBe(false);
    upload.resolve({ status: 'interview_replied' }); await flushPromises();
    expect(page.find('.photo-progress').exists()).toBe(false);
    expect(api.startInterview).toHaveBeenCalledExactlyOnceWith('12', { targetStoryId: '81', resumeMode: 'text', entrySource: 'photo' });
    expect(api.uploadInterviewPhoto).toHaveBeenCalledExactlyOnceWith('41', replacement, '外婆家。', { firstTurn: true });
    expect(api.submitText).not.toHaveBeenCalled();
    expect(page.get('.connected-text-messages').text()).toContain(photoReply.content);
    expect(page.get('textarea').element.value).toBe('');
  });

  it('returns to the same photo and editable draft when the first upload fails', async () => {
    const page = open(); await flushPromises();
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(page.get('[data-testid="photo-input"]'), file());
    await page.get('[data-testid="photo-text"]').trigger('click');
    await page.get('textarea').setValue('老家的小院。');
    const waiting = session([], { status: 'awaiting_photo', resume_mode: 'text' });
    api.startInterview.mockResolvedValueOnce(waiting);
    api.getInterview.mockResolvedValue(waiting);
    api.uploadInterviewPhoto.mockRejectedValueOnce(new Error('上传失败'));
    await page.get('[data-testid="send-first-photo"]').trigger('click'); await flushPromises();
    expect(page.find('.photo-progress').exists()).toBe(false);
    expect(page.get('[role="alert"]').text()).toContain('上传失败');
    expect(page.get('.photo-preview img').attributes('src')).toBe('blob:interview-photo-1');
    expect(page.get('textarea').element.value).toBe('老家的小院。');
    expect(page.get('[data-testid="send-first-photo"]').element.disabled).toBe(false);
  });

  it('appends a photo and text to the same chapter interview without repeating the opening', async () => {
    const history = [opening, answer, reply];
    api.getInterview.mockResolvedValue(session(history, { status: 'interview_replied', resume_mode: 'voice' }));
    const page = open('?chapter_id=3&topic_id=12&session_id=41'); await flushPromises();
    expect(page.get('[data-testid="interview-entry-choice"]').findAll('button').map(button => button.text()))
      .toEqual(['语音讲述', '文字讲述', '上传照片讲述']);
    const image = file(), text = '这是师傅的工作台。';
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(page.get('[data-testid="photo-input"]'), image);
    await page.get('[data-testid="photo-text"]').trigger('click');
    await page.get('textarea').setValue(text);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    api.uploadInterviewPhoto.mockImplementationOnce(async () => {
      api.getInterview.mockResolvedValue(session([...history, photoMessage(text), photoReply], { status: 'interview_replied' }));
    });
    await page.get('[data-testid="send-first-photo"]').trigger('click'); await flushPromises();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(api.updateInterviewMode).toHaveBeenCalledExactlyOnceWith('41', 'text');
    expect(api.uploadInterviewPhoto).toHaveBeenCalledExactlyOnceWith('41', image, text);
    expect(api.submitText).not.toHaveBeenCalled();
    expect(page.get('.connected-text-messages').text()).toContain(answer.content);
    expect(page.get('.connected-text-messages').text()).toContain(photoReply.content);
    expect(page.get('textarea').element.value).toBe('');
  });

  it('keeps an unsent chapter draft when leaving the photo preview', async () => {
    const text = '我还想讲讲师傅。';
    sessionStorage.setItem('manji.connected.draft.41', JSON.stringify({ owner: 'owner-a', text }));
    const page = open('?chapter_id=3&topic_id=12&session_id=41'); await flushPromises();
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(page.get('[data-testid="photo-input"]'), file());
    expect(page.find('[data-testid="photo-voice"]').exists()).toBe(true);
    await page.get('.photo-start header button').trigger('click');
    await resume(page);
    expect(page.get('textarea').element.value).toBe(text);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
  });

  it('continues an awaiting_photo session and retries only the failed reply', async () => {
    api.getInterview.mockResolvedValue(session([], { status: 'awaiting_photo', resume_mode: 'voice' }));
    const page = open('?session_id=41'); await flushPromises();
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(page.get('[data-testid="photo-input"]'), file());
    await page.get('[data-testid="photo-text"]').trigger('click');
    await page.get('textarea').setValue('外婆家。');
    const saved = photoMessage('外婆家。');
    api.uploadInterviewPhoto.mockImplementationOnce(async () => {
      api.getInterview.mockResolvedValue(session([saved], { status: 'reply_pending' }));
      throw new Error('回复失败');
    });
    await page.get('[data-testid="send-first-photo"]').trigger('click'); await flushPromises();
    expect(api.startInterview).not.toHaveBeenCalled();
    expect(api.updateInterviewMode).toHaveBeenCalledExactlyOnceWith('41', 'text');
    api.getInterview.mockResolvedValue(session([saved, photoReply], { status: 'interview_replied' }));
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(api.uploadInterviewPhoto).toHaveBeenCalledTimes(1);
    expect(page.get('.connected-text-messages').text()).toContain(photoReply.content);
  });

  it('keeps the chat attachment next to send and the finish action in the header', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const page = open(); await flushPromises();
    expect(page.get('[data-testid="interview-entry-choice"]').findAll('button').map(button => button.text()))
      .toEqual(['语音讲述', '文字讲述', '上传照片讲述']);
    expect(page.find('.is-text-screen').exists()).toBe(false);
    expect(page.find('[data-testid="upload-photo"]').exists()).toBe(false);
    await resume(page);
    expect(page.get('[data-testid="connected-interview-page"]').classes()).toContain('is-text-screen');
    const messages = page.findAll('[data-testid="message"]');
    expect(messages[0].classes()).toContain('is-assistant');
    expect(messages[1].classes()).toContain('is-user');
    expect(messages[1].text()).toBe(answer.content);
    expect(page.get('header [data-testid="finish-interview"]').text()).toBe('结束并整理');
    expect(page.get('textarea').attributes('rows')).toBe('2');
    expect(page.get('.connected-text-tools [data-testid="upload-photo"]').text()).toBe('加照片');
    expect(page.get('.connected-text-tools [data-testid="send-answer"]').text()).toBe('发送');
    expect(page.find('[data-testid="pause-interview"]').exists()).toBe(false);
    expect(page.find('[data-testid="switch-interview-mode"]').exists()).toBe(false);
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
    await page.get('[data-testid="send-answer"]').trigger('click');
    expect(api.submitText).not.toHaveBeenCalled();
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
  });

  it.each(['', '这张照片是在老家拍的。'])('stages a photo and sends it only with the explicit send action (caption %j)', async caption => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const page = open('?session_id=41'); await resume(page);
    const image = file(); await choosePhoto(page, image);
    const previewUrl = page.get('[data-testid="selected-photo"] img').attributes('src');
    expect(page.get('[data-testid="upload-photo"]').text()).toBe('换一张');
    expect(page.get('[data-testid="selected-photo"]').text()).toContain(image.name);
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(true);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    expect(api.submitText).not.toHaveBeenCalled();
    await page.get('textarea').setValue(caption);
    const pending = deferred(); api.uploadInterviewPhoto.mockReturnValueOnce(pending.promise);
    await page.get('[data-testid="send-answer"]').trigger('click');
    expect(api.uploadInterviewPhoto).toHaveBeenCalledExactlyOnceWith('41', image, caption);
    expect(page.get('.photo-progress').text()).toBe('正在与小暖分享这张照片');
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
    expect(page.get('[data-testid="upload-photo"]').element.disabled).toBe(true);
    await page.get('[data-testid="send-answer"]').trigger('click');
    expect(api.uploadInterviewPhoto).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(sessionStorage.getItem('manji.connected.draft.41'));
    expect(stored.pendingInput).toEqual({ text: caption, ids: ['1', '2', '3'], photo: true });
    expect(JSON.stringify(stored)).not.toContain(image.name);
    expect(JSON.stringify(stored)).not.toContain(previewUrl);
    api.getInterview.mockResolvedValueOnce(session([opening, answer, reply, photoMessage(caption), photoReply], { status: 'interview_replied' }));
    pending.resolve({ session_id: '41', status: 'interview_replied' }); await flushPromises();
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(page.get('textarea').element.value).toBe('');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(previewUrl);
    expect(api.getInterviewPhoto).toHaveBeenCalledWith('41', 9);
    expect(page.get('[data-testid="interview-photo"] img').attributes('alt')).toBe('回忆照片 1');
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(false);
    expect(JSON.parse(sessionStorage.getItem('manji.connected.draft.41')).pendingInput).toBeNull();
    expect(api.submitText).not.toHaveBeenCalled();
  });

  it('preserves a selection on picker cancellation and releases previews when replacing or removing it', async () => {
    api.getInterview.mockResolvedValue(session([opening, answer, reply], { status: 'interview_replied' }));
    const page = open('?session_id=41'); await resume(page);
    await choosePhoto(page, file());
    const firstUrl = page.get('[data-testid="selected-photo"] img').attributes('src');
    await choosePhoto(page, null);
    expect(page.get('[data-testid="selected-photo"] img').attributes('src')).toBe(firstUrl);
    await choosePhoto(page, file('another.png'));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(firstUrl);
    const replacementUrl = page.get('[data-testid="selected-photo"] img').attributes('src');
    await page.get('[aria-label="移除待发送图片"]').trigger('click');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(replacementUrl);
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(false);
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
  });

  it.each(['empty', 'oversize'])('rejects an %s image without uploading', async kind => {
    const page = open('?session_id=41'); await resume(page);
    const image = kind === 'empty' ? new File([], 'empty.png', { type: 'image/png' }) : file();
    if (kind === 'oversize') Object.defineProperty(image, 'size', { value: 10 * 1024 * 1024 + 1 });
    await choosePhoto(page, image);
    expect(page.get('[role="alert"]').text()).toMatch(kind === 'empty' ? /空/ : /10 MB/);
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('shows the server photo rejection and keeps the draft editable', async () => {
    const page = open('?session_id=41'); await resume(page);
    const image = new File(['<svg/>'], 'document.svg', { type: 'image/svg+xml' });
    await choosePhoto(page, image);
    expect(URL.createObjectURL.mock.calls[0][0].type).toBe('application/octet-stream');
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    await page.get('textarea').setValue('门前的小桥');
    api.uploadInterviewPhoto.mockRejectedValueOnce(new Error('无法识别这张照片，请重新选择。'));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(api.uploadInterviewPhoto).toHaveBeenCalledExactlyOnceWith('41', image, '门前的小桥');
    expect(page.get('[role="alert"]').text()).toContain('无法识别这张照片');
    expect(page.get('textarea').element.value).toBe('门前的小桥');
    expect(page.get('[data-testid="upload-photo"]').element.disabled).toBe(false);
  });

  it.each(['decode', 'object URL'])('sends the original file when local %s fails', async failure => {
    const page = open('?session_id=41'); await resume(page);
    const image = file('IMG_0123.bin', failure === 'decode' ? '' : 'application/octet-stream');
    if (failure === 'object URL') URL.createObjectURL.mockImplementationOnce(() => { throw new Error('unavailable'); });
    await choosePhoto(page, image);
    if (failure === 'decode') await page.get('[data-testid="selected-photo"] img').trigger('error');
    expect(page.get('[data-testid="selected-photo"]').text()).toContain('无法预览，仍可发送');
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(false);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage(), photoReply], { status: 'interview_replied' }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(api.uploadInterviewPhoto.mock.calls[0][1]).toBe(image);
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
  });

  it('allows a first photo and caption when a preview URL cannot be created', async () => {
    const page = open(); await flushPromises();
    const image = file('family.heic', '');
    URL.createObjectURL.mockImplementationOnce(() => { throw new Error('unavailable'); });
    await page.get('[data-testid="start-photo-interview"]').trigger('click');
    await returnPhoto(page.get('[data-testid="photo-input"]'), image);
    expect(page.get('.photo-start [role="status"]').text()).toContain('仍可发送');
    expect(page.find('.photo-preview img').exists()).toBe(false);
    await page.get('[data-testid="photo-text"]').trigger('click');
    await page.get('textarea').setValue('那年春节');
    const waiting = session([], { status: 'awaiting_photo' });
    api.startInterview.mockResolvedValueOnce(waiting);
    api.getInterview.mockResolvedValueOnce(session([photoMessage('那年春节'), photoReply], { status: 'interview_replied' }));
    await page.get('[data-testid="send-first-photo"]').trigger('click'); await flushPromises();
    expect(api.uploadInterviewPhoto).toHaveBeenCalledExactlyOnceWith('41', image, '那年春节', { firstTurn: true });
  });

  it.each(['before', 'after'])('keeps an invalid picker result visible when change fires %s visibility is restored', async order => {
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="upload-photo"]').trigger('click');
    const input = page.get('[data-testid="photo-input"]');
    const empty = new File([], 'holiday.jpg');
    hidden = true; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    if (order === 'before') await returnPhoto(input, empty);
    hidden = false; document.dispatchEvent(new Event('visibilitychange')); await flushPromises();
    if (order === 'after') await returnPhoto(input, empty);
    expect(page.get('[role="alert"]').text()).toContain('照片文件为空');
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    await choosePhoto(page, file());
    expect(page.find('[role="alert"]').exists()).toBe(false);
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(false);
  });

  it('ignores a late preview error after replacing the photo', async () => {
    const page = open('?session_id=41'); await resume(page);
    await choosePhoto(page, file('first.png'));
    const oldPreview = page.get('[data-testid="selected-photo"] img');
    const replacement = file('second.png');
    await choosePhoto(page, replacement);
    await oldPreview.trigger('error');
    expect(page.get('[data-testid="selected-photo"] img').attributes('src')).toBe('blob:interview-photo-2');
    expect(page.get('[data-testid="selected-photo"]').text()).toContain('second.png');
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(api.uploadInterviewPhoto.mock.calls[0][1]).toBe(replacement);
  });

  it('discards a late picker result after an account change', async () => {
    const page = open('?session_id=41'); await resume(page);
    await page.get('[data-testid="upload-photo"]').trigger('click');
    const input = page.get('[data-testid="photo-input"]');
    sessionStorage.setItem('manji.auth_token', 'owner-b');
    window.dispatchEvent(new Event('manji:auth-changed')); await flushPromises();
    await returnPhoto(input, file('first.png'));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
  });

  it('keeps the file when saving is pending and retries the saved turn without uploading it again', async () => {
    const page = open('?session_id=41'); await resume(page);
    await choosePhoto(page, file());
    const previewUrl = page.get('[data-testid="selected-photo"] img').attributes('src');
    api.uploadInterviewPhoto.mockRejectedValueOnce(new Error('暂时无法保存'));
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage()], { status: 'reply_pending', save_pending: true, next_node: 'interview' }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(true);
    expect(page.get('[aria-label="移除待发送图片"]').element.disabled).toBe(true);
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(true);
    expect(page.get('[data-testid="retry-reply"]').text()).toBe('重试保存');
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage(), photoReply], { status: 'interview_replied' }));
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(api.uploadInterviewPhoto).toHaveBeenCalledTimes(1);
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(previewUrl);
  });

  it('clears a saved photo while keeping reply retry separate from uploading', async () => {
    const page = open('?session_id=41'); await resume(page);
    await choosePhoto(page, file());
    api.uploadInterviewPhoto.mockRejectedValueOnce(new Error('回复失败'));
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage()], { status: 'reply_pending', next_node: 'interview' }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(page.get('[role="alert"]').text()).toContain('图片已收到');
    expect(page.get('[data-testid="retry-reply"]').text()).toBe('重试回复');
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage(), photoReply], { status: 'interview_replied' }));
    await page.get('[data-testid="retry-reply"]').trigger('click'); await flushPromises();
    expect(api.retryInterview).toHaveBeenCalledExactlyOnceWith('41');
    expect(api.uploadInterviewPhoto).toHaveBeenCalledTimes(1);
  });

  it('blocks another photo send until an ambiguous result has been reconciled', async () => {
    const page = open('?session_id=41'); await resume(page);
    await choosePhoto(page, file());
    api.uploadInterviewPhoto.mockRejectedValueOnce(new Error('请求超时'));
    api.getInterview.mockRejectedValueOnce(new Error('读取失败'));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(page.get('[role="alert"]').text()).toContain('先重新读取记录');
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
    expect(page.get('[data-testid="upload-photo"]').element.disabled).toBe(true);
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(true);
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage(), photoReply], { status: 'interview_replied' }));
    await page.get('[data-testid="refresh-interview"]').trigger('click'); await flushPromises();
    expect(api.uploadInterviewPhoto).toHaveBeenCalledTimes(1);
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
  });

  it.each(['account change', 'unmount'])('releases the selected photo and ignores a late upload after %s', async invalidation => {
    const page = open('?session_id=41'); await resume(page);
    await choosePhoto(page, file());
    const previewUrl = page.get('[data-testid="selected-photo"] img').attributes('src');
    const pending = deferred(); api.uploadInterviewPhoto.mockReturnValueOnce(pending.promise);
    await page.get('[data-testid="send-answer"]').trigger('click');
    const reads = api.getInterview.mock.calls.length;
    if (invalidation === 'account change') {
      sessionStorage.setItem('manji.auth_token', 'owner-b'); window.dispatchEvent(new Event('manji:auth-changed'));
    } else page.unmount();
    pending.resolve({ session_id: '41', status: 'interview_replied' }); await flushPromises();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(previewUrl);
    expect(api.getInterview).toHaveBeenCalledTimes(reads);
    expect(api.getInterviewPhoto).not.toHaveBeenCalled();
    if (invalidation === 'account change') {
      expect(page.text()).toContain('登录状态已变化');
      expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    }
  });

  it('restores a photo-only pending marker and recognizes its saved image after a reload', async () => {
    sessionStorage.setItem('manji.connected.draft.41', JSON.stringify({ owner: 'owner-a', text: '',
      pendingInput: { text: '', ids: ['1'], photo: true }, error: '暂时无法确认图片是否已发送，请先重新读取记录。' }));
    api.getInterview.mockResolvedValue(session([opening, photoMessage(), photoReply], { status: 'interview_replied' }));
    const page = open('?session_id=41'); await resume(page);
    expect(JSON.parse(sessionStorage.getItem('manji.connected.draft.41')).pendingInput).toBeNull();
    expect(page.find('[data-testid="selected-photo"]').exists()).toBe(false);
    expect(page.get('[data-testid="interview-photo"] img').attributes('alt')).toBe('回忆照片 1');
    expect(page.get('[data-testid="send-answer"]').element.disabled).toBe(true);
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    expect(api.submitText).not.toHaveBeenCalled();
  });

  it('requires written narration after a photo-only turn and keeps typing available after a rejected finish', async () => {
    api.getInterview.mockResolvedValue(session([opening, photoMessage(), photoReply], { status: 'interview_replied' }));
    api.startBackgroundFinish.mockRejectedValueOnce(Object.assign(new Error('请补充一段文字讲述后再整理。'), { status: 409 }));
    const page = open('?session_id=41'); await resume(page);
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(true);
    expect(page.text()).toContain('再补充一段文字回忆');
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(api.startBackgroundFinish).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(page.get('textarea').element.disabled).toBe(false);
    expect(page.get('[data-testid="upload-photo"]').element.disabled).toBe(false);
    await page.get('textarea').setValue('这是我年轻时第一次做好的木凳。');
    api.getInterview.mockResolvedValueOnce(session([opening, photoMessage(), photoReply,
      { id: 6, role: 'user', content: '这是我年轻时第一次做好的木凳。', image_ids: [] },
      { id: 7, role: 'assistant', content: '您还记得当时的心情吗？', image_ids: [] },
    ], { status: 'interview_replied' }));
    await page.get('[data-testid="send-answer"]').trigger('click'); await flushPromises();
    expect(api.submitText).toHaveBeenCalledExactlyOnceWith('41', '这是我年轻时第一次做好的木凳。');
    expect(page.get('textarea').element.value).toBe('');
    expect(api.uploadInterviewPhoto).not.toHaveBeenCalled();
    expect(page.get('[data-testid="finish-interview"]').element.disabled).toBe(false);
    await page.get('[data-testid="finish-interview"]').trigger('click'); await flushPromises();
    expect(page.get('[role="alert"]').text()).toContain('补充一段文字');
    expect(page.get('textarea').element.disabled).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});
