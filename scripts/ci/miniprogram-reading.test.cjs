const assert = require('node:assert/strict');
const test = require('node:test');
const api = require('../../miniprogram/lib/api');
const finishing = require('../../miniprogram/lib/finishing');
const { sectionsOf } = require('../../miniprogram/lib/book');

function platform(name) {
  const storage = new Map();
  const navigations = [];
  global.wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    pageScrollTo() {},
    navigateTo: options => navigations.push(options.url)
  };
  api.saveSession({ token: 'example', user: { id: 2 } });
  let definition;
  global.Page = value => { definition = value; };
  const path = require.resolve('../../miniprogram/pages/' + name + '/index');
  delete require.cache[path];
  require(path);
  const page = { ...definition, data: structuredClone(definition.data), setData(fields) { Object.assign(this.data, fields); } };
  return { page, navigations };
}

test('a chapter edit preserves the neighboring sections, including CRLF separators', () => {
  const body = '序言\r\n\r\n一、童年\r\n\r\n故乡的小河。\r\n\r\n二、离乡\r\n\r\n火车开了。';
  const parts = sectionsOf(body);
  assert.deepEqual(parts.map(item => item.title), ['开篇', '一、童年', '二、离乡']);
  const chapter = parts[1];
  const edited = body.slice(0, chapter.contentStart) + '旧时的河。' + body.slice(chapter.end);
  assert.equal(edited, body.replace('故乡的小河。', '旧时的河。'));
});

