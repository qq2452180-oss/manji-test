const api = require('./api');
const prefix = 'manji.finish.';
const validId = id => /^[1-9]\d{0,18}$/.test(String(id));
const archiveNotices = new Map();

function isArchived(session) {
  return !!session && (session.status === 'archived_without_story' || session.archived_without_story === true);
}

function unfinishedInterview(home) {
  const last = home.unfinished_interview;
  if (!last || isArchived(last)) return null;
  // The session may have finished between the two reads in /home.
  return (home.archived_interviews || []).some(item => String(item.session_id) === String(last.session_id)) ? null : last;
}

function list(userId) {
  if (!validId(userId)) return [];
  const ids = wx.getStorageSync(api.storageKey(prefix + userId));
  return Array.isArray(ids) ? ids.filter(validId).map(String) : [];
}

function remember(userId, sessionId) {
  if (!validId(userId) || !validId(sessionId)) return;
  const ids = list(userId);
  if (!ids.includes(String(sessionId))) wx.setStorageSync(api.storageKey(prefix + userId), ids.concat(String(sessionId)));
}

function forget(userId, sessionId) {
  const ids = list(userId);
  if (ids.includes(String(sessionId))) wx.setStorageSync(api.storageKey(prefix + userId), ids.filter(id => id !== String(sessionId)));
}

// A submit can already be terminal. Pass the result to the home tab without polling it again.
function notifyArchive(userId, session) {
  forget(userId, session.session_id);
  archiveNotices.set(api.storageKey(prefix + userId), {
    session_id: String(session.session_id)
  });
}

function takeArchive(userId) {
  const key = api.storageKey(prefix + userId);
  const notice = archiveNotices.get(key);
  archiveNotices.delete(key);
  return notice;
}

function goHome(userId, sessionId) {
  remember(userId, sessionId);
  wx.switchTab({ url: '/pages/home/index' });
}

module.exports = { list, remember, forget, goHome, isArchived, unfinishedInterview, notifyArchive, takeArchive };
