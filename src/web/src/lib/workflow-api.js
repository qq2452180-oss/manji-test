import { ApiError, getAuthToken, getCurrentUser, handleSessionFailure, sessionHeaders } from './api.js';
import { cookieOwner, isCookieOwner } from './browser-session.js';

const REQUEST_TIMEOUT_MS = 65000;
const FINISH_TIMEOUT_MS = 300000;
const RESOURCE_ID_FIELDS = new Set([
  'user_id', 'session_id', 'story_id', 'target_story_id', 'chapter_id', 'topic_id', 'source_session_id', 'media_id',
]);
let authVersion = 0;
let identityCache = null;
let identityFlight = null;

window.addEventListener('manji:auth-changed', () => {
  authVersion += 1;
  identityCache = null;
});

export function normalizeId(value) {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number <= 0) {
    throw new ApiError('记录编号无效，请重新打开页面。', { code: 'INVALID_ID' });
  }
  return String(number);
}

function authContext() {
  return { token: getAuthToken(), version: authVersion };
}

function sameContext(left, right) {
  return left.token === right.token && left.version === right.version;
}

function assertContext(context) {
  if (!sameContext(context, authContext())) {
    throw new ApiError('登录状态已变化，请重新打开当前页面。', { code: 'AUTH_CONTEXT_CHANGED' });
  }
}

function assertIdentity(identity) {
  if (!identityCache || identityCache.identity !== identity) {
    throw new ApiError('登录状态已变化，请重新打开当前页面。', { code: 'AUTH_CONTEXT_CHANGED' });
  }
  assertContext(identityCache.owner);
}

function normalizeResult(value, catalog = false) {
  if (Array.isArray(value)) return value.map(item => normalizeResult(item, catalog));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    item !== null && (RESOURCE_ID_FIELDS.has(key) || (catalog && key === 'id'))
      ? normalizeId(item) : normalizeResult(item, catalog),
  ]));
}

function responseError(status, body, fallbackMessage = '请求没有成功，请稍后重试。') {
  const detail = body?.detail;
  let message = typeof detail === 'string' ? detail : detail?.message;
  let code = body?.code || detail?.code || `HTTP_${status}`;
  if (Array.isArray(detail)) {
    message = '提交内容无效，请检查后重试。';
    code = 'VALIDATION_ERROR';
  }
  if (status === 401) {
    message = '登录状态已失效，请重新登录后继续。';
    code = 'AUTH_REQUIRED';
  }
  const error = new ApiError(message || fallbackMessage, {
    status, code, details: body,
  });
  error.body = body;
  error.sessionId = null;
  if (body?.session_id !== undefined && body.session_id !== null) {
    try { error.sessionId = normalizeId(body.session_id); }
    catch (_) { /* Keep malformed identifiers only in the original error body. */ }
  }
  return error;
}

async function request(path, {
  method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS,
  authenticated = true, accountBound = authenticated, responseType = 'json', signal,
} = {}) {
  if (authenticated && !getAuthToken()) assertIdentity(await ensureIdentity());
  const owner = authContext();
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  const accept = responseType === 'blob' ? 'image/jpeg, image/png, image/webp, application/json' : 'application/json';
  const headers = authenticated ? sessionHeaders({ Accept: accept }, owner.token) : { Accept: accept };
  const multipart = body instanceof FormData;
  if (body !== undefined && !multipart) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(path, {
      method, headers, credentials: authenticated ? 'same-origin' : 'omit', cache: 'no-store', signal: controller.signal,
      ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) }),
    });
    if (accountBound) assertContext(owner);
    const isJson = response.headers.get('content-type')?.includes('application/json');
    let payload = null;
    if (isJson) {
      try { payload = await response.json(); }
      catch (_) {
        if (response.ok) {
          throw new ApiError('服务返回的数据无法读取，请稍后重试。', { code: 'INVALID_RESPONSE' });
        }
      }
    }
    if (accountBound) assertContext(owner);
    if (!response.ok) {
      if (response.status === 401 && authenticated) identityCache = null;
      const fallback = response.status === 413 && multipart && body.has('photo')
        ? '照片超过上传大小限制，请缩小后再发送。' : undefined;
      throw responseError(response.status, payload, fallback);
    }
    if (responseType === 'blob') {
      if (!/^image\/(jpeg|png|webp)(?:;|$)/i.test(response.headers.get('content-type') || '') || typeof response.blob !== 'function') {
        throw new ApiError('照片暂时无法预览，请重试。', { code: 'PHOTO_PREVIEW_INVALID' });
      }
      const photo = await response.blob();
      if (accountBound) assertContext(owner);
      if (!(photo instanceof Blob) || !/^image\/(jpeg|png|webp)(?:;|$)/i.test(photo.type)) {
        throw new ApiError('照片暂时无法预览，请重试。', { code: 'PHOTO_PREVIEW_INVALID' });
      }
      if (!photo.size) throw new ApiError('照片内容为空，请重试。', { code: 'PHOTO_PREVIEW_EMPTY' });
      return photo;
    }
    if (!isJson) {
      throw new ApiError('服务返回的数据无法读取，请稍后重试。', { code: 'INVALID_RESPONSE' });
    }
    return payload;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (accountBound) assertContext(owner);
    if (error instanceof ApiError) {
      if (authenticated) handleSessionFailure(error.status, error.code, owner.token);
      throw error;
    }
    if (error?.name === 'AbortError') {
      throw new ApiError('请求超时，请查看当前进度后重试。', { code: 'REQUEST_TIMEOUT' });
    }
    throw new ApiError('暂时无法连接慢记服务，请检查网络后重试。', { code: 'NETWORK_ERROR' });
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

