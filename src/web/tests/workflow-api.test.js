import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, getAuthToken, setAuthToken } from '../src/lib/api.js';
import * as api from '../src/lib/workflow-api.js';
import { cookieOwner, isCookieOwner, setCookieSession } from '../src/lib/browser-session.js';
import * as navigation from '../src/lib/workflow-navigation.js';

const guestToken = 'g'.repeat(43);
const memberSessionId = 'e'.repeat(64);
const memberOwner = cookieOwner(memberSessionId);
const member = { user_id: 23, is_guest: false, session_id: memberSessionId };

function useMember() { setCookieSession(memberSessionId); }
function useGuest() {
  if (isCookieOwner(getAuthToken())) setCookieSession('');
  setAuthToken(guestToken);
}

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: () => 'application/json' }, json: async () => body,
});
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

beforeEach(() => {
  setAuthToken('');
  history.replaceState(null, '', '/web/index.html');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ detail: '请登录' }, 401)));
});
afterEach(() => vi.unstubAllGlobals());

describe('workflow identity', () => {
  it('requires a login without creating an anonymous identity', async () => {
    await expect(api.ensureIdentity()).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    await expect(api.startInterview(101)).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    await expect(api.startInterview(undefined, { resumeMode: 'voice' })).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/auth/me'));
    expect(getAuthToken()).toBe('');
  });

  it('verifies one member for concurrent callers and reuses the verified identity', async () => {
    useMember();
    const pending = deferred();
    fetch.mockReturnValue(pending.promise);
    const first = api.ensureIdentity();
    const second = api.ensureIdentity();
    expect(first).toBe(second);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('/api/auth/me');
    expect(fetch.mock.calls[0][1].headers['X-Manji-Session-Id']).toBe(memberSessionId);
    pending.resolve(response(member));
    await expect(first).resolves.toEqual({ user_id: '23', is_guest: false });
    expect(getAuthToken()).toBe(memberOwner);
    await expect(api.ensureIdentity()).resolves.toEqual({ user_id: '23', is_guest: false });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('discovers a cookie on reopening and binds subsequent reads and writes to its public ID', async () => {
    const sessionId = 'a'.repeat(64);
    fetch.mockResolvedValueOnce(response({ ...member, session_id: sessionId }));
    expect(getAuthToken()).toBe('');
    await expect(api.ensureIdentity()).resolves.toEqual({ user_id: '23', is_guest: false });
    expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
    expect(fetch.mock.calls[0][1].headers['X-Manji-Session-Id']).toBeUndefined();
    fetch.mockResolvedValue(response({ session_id: 41 }));
    await api.getInterview(41);
    await api.submitText(41, '接着讲');
    for (const [, options] of fetch.mock.calls.slice(1)) {
      expect(options.credentials).toBe('same-origin');
      expect(options.headers).toMatchObject({ 'X-Manji-Session': 'cookie', 'X-Manji-Session-Id': sessionId });
      expect(options.headers.Authorization).toBeUndefined();
    }
    api.stopVoiceCallOnUnload('b'.repeat(32), 'cookie:' + sessionId);
    expect(fetch.mock.calls.at(-1)[1]).toMatchObject({
      keepalive: true, credentials: 'same-origin', headers: { 'X-Manji-Session-Id': sessionId },
    });
  });

  it('blocks an existing guest without clearing its credential or drafts', async () => {
    useGuest();
    const draft = JSON.stringify({ owner: guestToken, text: '待绑定的回忆' });
    sessionStorage.setItem('manji.connected.draft.41', draft);
    fetch.mockResolvedValue(response({ user_id: 17, is_guest: true }));
    await expect(api.ensureIdentity()).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    await expect(api.startInterview(101)).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me', '/api/auth/me']);
    expect(getAuthToken()).toBe(guestToken);
    expect(sessionStorage.getItem('manji.connected.draft.41')).toBe(draft);
  });

  it.each([{}, { user_id: 23 }, { user_id: 23, is_guest: 'false' }])('does not accept an unconfirmed member response %j', async payload => {
    useMember(); fetch.mockResolvedValue(response(payload));
    await expect(api.ensureIdentity()).rejects.toMatchObject({ code: 'AUTH_RESPONSE_INVALID' });
    expect(getAuthToken()).toBe(memberOwner);
  });

  it('restores an existing identity using the current auth/me shape', async () => {
    useMember();
    fetch.mockResolvedValue(response(member));
    await expect(api.ensureIdentity()).resolves.toEqual({ user_id: '23', is_guest: false });
    expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({
      headers: expect.objectContaining({ 'X-Manji-Session-Id': memberSessionId }),
    }));
    expect(getAuthToken()).toBe(memberOwner);
  });

  it('clears an expired identity and reports 401 without creating a guest or navigating', async () => {
    useMember();
    fetch.mockResolvedValue(response({ detail: '请重新登录' }, 401));
    await expect(api.ensureIdentity()).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    await expect(api.getInterview(11)).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(getAuthToken()).toBe('');
    expect(location.pathname).toBe('/web/index.html');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me', '/api/auth/me']);
  });

  it('does not create a different owner while reading an existing session without a token', async () => {
    await expect(api.getInterview(11)).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me']);
  });

  it('discards a late old-guest verification when another account becomes active', async () => {
    useGuest();
    const pending = deferred();
    fetch.mockReturnValue(pending.promise);
    const creating = api.ensureIdentity();
    useMember();
    pending.resolve(response({ user_id: 17, is_guest: true }));
    await expect(creating).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
    expect(getAuthToken()).toBe(memberOwner);
    fetch.mockResolvedValue(response(member));
    await expect(api.ensureIdentity()).resolves.toEqual({ user_id: '23', is_guest: false });
  });

  it('single-flights identity verification and rejects a switch away and back', async () => {
    useMember();
    const pending = deferred();
    fetch.mockReturnValue(pending.promise);
    const first = api.ensureIdentity();
    expect(api.ensureIdentity()).toBe(first);
    useGuest();
    useMember();
    pending.resolve(response(member));
    await expect(first).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
  });

  it('keeps a newer member verification in flight when an older guest verification finishes', async () => {
    useGuest();
    const oldGuest = deferred();
    const newMember = deferred();
    fetch.mockReturnValueOnce(oldGuest.promise).mockReturnValueOnce(newMember.promise);
    const oldRequest = api.ensureIdentity();
    useMember();
    const currentRequest = api.ensureIdentity();
    oldGuest.resolve(response({ user_id: 17, is_guest: true }));
    await expect(oldRequest).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
    expect(api.ensureIdentity()).toBe(currentRequest);
    newMember.resolve(response(member));
    await expect(currentRequest).resolves.toEqual({ user_id: '23', is_guest: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('workflow requests', () => {
  it('reads numeric birth decades without attaching a session', async () => {
    useMember();
    fetch.mockResolvedValueOnce(response({ birth_decades: [60, 80] }));
    await expect(api.getBirthDecades()).resolves.toEqual([60, 80]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/catalog/birth-decades', expect.objectContaining({
      method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' },
    }));
  });

  it('rejects an empty list of birth decades so the user can retry', async () => {
    fetch.mockResolvedValueOnce(response({ birth_decades: [] }));
    await expect(api.getBirthDecades()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('reads the current profile and only sends edited fields in a session-bound PATCH', async () => {
    useMember();
    const profile = { real_name: '张华', birth_decade: 60, gender: 'female', occupation: '教师' };
    fetch.mockResolvedValueOnce(response(profile)).mockResolvedValueOnce(response({ ...profile, real_name: null }));
    expect(await api.getBasicInfo()).toEqual(profile);
    expect(await api.updateBasicInfo({ real_name: null })).toEqual({ ...profile, real_name: null });
    expect(fetch.mock.calls.map(([path, options]) => [path, options.method, options.headers['X-Manji-Session-Id']])).toEqual([
      ['/api/me/basic-info', 'GET', memberSessionId],
      ['/api/me/basic-info', 'PATCH', memberSessionId],
    ]);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ real_name: null });
  });

  it.each([
    [null, undefined, null],
    ['教师', null, null],
    ['教师', 'male', 'male'],
    [null, 'female', 'female'],
  ])('submits decade, occupation %s and optional gender %s together', async (occupation, gender, expectedGender) => {
    useMember();
    fetch.mockResolvedValue(response({ birth_decade: 60, occupation, gender: expectedGender, chapters: [] }));
    expect(await api.saveBirthDecade(60, occupation, gender)).toMatchObject({ birth_decade: 60, occupation, gender: expectedGender });
    expect(fetch.mock.calls[0][0]).toBe('/api/catalog/mine');
    expect(fetch.mock.calls[0][1].method).toBe('PUT');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ birth_decade: 60, occupation, gender: expectedGender });
  });

  it('reads the account catalog and normalizes resource identifiers', async () => {
    useMember();
    fetch.mockResolvedValue(response({ chapters: [{
      id: 8, title: '早年', topics: [{ id: 101, chapter_id: 8, title: '老家', description: '回忆住过的地方。' }],
    }] }));
    const catalog = await api.getCatalog();
    expect(fetch.mock.calls[0][0]).toBe('/api/catalog/mine');
    expect(fetch.mock.calls[0][1].headers['X-Manji-Session-Id']).toBe(memberSessionId);
    expect(catalog.chapters[0].id).toBe('8');
    expect(catalog.chapters[0].topics[0]).toMatchObject({ id: '101', chapter_id: '8' });
  });

  it('discards a late catalog when switching accounts', async () => {
    useMember();
    const pending = deferred();
    fetch.mockReturnValueOnce(pending.promise);
    const catalog = api.getCatalog();
    useGuest();
    pending.resolve(response({ chapters: [] }));
    await expect(catalog).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
  });

  it.each([['00101', 101], [101, 101]])('starts text interview with topic %s', async (input, topic) => {
    useMember();
    fetch.mockResolvedValueOnce(response(member));
    fetch.mockResolvedValueOnce(response({ session_id: '41', status: 'awaiting_first_input', opening_text: '您想讲些什么？' }, 201));
    await expect(api.startInterview(input)).resolves.toMatchObject({ session_id: '41' });
    expect(fetch.mock.calls[1][0]).toBe('/api/interviews');
    expect(fetch.mock.calls[1][1].headers['X-Manji-Session-Id']).toBe(memberSessionId);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ resume_mode: 'text', topic_id: topic });
  });

  it.each(['text', 'voice'])('starts a global %s interview without a topic', async resumeMode => {
    useMember();
    fetch.mockResolvedValueOnce(response(member));
    fetch.mockResolvedValueOnce(response({ session_id: '41', interview_scope: 'global', status: 'awaiting_first_input' }, 201));
    await expect(api.startInterview(undefined, { resumeMode })).resolves.toMatchObject({ session_id: '41', interview_scope: 'global' });
    expect(fetch.mock.calls[1][0]).toBe('/api/interviews');
    expect(fetch.mock.calls[1][1].headers['X-Manji-Session-Id']).toBe(memberSessionId);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ resume_mode: resumeMode });
  });

  it.each(['voice', 'text'])('starts a photo interview and submits the first %s turn once', async resumeMode => {
    useMember();
    fetch.mockResolvedValueOnce(response(member))
      .mockResolvedValueOnce(response({ session_id: '41', status: 'awaiting_photo' }, 201))
      .mockResolvedValueOnce(response({ session_id: '41', status: resumeMode === 'voice' ? 'voice_photo_saved' : 'interview_replied' }, 201));
    const started = await api.startInterview(13, { resumeMode, entrySource: 'photo' });
    const text = resumeMode === 'text' ? '这是外婆家。' : '';
    const file = new File(['image'], 'old.png', { type: 'image/png' });
    await api.uploadInterviewPhoto(started.session_id, file, text, { firstTurn: true });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me', '/api/interviews', '/api/interviews/41/photos']);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ topic_id: 13, resume_mode: resumeMode, entry_source: 'photo' });
    const form = fetch.mock.calls[2][1].body;
    expect(form.get('first_turn')).toBe('true');
    expect(form.get('text')).toBe(text);
    expect(form.get('photo').name).toBe('old.png');
  });

  it('does not submit a new interview under a different account after identity verification', async () => {
    useMember();
    fetch.mockResolvedValue(response(member));
    await api.ensureIdentity();
    const starting = api.startInterview(101);
    useGuest();
    await expect(starting).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('starts a supplement bound to the original story and normalizes its target ID', async () => {
    useMember();
    fetch.mockResolvedValueOnce(response(member));
    fetch.mockResolvedValueOnce(response({ session_id: 42, target_story_id: 73 }, 201));
    await expect(api.startInterview(101, { targetStoryId: '0073' }))
      .resolves.toEqual({ session_id: '42', target_story_id: '73' });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ resume_mode: 'text', topic_id: 101, target_story_id: 73 });
  });

  it('does not create a guest for supplementation and rejects an invalid target before requests', async () => {
    await expect(api.startInterview(101, { targetStoryId: 73 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(api.startInterview(101, { targetStoryId: -1 })).rejects.toMatchObject({ code: 'INVALID_ID' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/me']);
  });

  it('rebases a supplement only when explicitly requested', async () => {
    useMember();
    fetch.mockResolvedValue(response({ session_id: 42, story_id: 73 }));
    await api.finishInterview(42);
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
    await api.finishInterview(42, { rebase: true });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ rebase: true });
  });

  it('accepts background work and queries its status without repeating the finish request', async () => {
    useMember();
    fetch.mockResolvedValueOnce(response({ session_id: 42, status: 'running', selected_topic: { id: 101, chapter_id: 8 } }, 202));
    await expect(api.startBackgroundFinish('0042')).resolves.toEqual({ session_id: '42', status: 'running', selected_topic: { id: 101, chapter_id: '8' } });
    expect(fetch.mock.calls[0][0]).toBe('/api/interviews/42/finish-background');
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: { 'X-Manji-Session-Id': memberSessionId } });
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
    fetch.mockResolvedValueOnce(response({ session_id: 42, status: 'completed', story_id: 73 }));
    await expect(api.getBackgroundFinish(42)).resolves.toMatchObject({ session_id: '42', status: 'completed', story_id: '73' });
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'GET', cache: 'no-store' });
    fetch.mockResolvedValueOnce(response({ session_id: 42, status: 'running' }, 202));
    await api.startBackgroundFinish(42, { rebase: true });
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ rebase: true });
  });

  it('rejects a late background result after the account changes', async () => {
    useMember();
    const pending = deferred();
    fetch.mockReturnValueOnce(pending.promise);
    const starting = api.startBackgroundFinish(42);
    useGuest();
    pending.resolve(response({ session_id: 42, status: 'running' }, 202));
    await expect(starting).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
  });

  it('uses the current interview and reading routes with exact text input', async () => {
    useGuest();
    fetch.mockResolvedValue(response({ session_id: 41, story_id: 73, chapter_id: 8 }));
    const requests = [
      [() => api.getInterview('0041'), '/api/interviews/41', 'GET'],
      [() => api.submitText(41, ' 原话\n下一段 '), '/api/interviews/41/input', 'POST'],
      [() => api.retryInterview(41), '/api/interviews/41/retry', 'POST'],
      [() => api.finishInterview(41), '/api/interviews/41/finish', 'POST'],
      [() => api.getStory(73), '/api/stories/73', 'GET'],
      [() => api.getHome(), '/api/home', 'GET'],
      [() => api.getBiography(), '/api/biography', 'GET'],
      [() => api.getChapter(8), '/api/chapters/8', 'GET'],
    ];
    for (const [action, path, method] of requests) {
      await expect(action()).resolves.toEqual({ session_id: '41', story_id: '73', chapter_id: '8' });
      expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({ method, cache: 'no-store' }));
    }
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ text: ' 原话\n下一段 ' });
    expect(fetch.mock.calls.every(([url]) => !url.includes('/web2/') && !url.includes('/api/interview/'))).toBe(true);
  });

  it('keeps the top-level recovery session ID and complete error body', async () => {
    useMember();
    const body = { detail: '首问生成失败，请重试', session_id: 41, diagnostic: 'retry' };
    fetch.mockResolvedValueOnce(response(member));
    fetch.mockResolvedValueOnce(response(body, 502));
    const error = await api.startInterview(101).catch(value => value);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502, sessionId: '41', body, details: body });
  });

  it.each([200, 401])('discards delayed status %i after an identity change while reading JSON', async status => {
    useGuest();
    const pending = deferred();
    fetch.mockResolvedValue({ ...response({}, status), json: () => pending.promise });
    const reading = api.getInterview(41);
    await Promise.resolve();
    useMember();
    pending.resolve({ session_id: 41 });
    await expect(reading).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
    expect(getAuthToken()).toBe(memberOwner);
  });

  it('gives finishing a five-minute timeout and reports aborts', async () => {
    vi.useFakeTimers();
    useGuest();
    fetch.mockImplementation((_path, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const finishing = api.finishInterview(41);
    const failure = expect(finishing).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(299999);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
  });

  it.each([undefined, null, 0, -1, 1.5, true, '', '1e2', '1/next', Number.MAX_SAFE_INTEGER + 1])('rejects invalid identifier %s before requests', async id => {
    if (id != null) await expect(api.startInterview(id)).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(api.getStory(id)).rejects.toMatchObject({ code: 'INVALID_ID' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('workflow photos', () => {
  const photoResponse = (body, mime = body.type) => ({
    ok: true, status: 200, headers: { get: () => mime }, blob: async () => body,
  });

  it('saves a cover JPEG and reads it back using the current private session', async () => {
    useMember();
    const photo = new Blob(['cover'], { type: 'image/jpeg' });
    const fields = { title: '故乡', subtitle: '记忆里的小巷', author_name: '林芳', color: 'pine' };
    const cover = { ...fields, photo_url: '/api/biography/cover/photo' };
    fetch.mockResolvedValueOnce(response(cover)).mockResolvedValueOnce(photoResponse(photo));
    expect(await api.saveBiographyCover({ ...fields, photo })).toEqual(cover);
    expect(await api.getBiographyCoverPhoto()).toBe(photo);
    const [[url, upload], [photoUrl, read]] = fetch.mock.calls;
    expect([url, upload.method, photoUrl, read.method]).toEqual(['/api/biography/cover', 'PUT', cover.photo_url, 'GET']);
    for (const request of [upload, read]) {
      expect(request).toMatchObject({ cache: 'no-store', headers: { 'X-Manji-Session-Id': memberSessionId } });
    }
    expect(upload.headers['Content-Type']).toBeUndefined();
    expect(Object.fromEntries(upload.body)).toEqual({
      ...fields, photo: expect.objectContaining({ name: 'cover.jpg', size: photo.size, type: photo.type }),
    });
  });

  it('keeps the photo on text edits and only requests removal explicitly', async () => {
    useMember();
    fetch.mockResolvedValue(response({}));
    const fields = { title: '故乡', color: 'sand', subtitle: null, author_name: null };
    await api.saveBiographyCover(fields);
    await api.saveBiographyCover({ ...fields, remove_photo: true });
    const text = { ...fields, subtitle: '', author_name: '' };
    expect(fetch.mock.calls.map(([, options]) => Object.fromEntries(options.body))).toEqual([
      text, { ...text, remove_photo: 'true' },
    ]);
  });

  it('uploads one photo with its exact text to the same interview using authenticated multipart', async () => {
    useMember();
    const file = new File(['photo bytes'], '老照片.png', { type: 'image/png' });
    fetch.mockResolvedValue(response({ session_id: 41, status: 'interview_replied' }, 201));
    await expect(api.uploadInterviewPhoto('0041', file, ' 原话\n下一段 ')).resolves.toEqual({ session_id: '41', status: 'interview_replied' });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe('/api/interviews/41/photos');
    expect(options).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'X-Manji-Session-Id': memberSessionId } });
    expect(options.headers['Content-Type']).toBeUndefined();
    expect(options.body).toBeInstanceOf(FormData);
    expect([...options.body.keys()]).toEqual(['photo', 'text']);
    expect(options.body.get('photo')).toMatchObject({ name: file.name, size: file.size, type: file.type });
    expect(options.body.get('text')).toBe(' 原话\n下一段 ');
    await api.uploadInterviewPhoto(41, file);
    expect(fetch.mock.calls[1][1].body.get('text')).toBe('');
  });

  it.each(['image/jpeg', 'image/png', 'image/webp'])('reads a private %s photo as a Blob', async mime => {
    useMember();
    const image = new Blob(['image bytes'], { type: mime });
    fetch.mockResolvedValue(photoResponse(image));
    await expect(api.getInterviewPhoto('0041', '0007')).resolves.toBe(image);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/interviews/41/photos/7', expect.objectContaining({
      method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: expect.objectContaining({ 'X-Manji-Session-Id': memberSessionId }),
    }));
  });

  it('explains gateway size rejections and preserves the photo service’s specific detail', async () => {
    useMember();
    const image = new File(['photo bytes'], '老照片.jpg', { type: 'image/jpeg' });
    fetch.mockResolvedValueOnce({ ok: false, status: 413, headers: { get: () => 'text/html' } });
    await expect(api.uploadInterviewPhoto(41, image)).rejects.toMatchObject({
      status: 413, message: '照片超过上传大小限制，请缩小后再发送。',
    });
    fetch.mockResolvedValueOnce(response({ detail: '照片像素过大，请缩小后上传' }, 413));
    await expect(api.uploadInterviewPhoto(41, image)).rejects.toMatchObject({ message: '照片像素过大，请缩小后上传' });
  });

  it.each(['image/svg+xml', 'text/html', 'application/json'])('rejects an unexpected successful %s preview response', async mime => {
    useMember();
    fetch.mockResolvedValue({ ...photoResponse(new Blob(['not a supported photo'], { type: mime })), json: async () => ({ detail: 'unexpected payload' }) });
    await expect(api.getInterviewPhoto(41, 7)).rejects.toMatchObject({ code: 'PHOTO_PREVIEW_INVALID' });
  });

  it('rejects non-image or empty blob bodies even with a photo response header', async () => {
    useMember();
    for (const value of [{ type: 'image/png', size: 10 }, new Blob(['html'], { type: 'text/html' })]) {
      fetch.mockResolvedValueOnce(photoResponse(value, 'image/png'));
      await expect(api.getInterviewPhoto(41, 7)).rejects.toMatchObject({ code: 'PHOTO_PREVIEW_INVALID' });
    }
    fetch.mockResolvedValueOnce(photoResponse(new Blob([], { type: 'image/png' })));
    await expect(api.getInterviewPhoto(41, 7)).rejects.toMatchObject({ code: 'PHOTO_PREVIEW_EMPTY' });
  });

  it('keeps JSON permission errors for private images', async () => {
    useMember();
    fetch.mockResolvedValue(response({ detail: '照片不存在' }, 404));
    await expect(api.getInterviewPhoto(41, 7)).rejects.toMatchObject({ status: 404, message: '照片不存在' });
  });

  it('discards an upload response after the active account changes', async () => {
    useMember();
    const pending = deferred();
    fetch.mockReturnValueOnce(pending.promise);
    const uploading = api.uploadInterviewPhoto(41, new File(['image'], 'photo.png', { type: 'image/png' }));
    useGuest();
    pending.resolve(response({ session_id: 41, status: 'interview_replied' }, 201));
    await expect(uploading).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
    expect(getAuthToken()).toBe(guestToken);
  });

  it('discards a photo when the active account changes while reading its bytes', async () => {
    useMember();
    const pending = deferred();
    const blob = vi.fn(() => pending.promise);
    fetch.mockResolvedValue({ ...photoResponse(null, 'image/png'), blob });
    const reading = api.getInterviewPhoto(41, 7);
    await Promise.resolve();
    expect(blob).toHaveBeenCalledOnce();
    useGuest();
    pending.resolve(new Blob(['image'], { type: 'image/png' }));
    await expect(reading).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
  });

  it('rejects invalid resource IDs and missing photo data before a request', async () => {
    useMember();
    const file = new File(['image'], 'photo.png', { type: 'image/png' });
    await expect(api.uploadInterviewPhoto('../41', file)).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(api.getInterviewPhoto(41, '../7')).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(api.getInterviewPhoto(-1, 7)).rejects.toMatchObject({ code: 'INVALID_ID' });
    await expect(api.uploadInterviewPhoto(41, null)).rejects.toMatchObject({ code: 'PHOTO_REQUIRED' });
    await expect(api.uploadInterviewPhoto(41, new Blob([]))).rejects.toMatchObject({ code: 'PHOTO_REQUIRED' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('workflow voice calls', () => {
  const callId = 'a1b2c3d4'.repeat(4);
  const call = { call_id: callId, session_id: 41, status: 'PREPARED' };

  it('creates a voice interview and saves an existing interview mode', async () => {
    useMember();
    fetch.mockResolvedValueOnce(response(member));
    fetch.mockResolvedValueOnce(response({ session_id: 41 }, 201));
    await api.startInterview(101, { resumeMode: 'voice' });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ resume_mode: 'voice', topic_id: 101 });
    fetch.mockResolvedValue(response({ session_id: 41, resume_mode: 'text' }));
    await expect(api.updateInterviewMode(41, 'text')).resolves.toEqual({ session_id: '41', resume_mode: 'text' });
    expect(fetch).toHaveBeenLastCalledWith('/api/interviews/41/mode', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ resume_mode: 'text' }),
    }));
  });

  it('prepares with the exact resume contract and preserves opaque RTC credentials', async () => {
    useGuest();
    const credentials = { user_id: 'u_opaque_rtc_user', room_id: 123, sdk_app_id: 456, user_sig: 'rtc-signature' };
    fetch.mockResolvedValue(response({ ...call, credentials }, 201));
    await expect(api.prepareVoiceCall('0041', 'request-1', {
      resume_kind: 'pause_replay', resume_message_id: '3', ignored: 'not forwarded',
    })).resolves.toEqual({ ...call, session_id: '41', credentials });
    expect(fetch).toHaveBeenLastCalledWith('/api/interviews/41/calls', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: `Bearer ${guestToken}` }),
      body: JSON.stringify({ client_request_id: 'request-1', resume_kind: 'pause_replay', resume_message_id: '3' }),
    }));
    await api.prepareVoiceCall(41, 'request-2', { resume_kind: 'home_return', resume_request_id: 'return-1' });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      client_request_id: 'request-2', resume_kind: 'home_return', resume_request_id: 'return-1',
    });
  });

  it('uses current start, query, and stop routes without a legacy reason body', async () => {
    useGuest();
    fetch.mockResolvedValue(response(call));
    for (const [action, suffix, method] of [
      [api.startVoiceCall, '/start', 'POST'], [api.getVoiceCall, '', 'GET'], [api.stopVoiceCall, '/stop', 'POST'],
    ]) {
      await expect(action(callId)).resolves.toMatchObject({ call_id: callId, session_id: '41' });
      expect(fetch).toHaveBeenLastCalledWith(`/api/rtc/calls/${callId}${suffix}`, expect.objectContaining({ method }));
      expect(fetch.mock.calls.at(-1)[1].body).toBeUndefined();
    }
    await expect(api.getVoiceCall('41')).rejects.toMatchObject({ code: 'INVALID_CALL_ID' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps unload cleanup bound to the original owner after an account change', async () => {
    useMember();
    fetch.mockResolvedValue(response(call));
    api.stopVoiceCallOnUnload(callId, guestToken);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`/api/rtc/calls/${callId}/stop`, {
      method: 'POST', keepalive: true, cache: 'no-store', credentials: 'same-origin',
      headers: expect.objectContaining({ Authorization: `Bearer ${guestToken}` }),
    });
    api.stopVoiceCallOnUnload(callId, '');
    api.stopVoiceCallOnUnload('../other', guestToken);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects a delayed call response after switching accounts', async () => {
    useGuest();
    const pending = deferred();
    fetch.mockReturnValue(pending.promise);
    const preparing = api.prepareVoiceCall(41, 'request-1');
    useMember();
    pending.resolve(response(call));
    await expect(preparing).rejects.toMatchObject({ code: 'AUTH_CONTEXT_CHANGED' });
  });
});

