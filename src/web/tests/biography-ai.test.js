import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ConnectedBiographyAiPage from '../src/pages/ConnectedBiographyAiPage.vue';
import { setAuthToken } from '../src/lib/api.js';
import { startWavRecording } from '../src/lib/wav-recording.js';
import { navigate } from '../src/lib/navigation.js';

vi.mock('../src/lib/navigation.js', () => ({ navigate: vi.fn() }));
vi.mock('../src/lib/wav-recording.js', () => ({ startWavRecording: vi.fn() }));

const chapter = '（一）进城\n\n娘送我上车。她送了又送。';
const revised = '（一）进城\n\n娘送我上车。';
const firstChapter = '一、童年\n\n我家住在河边。';
const book = {
  body: [firstChapter, '二、求学', chapter].join('\n\n').replaceAll('\n', '\r\n'),
  updated_time: '2026-12-10T02:00:00.123456+00:00',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function visibleButton(page, text) {
  return page.findAll('button').find(button => button.isVisible() && button.text() === text);
}

async function click(page, text) {
  const button = visibleButton(page, text);
  expect(button, text).toBeDefined();
  await button.trigger('click');
  await flushPromises();
}

beforeEach(() => {
  history.replaceState(null, '', '/web/biography-ai.html?chapter=biography-chapter-2');
  setAuthToken('test-owner');
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => { setAuthToken(''); vi.unstubAllGlobals(); });

it('previews the chapter and saves the merged book only after confirmation', async () => {
  const advice = '合并重复的话。';
  fetch.mockResolvedValueOnce(json(book)).mockResolvedValueOnce(json({ advice }))
    .mockResolvedValueOnce(json({ revised_text: revised })).mockResolvedValueOnce(json({}));
  const page = mount(ConnectedBiographyAiPage);
  await flushPromises();
  expect(page.get('[data-testid="revision-original"]').text()).toBe(chapter);
  expect(page.text()).toContain(advice);
  expect(fetch.mock.calls[1][0]).toBe('/api/biography/ai/review');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ chapter_text: chapter });

  await click(page, '打字');
  await page.get('textarea').setValue('按小暖的建议改。');
  await click(page, '看改稿');
  expect(page.get('[data-testid="revision-preview"]').text()).toBe(revised);
  expect(fetch.mock.calls).toHaveLength(3);
  expect(fetch.mock.calls[2][0]).toBe('/api/biography/ai/rewrite');
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ chapter_text: chapter, advice, instruction: '按小暖的建议改。' });

  await click(page, '确认保存');
  const [url, request] = fetch.mock.calls[3];
  expect([url, request.method]).toEqual(['/api/biography', 'PATCH']);
  expect(JSON.parse(request.body)).toEqual({
    body: book.body.replace('娘送我上车。她送了又送。', '娘送我上车。'),
    expected_updated_time: book.updated_time,
  });
  expect(navigate).toHaveBeenCalledWith('./biography.html#biography-chapter-2', { replace: true });
});

it('shows the rewrite wait on the submit button and keeps the instruction for retry', async () => {
  const pending = Promise.withResolvers();
  const instruction = '请删掉第二句。';
  fetch.mockResolvedValueOnce(json(book)).mockResolvedValueOnce(json({ advice: '可以简写。' }))
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(json({ revised_text: revised }));
  const page = mount(ConnectedBiographyAiPage);
  await flushPromises();
  await click(page, '打字');
  await page.get('textarea').setValue(instruction);
  const submit = visibleButton(page, '看改稿');
  await click(page, '看改稿');
  expect(submit.text()).toBe('小暖在改稿');
  expect(submit.element.disabled).toBe(true);
  expect(page.get('.composer').text()).not.toContain('正在生成改稿');
  await submit.trigger('click');
  expect(fetch.mock.calls).toHaveLength(3);

  pending.resolve(json({ detail: '生成超时，请重试' }, 504));
  await flushPromises();
  expect(visibleButton(page, '看改稿').element.disabled).toBe(false);
  expect(page.get('[role="alert"]').text()).toContain('生成超时');
  expect(page.get('textarea').element.value).toBe(instruction);
  await click(page, '看改稿');
  expect(JSON.parse(fetch.mock.calls[3][1].body).instruction).toBe(instruction);
  expect(page.get('[data-testid="revision-preview"]').text()).toBe(revised);
  page.unmount();
});

it('permits a direct instruction if advice fails and retains the preview on a version conflict', async () => {
  fetch.mockResolvedValueOnce(json(book)).mockResolvedValueOnce(json({ detail: '意见生成超时' }, 504))
    .mockResolvedValueOnce(json({ revised_text: revised })).mockResolvedValueOnce(json({ detail: '传记已更新' }, 409));
  const page = mount(ConnectedBiographyAiPage);
  await flushPromises();
  expect(page.get('[role="alert"]').text()).toContain('意见生成超时');
  await click(page, '打字');
  await page.get('textarea').setValue('保留第一句。');
  await click(page, '看改稿');
  expect(JSON.parse(fetch.mock.calls[2][1].body)).not.toHaveProperty('advice');
  await click(page, '确认保存');
  expect(page.get('[data-testid="revision-preview"]').text()).toBe(revised);
  expect(page.findAll('[role="alert"]').filter(alert => alert.isVisible()).map(alert => alert.text()).join(' ')).toContain('传记在别处更新');
  expect(visibleButton(page, '确认保存').element.disabled).toBe(true);
  expect(navigate).not.toHaveBeenCalled();
});