async function establishIdentity(owner) {
  let user;
  try {
    user = await getCurrentUser({ redirectOnUnauthorized: false });
  } catch (error) {
    if (error.status === 401) throw responseError(401, {});
    throw error;
  }
  if (typeof user?.is_guest !== 'boolean' || user.user_id == null) {
    throw new ApiError('登录信息无法确认，请重新登录。', { code: 'AUTH_RESPONSE_INVALID' });
  }
  // Discovery and an authenticated upgrade of a legacy credential both return
  // the verified cookie session ID. A different existing cookie must not pass.
  const verifiedOwner = !user.is_guest && !isCookieOwner(owner.token) && user.session_id
    ? cookieOwner(user.session_id) : owner.token;
  assertContext({ token: verifiedOwner, version: owner.version });
  if (user.is_guest) {
    // Keep the guest credential so registration can bind its existing records.
    throw new ApiError('请先注册或登录账号，再继续使用慢记。', { status: 401, code: 'AUTH_REQUIRED' });
  }
  const identity = { user_id: normalizeId(user.user_id), is_guest: false };
  identityCache = { owner: authContext(), identity };
  return identity;
}

export function ensureIdentity() {
  const owner = authContext();
  if (identityCache && sameContext(identityCache.owner, owner)) {
    return Promise.resolve(identityCache.identity);
  }
  if (identityFlight && sameContext(identityFlight.owner, owner)) return identityFlight.promise;
  const flight = { owner, promise: null };
  flight.promise = establishIdentity(owner).finally(() => {
    if (identityFlight === flight) identityFlight = null;
  });
  identityFlight = flight;
  return flight.promise;
}

function resourcePath(resource, id, suffix = '') {
  return `/api/${resource}/${normalizeId(id)}${suffix}`;
}

export function getBasicInfo() {
  return request('/api/me/basic-info');
}

export function updateBasicInfo(changes) {
  return request('/api/me/basic-info', { method: 'PATCH', body: changes });
}

export async function getCatalog() {
  return normalizeResult(await request('/api/catalog/mine'), true);
}

export async function getBirthDecades() {
  const data = await request('/api/catalog/birth-decades', { authenticated: false });
  const decades = data?.birth_decades;
  if (!Array.isArray(decades) || !decades.length || !decades.every(Number.isInteger)) {
    throw new ApiError('暂时无法读取出生年代，请重试。', { code: 'INVALID_RESPONSE' });
  }
  return decades;
}

export async function saveBirthDecade(birthDecade, occupation = null, gender = null) {
  return normalizeResult(await request('/api/catalog/mine', {
    method: 'PUT', body: { birth_decade: birthDecade, occupation, gender },
  }), true);
}

export async function startInterview(topicId, { targetStoryId, resumeMode = 'text', entrySource } = {}) {
  const topic = topicId == null ? null : Number(normalizeId(topicId));
  const target = targetStoryId == null ? null : Number(normalizeId(targetStoryId));
  const identity = await ensureIdentity();
  assertIdentity(identity);
  return normalizeResult(await request('/api/interviews', {
    method: 'POST', body: {
      resume_mode: resumeMode, ...(entrySource ? { entry_source: entrySource } : {}),
      ...(topic ? { topic_id: topic } : {}), ...(target ? { target_story_id: target } : {}),
    },
  }));
}

export async function getInterview(id) {
  return normalizeResult(await request(resourcePath('interviews', id)));
}

export async function updateInterviewMode(id, resumeMode) {
  return normalizeResult(await request(resourcePath('interviews', id, '/mode'), {
    method: 'PATCH', body: { resume_mode: resumeMode },
  }));
}

function voiceCallPath(callId, suffix = '') {
  if (typeof callId !== 'string' || !/^[a-f0-9]{32}$/.test(callId)) {
    throw new ApiError('通话编号无效，请重新连接。', { code: 'INVALID_CALL_ID' });
  }
  return `/api/rtc/calls/${callId}${suffix}`;
}

function normalizeCall(value) {
  // RTC credentials contain a provider user_id, not a numeric account ID.
  const { credentials, ...call } = value;
  return { ...normalizeResult(call), ...(credentials === undefined ? {} : { credentials }) };
}

