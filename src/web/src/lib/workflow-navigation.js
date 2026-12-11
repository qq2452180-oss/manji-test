import { normalizeId } from './workflow-api.js';
import { safeNext } from './login-helpers.js';

export function loginUrl({ register = false } = {}) {
  const next = safeNext(location.pathname + location.search, location.origin, '/web/');
  return `./login.html?${register ? 'mode=register&' : ''}next=${encodeURIComponent(next)}`;
}

function pageUrl(page, ids = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(ids)) {
    if (value !== null && value !== undefined) params.set(key, normalizeId(value));
  }
  return `./${page}.html${params.size ? `?${params}` : ''}`;
}

export function homeUrl(chapterId) {
  return pageUrl('index', { chapter_id: chapterId });
}

export function interviewUrl({ topicId, chapterId, sessionId, storyId } = {}) {
  return pageUrl('interview', { topic_id: topicId, chapter_id: chapterId, session_id: sessionId, story_id: storyId });
}

export function organizingUrl(sessionId, { storyId } = {}) {
  return finishingHomeUrl(sessionId, { storyId });
}

export function finishingHomeUrl(sessionId, { chapterId, storyId } = {}) {
  return pageUrl('index', { finish_session_id: normalizeId(sessionId), chapter_id: chapterId, story_id: storyId });
}

export function legacyOrganizingRedirect(search) {
  const params = new URLSearchParams(search);
  try {
    if (params.getAll('session_id').length !== 1) return homeUrl();
    const storyId = params.getAll('story_id').length === 1 ? params.get('story_id') : undefined;
    return finishingHomeUrl(params.get('session_id'), { storyId });
  } catch (_) { return homeUrl(); }
}

export function storyUrl(storyId, { sessionId } = {}) {
  return pageUrl('story', { story_id: normalizeId(storyId), session_id: sessionId });
}

export function biographyUrl(anchor) {
  return pageUrl('biography') + (anchor ? '#' + encodeURIComponent(anchor) : '');
}

export function biographyAiUrl(chapter) {
  return './biography-ai.html?' + new URLSearchParams({ chapter: chapter || 'intro' });
}

export function chapterUrl(chapterId) {
  return pageUrl('chapter', { chapter_id: normalizeId(chapterId) });
}

export function historyUrl(sessionId) {
  return pageUrl('history', { session_id: sessionId });
}
