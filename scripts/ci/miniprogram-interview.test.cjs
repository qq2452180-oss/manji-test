const assert = require('node:assert/strict');
const test = require('node:test');

const api = require('../../miniprogram/lib/api');
const voice = require('../../miniprogram/lib/voice');
const finishing = require('../../miniprogram/lib/finishing');
const interviewPath = require.resolve('../../miniprogram/pages/interview/index');

function pageFor(t, { session, request, openVoice } = {}) {
  const storage = new Map();
  const visited = [];
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key), switchTab: ({ url }) => visited.push(url),
    showModal: options => options.success({ confirm: true }),
  };
  t.mock.method(api, 'getUserId', () => '7');
  t.mock.method(api, 'requireLogin', () => true);
  t.mock.method(api, 'request', (path, options) => {
    if (path === '/api/interviews/15' && !options) return Promise.resolve(structuredClone(session));
    return request(path, options);
  });
  if (openVoice) t.mock.method(voice, 'createVoice', openVoice);
  let spec;
  global.Page = value => { spec = value; };
  delete require.cache[interviewPath];
  require(interviewPath);
  t.after(() => { delete global.wx; delete global.Page; delete require.cache[interviewPath]; });
  const page = { ...spec, data: structuredClone(spec.data), setData(update) { Object.assign(this.data, update); } };
  page.onLoad({ session_id: '15' });
  page._visible = true;
  return { page, storage, visited };
}

function writableSession(mode) {
  return {
    session_id: '15', resume_mode: mode, interview_scope: 'global', status: 'interview_replied',
    messages: [
      { id: '1', role: 'assistant', content: '第一份工作是什么？' },
      { id: '2', role: 'user', content: '我当过老师。' },
      { id: '3', role: 'assistant', content: '还记得第一节课吗？' },
    ],
  };
}

test('a timed-out submission reconciles the saved identical input by its new message ID', async t => {
  const session = writableSession('text');
  let posts = 0;
  const { page } = pageFor(t, { session, request(path, options) {
    assert.equal(path, '/api/interviews/15/input');
    assert.equal(options.method, 'POST');
    session.messages.push({ id: '4', role: 'user', content: options.data.text });
    session.status = 'reply_pending';
    posts++;
    throw new Error('网络中断');
  } });
  await page.refresh();
  await page.startText();
  page.editDraft({ detail: { value: '我当过老师。' } });
  await page.send();
  assert.equal(page.data.draft, '');
  assert.equal(page.data.retryLabel, '重试小暖的回复');
  await page.send();
  assert.equal(posts, 1);
});

test('a failed photo request keeps the selected photo when only an older matching photo exists', async t => {
  const session = writableSession('text');
  session.messages.push({ id: '4', role: 'user', content: '', image_ids: [21] });
  const { page } = pageFor(t, { session });
  t.mock.method(api, 'upload', async (path, file, name) => {
    assert.equal(path, '/api/interviews/15/photos');
    assert.equal(file, 'wxfile://new.jpg');
    assert.equal(name, 'photo');
    throw new Error('无法上传照片');
  });
  await page.refresh();
  await page.startText();
  page.setData({ photo: 'wxfile://new.jpg' });
  await page.send();
  assert.equal(page.data.photo, 'wxfile://new.jpg');
  assert.match(page.data.error, /无法上传照片/);
});

test('a voice hangup submits without confirmation after saving and queries an unknown POST outcome', async t => {
  const session = writableSession('voice');
  const order = [];
  const { page, visited } = pageFor(t, {
    session,
    openVoice: callbacks => ({
      async start(options) {
        assert.equal(options.resume_kind, 'home_return');
        callbacks.onState('listening');
        order.push('start');
      },
      async stop() { order.push('stop'); callbacks.onEvent({ type: 'stopped' }); },
      dispose() {},
    }),
    request(path, options) {
      assert.equal(path, '/api/interviews/15/finish-background');
      order.push(options ? 'submit' : 'query');
      if (options) throw new Error('响应超时');
      return { session_id: '15', status: 'running' };
    },
  });
  const modal = t.mock.method(wx, 'showModal');
  await page.refresh();
  await page.startVoice();
  await page.finish();
  assert.equal(modal.mock.callCount(), 0);
  assert.deepEqual(order, ['start', 'stop', 'submit', 'query']);
  assert.deepEqual(finishing.list('7'), ['15']);
  assert.deepEqual(visited, ['/pages/home/index']);
});

test('ending a text interview still waits for confirmation and respects cancellation', async t => {
  const { page, visited } = pageFor(t, { session: writableSession('text') });
  const modal = t.mock.method(wx, 'showModal', options => options.success({ confirm: false }));
  await page.refresh();
  await page.startText();
  await page.finish();
  assert.equal(modal.mock.callCount(), 1);
  assert.equal(modal.mock.calls[0].arguments[0].title, '把讲述整理成故事？');
  assert.equal(page.data.error, '');
  assert.deepEqual(visited, []);
});