test('home restores saved jobs for this account, waits for explicit rebase, then opens the existing story', async t => {
  const { page, navigations } = platform('home');
  finishing.remember('1', '29');
  finishing.remember('2', '30');
  const calls = [];
  let finished = false;
  const topic = { id: 4, title: '住过的地方' };
  t.mock.method(api, 'request', async (path, options) => {
    calls.push([path, options]);
    if (path === '/api/catalog/mine') return { birth_decade: 60, chapters: [{ id: 3, topics: [topic] }] };
    if (path === '/api/me/basic-info') return { gender: 'male', occupation: '工人' };
    if (path === '/api/home') return { topic_progress: [{ topic_id: 4, chapter_id: 3, status: 'told', story_id: 7 }] };
    assert.equal(path, '/api/interviews/30/finish-background');
    if (options && options.method === 'POST') {
      assert.deepEqual(options.data, { rebase: true });
      finished = true;
    }
    return { session_id: '30', status: finished ? 'completed' : 'conflict', story_id: finished ? 7 : null };
  });
  page.onShow();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.jobs[0].status, 'conflict');
  assert.ok(!calls.some(([, options]) => options && options.method === 'POST'));
  await page.retryJob({ currentTarget: { dataset: { index: 0 } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(finishing.list('2'), []);
  assert.deepEqual(finishing.list('1'), ['29']);
  assert.equal(page.data.completed.story_id, 7);
  page.openTopic({ currentTarget: { dataset: { index: 0 } } });
  assert.deepEqual(navigations, ['/pages/story/index?story_id=7']);
  page.onHide();
});

test('home stops polling an archived interview without showing an archive or an older story', async t => {
  const { page, navigations } = platform('home');
  finishing.remember('2', '30');
  let statusReads = 0;
  t.mock.method(api, 'request', async (path, options) => {
    assert.equal(options, undefined);
    if (path === '/api/catalog/mine') return { birth_decade: 60, chapters: [] };
    if (path === '/api/me/basic-info') return {};
    if (path === '/api/home') return { topic_progress: [] };
    assert.equal(path, '/api/interviews/30/finish-background');
    return { session_id: '30', status: ++statusReads === 1 ? 'running' : 'archived_without_story' };
  });
  page.onShow();
  t.after(() => page.onHide());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.jobs[0].status, 'running');
  page.setData({ completed: { story_id: 7 } });
  await page.load();
  await new Promise(resolve => setImmediate(resolve));
  await page.retryJob({ currentTarget: { dataset: { index: 0 } } });
  await page.load();
  assert.equal(page.data.error, '');
  assert.equal(statusReads, 2);
  assert.deepEqual(page.data.jobs, []);
  assert.deepEqual(finishing.list('2'), []);
  assert.equal(page.data.completed, null);
  assert.equal(page.data.archived, undefined);
  page.openCompleted();
  assert.deepEqual(navigations, []);
});

test('a saved archive in home history or an immediate archive receipt needs no finish status request', async t => {
  const { page } = platform('home');
  const archive = { session_id: '31', status: 'archived_without_story', target_story_id: 8 };
  finishing.remember('2', '31');
  t.mock.method(api, 'request', async path => {
    if (path === '/api/catalog/mine') return { birth_decade: 60, chapters: [] };
    if (path === '/api/me/basic-info') return {};
    assert.equal(path, '/api/home');
    return { topic_progress: [], unfinished_interview: { session_id: '31' }, archived_interviews: [archive] };
  });
  page.onShow();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(finishing.list('2'), []);
  assert.equal(page.data.archived, undefined);
  assert.deepEqual(page.data.jobs, []);
  assert.equal(page.data.unfinished, null);
  finishing.notifyArchive('2', { session_id: '32', status: 'archived_without_story' });
  await page.load();
  assert.equal(page.data.archived, undefined);
  assert.equal(page.data.completed, null);
  assert.equal(page.data.error, '');
  page.onHide();
});

test('archived interviews are listed separately and their text and photos can be read without resuming', async t => {
  const { page, navigations } = platform('history');
  const supplement = { session_id: '31', status: 'archived_without_story', target_story_id: 8,
    selected_topic: { title: '老房子' }, update_time: '2026-12-14T09:20:00+08:00' };
  t.mock.method(api, 'request', async path => {
    if (path === '/api/home') return { stories: [], unfinished_interview: null,
      archived_interviews: [supplement, { session_id: '32', archived_without_story: true, selected_topic: null }] };
    if (path === '/api/interviews/31') return { ...supplement, messages: [{ id: 1, role: 'user', content: '听得见吗？', image_ids: ['71'] }] };
    assert.equal(path, '/api/interviews/32');
    return { session_id: '32', archived_without_story: true, messages: [] };
  });
  page.onLoad({});
  await page.load();
  assert.deepEqual(page.data.archived.map(row => row.title), ['补充讲述 · 老房子', '自由讲述']);
  assert.match(page.data.archived[0].time, /2026年/);
  assert.deepEqual(page.data.stories, []);
  page.openArchived({ currentTarget: { dataset: { id: '31' } } });
  page.onLoad({ session_id: '31' });
  await page.load();
  assert.equal(page.data.nextLabel, '');
  assert.equal(String(page.data.originalStoryId), '8');
  assert.equal(page.data.session.messages[0].content, '听得见吗？');
  t.mock.method(api, 'download', async path => {
    assert.equal(path, '/api/interviews/31/photos/71');
    return 'wxfile://71';
  });
  const preview = wx.previewImage = t.mock.fn();
  await page.previewPhoto({ currentTarget: { dataset: { id: '71' } } });
  assert.equal(preview.mock.calls[0].arguments[0].current, 'wxfile://71');
  page.continueSession();
  page.onLoad({ session_id: '32' });
  await page.load();
  assert.equal(page.data.nextLabel, '');
  assert.equal(page.data.originalStoryId, '');
  page.continueSession();
  assert.deepEqual(navigations, ['/pages/history/index?session_id=31']);
});

test('a conflicting biography edit keeps the draft for the reader', async t => {
  const { page } = platform('library');
  const body = '一、童年\n\n河边长大。\n\n二、成年\n\n我到城里工作。';
  t.mock.method(api, 'request', async (path, options) => {
    assert.equal(path, '/api/biography');
    if (!options) return { body, updated_time: '2020-01-01T00:00:00Z', chapters: [], cover: null };
    assert.deepEqual(options.data, { expected_updated_time: '2020-01-01T00:00:00Z', body: body.replace('河边长大。', '那年河边长满野草。') });
    throw Object.assign(new Error('传记已更新'), { status: 409 });
  });
  await page.load();
  page.read({ currentTarget: { dataset: { index: 0 } } });
  page.editText();
  page.inputText({ detail: { value: '那年河边长满野草。' } });
  await page.saveText();
  assert.equal(page.data.mode, 'editing');
  assert.equal(page.data.conflict, true);
  assert.equal(page.data.draft, '那年河边长满野草。');
});

test('photo lines render in chapter order and survive editing around the original photo', async t => {
  const { page } = platform('library');
  const mediaId = '9007199254740993';
  const body = '一、工厂\r\n\r\n我进了厂。\r\n[[photo:' + mediaId + ']]\r\n师傅教我。\r\n\r\n二、故乡\r\n\r\n家门前的小河。';
  const photos = [{ media_id: mediaId, session_id: '413' }];
  const book = { body, updated_time: '2020-01-01T00:00:00Z', photos };
  let patch;
  t.mock.method(api, 'request', async (path, options) => {
    if (!options) return book;
    patch = options.data;
    return { body: patch.body, photos, updated_time: '2020-01-02T00:00:00Z' };
  });
  let completeDownload;
  const download = t.mock.method(api, 'download', path => {
    assert.equal(path, '/api/interviews/413/photos/' + mediaId);
    return new Promise(resolve => { completeDownload = resolve; });
  });
  const select = index => page.read({ currentTarget: { dataset: { index } } });
  await page.load();
  assert.equal(download.mock.callCount(), 0);
  select(0);
  assert.deepEqual(page.data.paragraphs.map(item => item.text || item.mediaId), ['我进了厂。', mediaId, '师傅教我。']);
  select(1);
  completeDownload('wxfile://original');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(page.data.paragraphs.map(item => item.text), ['家门前的小河。']);
  select(0);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(page.data.photoFiles[mediaId], 'wxfile://original');
  page.editText();
  assert.deepEqual(page.data.editBlocks.map(item => item.text || item.mediaId), ['我进了厂。', mediaId, '师傅教我。']);
  page.inputText({ currentTarget: { dataset: { index: 2 } }, detail: { value: '师傅教我车工。' } });
  await page.saveText();
  assert.equal(patch.expected_updated_time, book.updated_time);
  assert.equal(patch.body, '一、工厂\r\n\r\n我进了厂。\n\n[[photo:' + mediaId + ']]\n\n师傅教我车工。\r\n\r\n二、故乡\r\n\r\n家门前的小河。');
  assert.deepEqual(page.data.paragraphs.map(item => item.text || item.mediaId), ['我进了厂。', mediaId, '师傅教我车工。']);
});

test('a reader cannot download a source missing from the book and can retry a failed photo', async t => {
  const { page } = platform('library');
  t.mock.method(api, 'request', async () => ({ body: '开工时。\n[[photo:9]]\n[[photo:7]]\n下工了。',
    photos: [{ media_id: '7', session_id: '3' }] }));
  let tries = 0;
  t.mock.method(api, 'download', async path => {
    assert.equal(path, '/api/interviews/3/photos/7');
    if (++tries === 1) throw new Error('timeout');
    return 'wxfile://7';
  });
  await page.load();
  page.read({ currentTarget: { dataset: {} } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.photoFiles['9'], '');
  assert.equal(page.data.photoFiles['7'], '');
  assert.equal(page.data.paragraphs[3].text, '下工了。');
  page.retryPhoto({ currentTarget: { dataset: { id: '7' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.photoFiles['7'], 'wxfile://7');
  assert.equal(tries, 2);
});