export async function prepareVoiceCall(sessionId, clientRequestId, options = {}) {
  const body = { client_request_id: clientRequestId };
  for (const key of ['resume_kind', 'resume_request_id', 'resume_message_id']) {
    if (options[key] !== undefined) body[key] = options[key];
  }
  return normalizeCall(await request(resourcePath('interviews', sessionId, '/calls'), {
    method: 'POST', body,
  }));
}

export async function startVoiceCall(callId) {
  return normalizeCall(await request(voiceCallPath(callId, '/start'), { method: 'POST' }));
}

export async function getVoiceCall(callId) {
  return normalizeCall(await request(voiceCallPath(callId)));
}

export async function stopVoiceCall(callId) {
  return normalizeCall(await request(voiceCallPath(callId, '/stop'), { method: 'POST' }));
}

export function stopVoiceCallOnUnload(callId, owner) {
  if (!owner) return;
  try {
    void fetch(voiceCallPath(callId, '/stop'), {
      method: 'POST', keepalive: true, cache: 'no-store', credentials: 'same-origin',
      headers: sessionHeaders({}, owner),
    }).catch(() => {});
  } catch (_) { /* A departing page still closes its local microphone immediately. */ }
}

export async function submitText(id, text) {
  return normalizeResult(await request(resourcePath('interviews', id, '/input'), {
    method: 'POST', body: { text },
  }));
}

export async function uploadInterviewPhoto(id, file, text = '', { firstTurn = false } = {}) {
  const path = resourcePath('interviews', id, '/photos');
  if (!(file instanceof Blob) || !file.size) {
    throw new ApiError('请选择要发送的照片。', { code: 'PHOTO_REQUIRED' });
  }
  const form = new FormData();
  form.append('photo', file, file.name || 'photo');
  form.append('text', text);
  if (firstTurn) form.append('first_turn', 'true');
  return normalizeResult(await request(path, { method: 'POST', body: form }));
}

function photoResourceId(value) {
  // Photo references are serialized as BIGINT strings; keep all digits when building the private URL.
  if (typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n) return value;
  return normalizeId(value);
}

export async function getInterviewPhoto(id, mediaId) {
  return request(`/api/interviews/${photoResourceId(id)}/photos/${photoResourceId(mediaId)}`, { responseType: 'blob' });
}

export async function retryInterview(id) {
  return normalizeResult(await request(resourcePath('interviews', id, '/retry'), { method: 'POST' }));
}

export async function finishInterview(id, { rebase = false } = {}) {
  return normalizeResult(await request(resourcePath('interviews', id, '/finish'), {
    method: 'POST', timeoutMs: FINISH_TIMEOUT_MS, ...(rebase ? { body: { rebase: true } } : {}),
  }));
}

export async function startBackgroundFinish(id, { rebase = false } = {}) {
  return normalizeResult(await request(resourcePath('interviews', id, '/finish-background'), {
    method: 'POST', ...(rebase ? { body: { rebase: true } } : {}),
  }));
}

export async function getBackgroundFinish(id) {
  return normalizeResult(await request(resourcePath('interviews', id, '/finish-background')));
}

export async function getStory(id) {
  return normalizeResult(await request(resourcePath('stories', id)));
}

export async function getHome() {
  return normalizeResult(await request('/api/home'));
}

export async function getBiography() {
  const { photos, ...book } = await request('/api/biography');
  const result = normalizeResult(book);
  if (photos) result.photos = photos.map(photo => ({
    media_id: photoResourceId(photo.media_id), session_id: photoResourceId(photo.session_id),
  }));
  return result;
}

export function reviewBiographyChapter(chapterText, { signal } = {}) {
  return request('/api/biography/ai/review', {
    method: 'POST', body: { chapter_text: chapterText }, signal,
  });
}

export function rewriteBiographyChapter(chapterText, instruction, advice, { signal } = {}) {
  return request('/api/biography/ai/rewrite', {
    method: 'POST', body: { chapter_text: chapterText, instruction, advice: advice || undefined }, signal,
  });
}

export function saveBiography(body, expectedUpdatedTime) {
  return request('/api/biography', {
    method: 'PATCH', body: { body, expected_updated_time: expectedUpdatedTime },
  });
}

export function getBiographyCoverPhoto() {
  return request('/api/biography/cover/photo', { responseType: 'blob' });
}

export function saveBiographyCover({ title, subtitle, author_name, color, photo, remove_photo }) {
  const form = new FormData();
  form.append('title', title);
  form.append('subtitle', subtitle ?? '');
  form.append('author_name', author_name ?? '');
  form.append('color', color);
  if (photo?.size) form.append('photo', photo, photo.name || 'cover.jpg');
  if (remove_photo) form.append('remove_photo', 'true');
  return request('/api/biography/cover', { method: 'PUT', body: form });
}

export async function getChapter(id) {
  return normalizeResult(await request(resourcePath('chapters', id)));
}
