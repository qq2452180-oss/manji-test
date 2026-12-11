const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../../miniprogram/lib/api');

function platform() {
  const storage = new Map();
  const pending = [];
  const navigations = [];
  global.getCurrentPages = () => [{ route: 'pages/home/index' }];
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getStorageSync: k => storage.get(k),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: k => storage.delete(k),
    reLaunch: options => { navigations.push(options.url); options.complete(); },
    switchTab: options => navigations.push(options.url),
    request: options => pending.push(options),
    uploadFile: options => pending.push(options),
    downloadFile: options => pending.push(options),
  };
  return { pending, navigations };
}
function login(id) { api.saveSession({ token: 'session-' + id, user: { id } }); }

test('private requests, uploads and downloads carry only the current backend token', async () => {
  const { pending } = platform();
  login(1);
  const update = api.request('/api/me/basic-info', { method: 'PATCH', data: { real_name: '秋' } });
  const photo = api.upload('/api/biography/cover', '/tmp/photo.jpg', 'photo', { title: '回忆' });
  const read = api.download('/api/biography/cover/photo');
  assert.equal(pending[0].method, 'POST');
  assert.equal(pending[1].name, 'photo');
  for (const request of pending) assert.equal(request.header.Authorization, 'Bearer session-1');
  pending[0].success({ statusCode: 200, data: { real_name: '秋' } });
  pending[1].success({ statusCode: 200, data: '{"title":"回忆"}' });
  pending[2].success({ statusCode: 200, tempFilePath: '/tmp/cover.jpg' });
  assert.deepEqual(await Promise.all([update, photo, read]), [{ real_name: '秋' }, { title: '回忆' }, '/tmp/cover.jpg']);
  wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'release' } });
  assert.equal(api.getToken(), '');
});

test('responses from a previous account cannot clear or populate the next account', async () => {
  const { pending, navigations } = platform();
  login(1);
  const oldPhoto = api.download('/api/biography/cover/photo');
  const oldHome = api.request('/api/home');
  login(2);
  pending[0].success({ statusCode: 200, tempFilePath: '/tmp/old-private.jpg' });
  pending[1].success({ statusCode: 401, data: {} });
  await assert.rejects(oldPhoto, /账号已变化/);
  await assert.rejects(oldHome, /账号已变化/);
  assert.equal(api.getUserId(), '2');
  assert.deepEqual(navigations, []);
});

test('expired sessions return to login, public SMS errors keep their captcha', async () => {
  const { pending, navigations } = platform();
  login(3);
  const request = api.request('/api/home');
  pending.shift().success({ statusCode: 401, data: { detail: '会话过期' } });
  await assert.rejects(request, { status: 401 });
  assert.equal(api.getToken(), '');
  assert.deepEqual(navigations, ['/pages/login/index']);
  const sms = api.request('/api/auth/sms/send', { method: 'POST', authenticated: false });
  const options = pending.shift();
  assert.equal(options.header.Authorization, undefined);
  options.success({ statusCode: 429, data: { code: 'SMS_CAPTCHA_REQUIRED', captcha: { id: 'abc' } } });
  await assert.rejects(sms, err => err.body.captcha.id === 'abc' && err.code === 'SMS_CAPTCHA_REQUIRED');
});

test('SMS login persists only the session and lands on the interview tab', async () => {
  const { pending, navigations } = platform();
  let definition;
  global.Page = page => { definition = page; };
  require('../../miniprogram/pages/login/index');
  const page = { ...definition, data: { ...definition.data }, setData(fields) { Object.assign(this.data, fields); } };
  page.onLoad();
  page.phoneInput({ detail: { value: '13800000000' } });
  Object.assign(page.data, { code: '123456' });
  const submitted = page.submit();
  const auth = pending.shift();
  assert.ok(auth.url.endsWith('/api/auth/sms/login'));
  assert.deepEqual(auth.data, { phone: '13800000000', code: '123456' });
  auth.success({ statusCode: 200, data: { token: 'native-token', user: { id: 17 } } });
  await submitted;
  assert.equal(api.getToken(), 'native-token');
  assert.equal(api.getUserId(), '17');
  assert.deepEqual(navigations, ['/pages/home/index']);
});