it('returns to the typed instruction and discards the preview without saving', async () => {
  fetch.mockResolvedValueOnce(json(book)).mockResolvedValueOnce(json({ advice: '可以简写。' }))
    .mockResolvedValueOnce(json({ revised_text: revised })).mockResolvedValueOnce(json({ revised_text: revised }));
  const page = mount(ConnectedBiographyAiPage);
  await flushPromises();
  await click(page, '打字');
  await page.get('textarea').setValue('把第二句写短一点。');
  await click(page, '看改稿');
  await click(page, '调整要求');
  expect(page.get('textarea').element.value).toBe('把第二句写短一点。');
  expect(visibleButton(page, '语音输入')).toBeUndefined();
  await page.get('textarea').setValue('删掉第二句。');
  await click(page, '看改稿');
  expect(JSON.parse(fetch.mock.calls[3][1].body).instruction).toBe('删掉第二句。');
  await click(page, '保留原文');
  expect(fetch.mock.calls.map(([url, request]) => [url, request.method])).toEqual([
    ['/api/biography', 'GET'], ['/api/biography/ai/review', 'POST'],
    ['/api/biography/ai/rewrite', 'POST'], ['/api/biography/ai/rewrite', 'POST'],
  ]);
  expect(navigate).toHaveBeenCalledWith('./biography.html#biography-chapter-2', { replace: true });
});

it('rewrites with the edited transcript, accepts further edits without another upload, and saves on confirmation', async () => {
  const advice = '合并重复的话。';
  const transcript = '合并重复句，保留“粮”这个称呼。';
  const corrected = '合并重复句，保留“娘”这个称呼。';
  const adjusted = '保留“娘送我上车”，删去第二句。';
  const wav = new Blob(['recording'], { type: 'audio/wav' });
  startWavRecording.mockResolvedValue({ stop: () => wav, cancel: vi.fn() });
  fetch.mockResolvedValueOnce(json(book)).mockResolvedValueOnce(json({ advice }))
    .mockResolvedValueOnce(json({ text: transcript })).mockResolvedValueOnce(json({ revised_text: revised }))
    .mockResolvedValueOnce(json({ revised_text: revised })).mockResolvedValueOnce(json({}));

  const page = mount(ConnectedBiographyAiPage);
  await flushPromises();
  await click(page, '语音输入');
  expect(startWavRecording).toHaveBeenCalledOnce();
  expect(fetch.mock.calls).toHaveLength(2);
  await click(page, '说好了，转成文字');

  expect(fetch.mock.calls.map(([url, request]) => [url, request.method])).toEqual([
    ['/api/biography', 'GET'], ['/api/biography/ai/review', 'POST'],
    ['/api/speech/transcribe', 'POST'],
  ]);
  const uploadRequest = fetch.mock.calls[2][1];
  expect(uploadRequest.credentials).toBe('same-origin');
  const upload = uploadRequest.body.get('audio');
  expect(upload.name).toBe('recording.wav');
  expect(upload.type).toBe('audio/wav');
  expect(upload.size).toBe(wav.size);
  const field = page.get('textarea:not([readonly]):not([disabled])');
  expect(field.element.value).toBe(transcript);
  await field.setValue(corrected);

  await click(page, '看改稿');
  expect(fetch.mock.calls).toHaveLength(4);
  expect(fetch.mock.calls[3][0]).toBe('/api/biography/ai/rewrite');
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({ chapter_text: chapter, instruction: corrected, advice });
  expect(page.get('[data-testid="revision-preview"]').text()).toBe(revised);
  expect(page.get('.request p').text()).toBe(corrected);

  await click(page, '调整要求');
  const returnedField = page.get('textarea:not([readonly]):not([disabled])');
  expect(returnedField.isVisible()).toBe(true);
  expect(returnedField.element.value).toBe(corrected);
  expect(visibleButton(page, '重新录音')).toBeDefined();
  expect(visibleButton(page, '打字')).toBeUndefined();
  expect(fetch.mock.calls).toHaveLength(4);
  await returnedField.setValue(adjusted);
  await click(page, '看改稿');
  expect(fetch.mock.calls[4][0]).toBe('/api/biography/ai/rewrite');
  expect(JSON.parse(fetch.mock.calls[4][1].body)).toEqual({ chapter_text: chapter, instruction: adjusted, advice });
  expect(startWavRecording).toHaveBeenCalledOnce();
  await click(page, '确认保存');
  expect(fetch.mock.calls).toHaveLength(6);
  const [path, saved] = fetch.mock.calls[5];
  expect([path, saved.method]).toEqual(['/api/biography', 'PATCH']);
  expect(JSON.parse(saved.body)).toEqual({
    body: book.body.replace('娘送我上车。她送了又送。', '娘送我上车。'),
    expected_updated_time: book.updated_time,
  });
  page.unmount();
});
