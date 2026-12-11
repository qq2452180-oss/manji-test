const api = require('./api');
const prefix = 'manji.finish.';
const validId = id => /^[1-9]\d{0,18}$/.test(String(id));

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
  if (validId(userId)) wx.setStorageSync(api.storageKey(prefix + userId), list(userId).filter(id => id !== String(sessionId)));
}

function goHome(userId, sessionId) {
  remember(userId, sessionId);
  wx.switchTab({ url: '/pages/home/index' });
}

module.exports = { list, remember, forget, goHome };
