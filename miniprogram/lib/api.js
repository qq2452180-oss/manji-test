const { developmentOrigin, onlineOrigin } = require('../config');

function origin() {
  return wx.getAccountInfoSync().miniProgram.envVersion === 'develop' ? developmentOrigin : onlineOrigin;
}

function apiUrl(path) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || /[\\\s#]/.test(path)) {
    throw new Error('接口地址无效。');
  }
  return origin() + path;
}

function wsUrl(path) {
  return apiUrl(path).replace(/^http/, 'ws');
}

// Keep simulator, trial and production credentials scoped to the backend they came from.
function storageKey(name) { return 'manji:' + origin() + ':' + name; }
function sessionKey() { return storageKey('session'); }
function session() { return wx.getStorageSync(sessionKey()) || {}; }
function getToken() { return session().token || ''; }
function getUserId() { return String(session().userId || ''); }

function saveSession(result) {
  if (typeof result.token !== 'string' || !result.token || !result.user || !result.user.id) {
    throw new Error('无法确认登录账号，请重试。');
  }
  wx.setStorageSync(sessionKey(), { token: result.token, userId: String(result.user.id) });
}

let redirecting = false;
function openLogin() {
  const pages = getCurrentPages();
  if (redirecting || (pages.length && pages[pages.length - 1].route === 'pages/login/index')) return;
  redirecting = true;
  wx.reLaunch({ url: '/pages/login/index', complete() { redirecting = false; } });
}

function requireLogin() {
  if (getToken()) return true;
  openLogin();
  return false;
}

function responseError(status, body) {
  const detail = body && body.detail;
  const message = typeof detail === 'string' ? detail : detail && detail.message;
  const error = new Error(message || (status === 413 ? '文件太大，请缩小后重试。' : '请求没有成功，请稍后重试。'));
  error.status = status;
  error.body = body || {};
  error.code = error.body.code || (detail && detail.code) || 'HTTP_' + status;
  return error;
}

function assertOwner(token) {
  if (token && token !== getToken()) throw new Error('登录账号已变化，请重新打开页面。');
}

function invoke(kind, path, options, authenticated) {
  const token = authenticated ? getToken() : '';
  if (authenticated && !token) {
    openLogin();
    return Promise.reject(responseError(401, { detail: '请先登录。' }));
  }
  const url = apiUrl(path);
  return new Promise((resolve, reject) => {
    wx[kind]({
      ...options,
      url,
      header: { ...(options.header || {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      success(result) {
        try {
          assertOwner(token);
          const status = result.statusCode;
          let data = result.data;
          if (typeof data === 'string' && data.length) {
            try { data = JSON.parse(data); } catch (_) { data = null; }
          }
          if (!(status >= 200 && status < 300)) {
            if (status === 401 && token) {
              wx.removeStorageSync(sessionKey());
              openLogin();
            }
            throw responseError(status, data);
          }
          if (kind === 'downloadFile') {
            if (!result.tempFilePath) throw new Error('照片未下载成功，请重试。');
            resolve(result.tempFilePath);
          } else if (status !== 204 && (typeof data !== 'object' || data === null)) {
            throw new Error('服务返回的数据无法读取，请重试。');
          } else {
            resolve(data);
          }
        } catch (error) { reject(error); }
      },
      fail(cause) {
        try { assertOwner(token); } catch (error) { reject(error); return; }
        const timeout = /timeout/i.test(cause.errMsg || '');
        const error = new Error(timeout ? '请求超时，请刷新查看保存结果。' : '无法连接慢记，请检查网络后重试。');
        error.code = timeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR';
        reject(error);
      },
    });
  });
}

function request(path, { method = 'GET', data, authenticated = true, form = false, timeout = 65000 } = {}) {
  // WeChat supports POST for the same update handlers as the web client's PATCH routes.
  return invoke('request', path, {
    method: method === 'PATCH' ? 'POST' : method, data, timeout,
    header: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
  }, authenticated);
}

function upload(path, filePath, name = 'file', formData = {}) {
  return invoke('uploadFile', path, { filePath, name, formData, timeout: 65000 }, true);
}
function download(path) {
  return invoke('downloadFile', path, { timeout: 65000 }, true);
}
async function logout() {
  const token = getToken();
  if (token) await request('/api/auth/logout', { method: 'POST' });
  if (token === getToken()) wx.removeStorageSync(sessionKey());
  openLogin();
}

module.exports = { request, upload, download, requireLogin, logout, saveSession, getToken, getUserId, wsUrl, storageKey };