describe('workflow navigation', () => {
  it('redirects old status-page links to the life map with validated identifiers', () => {
    expect(navigation.finishingHomeUrl(42, { chapterId: 8, storyId: 73 })).toBe('./index.html?finish_session_id=42&chapter_id=8&story_id=73');
    expect(navigation.legacyOrganizingRedirect('?session_id=42&story_id=73')).toBe('./index.html?finish_session_id=42&story_id=73');
    for (const query of ['', '?session_id=42&session_id=43', '?session_id=../other', '?session_id=42&story_id=oops']) {
      expect(navigation.legacyOrganizingRedirect(query)).toBe('./index.html');
    }
  });

  it('builds current relative routes from numeric identifiers without a local catalog', () => {
    expect(navigation.homeUrl()).toBe('./index.html');
    expect(navigation.homeUrl('008')).toBe('./index.html?chapter_id=8');
    expect(navigation.interviewUrl()).toBe('./interview.html');
    expect(navigation.interviewUrl({ topicId: 101, chapterId: 8, sessionId: 41 }))
      .toBe('./interview.html?topic_id=101&chapter_id=8&session_id=41');
    expect(navigation.organizingUrl(41)).toBe('./index.html?finish_session_id=41');
    expect(navigation.interviewUrl({ topicId: 101, chapterId: 8, sessionId: 42, storyId: 73 }))
      .toBe('./interview.html?topic_id=101&chapter_id=8&session_id=42&story_id=73');
    expect(navigation.organizingUrl(42, { storyId: 73 })).toBe('./index.html?finish_session_id=42&story_id=73');
    expect(navigation.storyUrl(73, { sessionId: 41 })).toBe('./story.html?story_id=73&session_id=41');
    expect(navigation.biographyUrl()).toBe('./biography.html');
    expect(navigation.chapterUrl(8)).toBe('./chapter.html?chapter_id=8');
    expect(navigation.historyUrl(41)).toBe('./history.html?session_id=41');
    expect(navigation.historyUrl()).toBe('./history.html');
    expect(() => navigation.interviewUrl({ topicId: 'MJ2-L1-01' })).toThrow(ApiError);
    expect(() => navigation.storyUrl('1&session_id=2')).toThrow(ApiError);
  });
});
