const pageNames = {
  'index.html': '首页',
  'login.html': '登录页',
  'welcome.html': '欢迎页',
  'profile.html': '我的',
  'profile-edit.html': '编辑资料',
  'biography.html': '我的传记',
  'chapter.html': '章节',
  'story.html': '故事',
  'interview.html': '访谈',
  'history.html': '访谈记录',
  'organizing.html': '整理讲述',
  'preview.html': '家人',
};

const prototypePageNames = {
  'index.html': '人生轨迹',
  'history.html': '讲述记录',
};
const connectedPageNames = { ...prototypePageNames, 'profile-edit.html': '我的', 'organizing.html': '人生轨迹' };

export function pageBackLabel(href) {
  const url = new URL(href, location.href);
  const page = url.pathname.split('/').pop() || 'index.html';
  let name = pageNames[page];
  if (url.pathname.startsWith('/web/')) name = connectedPageNames[page] || name;
  else if (url.searchParams.get('prototype') === '1') name = prototypePageNames[page] || name;
  else if (page === 'preview.html' && url.searchParams.get('kind') && url.searchParams.get('kind') !== 'family') name = '访谈';
  return `返回${name || '上一页'}`;
}