test('hanging up before speaking keeps the pause notice and does not submit', async t => {
  const session = writableSession('voice');
  session.messages = session.messages.slice(0, 1);
  const { page, visited } = pageFor(t, {
    session, openVoice: () => ({ async start() {}, async stop() {} }),
  });
  const modal = t.mock.method(wx, 'showModal');
  await page.refresh();
  await page.startVoice();
  await page.finish();
  assert.equal(modal.mock.callCount(), 1);
  assert.equal(modal.mock.calls[0].arguments[0].title, '讲述已暂停');
  assert.equal(page.data.error, '');
  assert.deepEqual(visited, ['/pages/home/index']);
  assert.deepEqual(finishing.list('7'), []);
});

test('an uncertain voice stop requires record reconciliation and blocks writing', async t => {
  const session = writableSession('voice');
  const { page, visited } = pageFor(t, {
    session,
    openVoice: callbacks => ({
      async start() { callbacks.onState('listening'); },
      async stop() { throw new Error('未收到保存确认'); },
      dispose() {},
    }),
    request() { assert.fail('should never submit'); },
  });
  await page.refresh();
  await page.startVoice();
  await page.finish();
  assert.equal(page.data.checkRecord, true);
  assert.match(page.data.error, /未收到保存确认/);
  assert.equal(visited.length, 0);
});

for (const timeout of [false, true]) {
  test('a terminal archive ' + (timeout ? 'after a timed-out submit' : 'returned by submit') + ' needs no further polling', async t => {
    const session = writableSession('text');
    const calls = [];
    const { page, visited } = pageFor(t, {
      session,
      request(path, options) {
        assert.equal(path, '/api/interviews/15/finish-background');
        calls.push(options ? options.method : 'GET');
        if (timeout && options) throw new Error('响应超时');
        return { session_id: '15', status: 'archived_without_story' };
      },
    });
    await page.refresh();
    await page.finish();
    assert.equal(page.data.error, '');
    assert.deepEqual(calls, timeout ? ['POST', 'GET'] : ['POST']);
    assert.deepEqual(visited, ['/pages/home/index']);
    assert.deepEqual(finishing.list('7'), []);
    assert.equal(finishing.takeArchive('8'), undefined);
    assert.deepEqual(finishing.takeArchive('7'), { session_id: '15' });
    assert.equal(finishing.takeArchive('7'), undefined);
  });
}

test('an archived supplement remains read-only when opened through its original interview link', async t => {
  const session = { ...writableSession('text'), status: 'archived_without_story', target_story_id: 8 };
  const { page, visited } = pageFor(t, { session, request() { assert.fail('must not write'); } });
  page.onLoad({ session_id: '15', story_id: '8' });
  page._visible = true;
  finishing.remember('7', '15');
  await page.refresh();
  assert.equal(page.data.messages.length, 3);
  assert.equal(page.data.archived, true);
  assert.equal(page.data.closed, true);
  assert.equal(page.data.readOnly, true);
  assert.equal(page.data.canFinish, false);
  assert.equal(page.data.storyId, '');
  assert.equal(page.data.retryLabel, '');
  await page.startText();
  await page.startVoice();
  await page.finish();
  page.trackFinish();
  assert.equal(page.data.error, '');
  assert.deepEqual(finishing.list('7'), []);
  assert.deepEqual(visited, []);
});

test('a hidden page remembers a newly allocated session without starting the microphone on return', async t => {
  let complete, opened = 0, posts = 0;
  const session = writableSession('voice');
  const { page } = pageFor(t, {
    session, openVoice() { opened++; throw new Error('unexpected auto-start'); },
    request(path) {
      assert.equal(path, '/api/interviews'); posts++;
      return new Promise(resolve => { complete = resolve; });
    },
  });
  page.onLoad({});
  page._visible = true;
  await page.refresh();
  const started = page.startVoice();
  page.onHide();
  complete({ session_id: 15 });
  await started;
  page.onShow();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.sessionId, '15');
  assert.equal(opened, 0);
  assert.equal(posts, 1);
});

test('returning to the session reconciles a stored pending photo without clearing a newer draft', async t => {
  const session = writableSession('text');
  session.messages.push({ id: '4', role: 'user', content: '老街', image_ids: [88] });
  const { page, storage } = pageFor(t, { session });
  storage.set(api.storageKey('manji.interview.7.15'), {
    text: '后来我们搬到了城里。', pending: { text: '老街', photo: true, ids: ['2'] },
  });
  await page.refresh();
  assert.equal(page._sent, null);
  assert.deepEqual(storage.get(api.storageKey('manji.interview.7.15')), { text: '后来我们搬到了城里。', pending: null });
});

test('development and production interviews with identical IDs have separate drafts', async t => {
  const session = writableSession('text');
  const { page, storage } = pageFor(t, { session });
  await page.refresh();
  page.editDraft({ detail: { value: '开发环境草稿' } });
  const developmentKey = page.draftKey();
  wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'release' } });
  assert.notEqual(developmentKey, page.draftKey());
  assert.equal(storage.has(page.draftKey()), false);
});
