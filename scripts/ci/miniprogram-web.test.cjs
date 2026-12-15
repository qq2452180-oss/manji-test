const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../../miniprogram/app.json');
const { onlineOrigin } = require('../../miniprogram/config');

let definition;
global.Page = page => { definition = page; };
require('../../miniprogram/pages/web/index');
delete global.Page;

function openPage(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = {
    ...definition,
    data: { ...definition.data },
    setData(values) { Object.assign(this.data, values); },
  };
  page.onLoad?.({ url: 'https://example.org', token: 'ignored' });
  return page;
}

test('cold start opens the fixed HTTPS web home outside the native tab bar', t => {
  const entry = app.entryPagePath || app.pages[0];
  assert.equal(entry, 'pages/web/index');
  assert.ok(!app.tabBar.list.some(tab => tab.pagePath === entry));
  const page = openPage(t);
  assert.match(onlineOrigin, /^https:\/\//);
  assert.equal(page.data.src, onlineOrigin + '/web/index.html');
  // DevTools can display the site without ever delivering the load event.
  t.mock.timers.tick(60000);
  assert.equal(page.data.failed, false);
});

test('a web-view error offers a retry of the same site', t => {
  const page = openPage(t);
  page.onWebError();
  assert.equal(page.data.failed, true);
  page.retry();
  assert.equal(page.data.failed, false);
  assert.equal(page.data.src, onlineOrigin + '/web/index.html');
});
