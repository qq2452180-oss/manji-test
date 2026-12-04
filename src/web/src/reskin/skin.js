// 仅样式层的演示开关：原始 / 克制 / 书籍感。
// 只在 ?reskin=1 时由 static-main.js 引入，正常访问原型不受影响。
const FLAG_KEY = 'manji.reskin';
const SKIN_KEY = 'manji.reskin.skin';
const SKINS = [
  { id: 'none', label: '原始' },
  { id: 'calm', label: '克制' },
  { id: 'book', label: '书籍感' },
];

function readSkin() {
  const fromUrl = new URLSearchParams(location.search).get('skin');
  const saved = localStorage.getItem(SKIN_KEY);
  return [fromUrl, saved].find(value => SKINS.some(item => item.id === value)) || 'calm';
}

function apply(skin) {
  document.documentElement.dataset.skin = skin;
  localStorage.setItem(SKIN_KEY, skin);
  const url = new URL(location.href);
  if (skin === 'none') url.searchParams.delete('skin');
  else url.searchParams.set('skin', skin);
  history.replaceState(history.state, '', url);
}

export function setupSkin() {
  let skin = readSkin();
  apply(skin);

  const current = () => SKINS.find(item => item.id === skin) || SKINS[1];

  const ui = document.createElement('div');
  ui.id = 'skin-ui';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'skin-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'skin-menu');
  toggle.title = '只改样式：颜色、字号、行高、圆角；结构、文案、导航不变';
  toggle.textContent = `样式 · ${current().label}`;

  const menu = document.createElement('div');
  menu.id = 'skin-menu';
  menu.className = 'skin-menu';
  menu.hidden = true;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '样式对照');

  const options = SKINS.map(item => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.label;
    button.dataset.skin = item.id;
    button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', String(item.id === skin));
    button.addEventListener('click', () => {
      skin = item.id;
      apply(skin);
      toggle.textContent = `样式 · ${current().label}`;
      for (const option of options) option.setAttribute('aria-checked', String(option.dataset.skin === skin));
      close();
    });
    menu.append(button);
    return button;
  });

  const exit = document.createElement('button');
  exit.type = 'button';
  exit.className = 'skin-exit';
  exit.textContent = '退出对照';
  exit.addEventListener('click', () => {
    localStorage.removeItem(FLAG_KEY);
    localStorage.removeItem(SKIN_KEY);
    document.documentElement.removeAttribute('data-skin');
    ui.remove();
    const url = new URL(location.href);
    url.searchParams.delete('reskin');
    url.searchParams.delete('skin');
    location.replace(url);
  });
  menu.append(exit);

  function open() {
    menu.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
  }
  function close() {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  toggle.addEventListener('click', () => (menu.hidden ? open() : close()));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
  document.addEventListener('click', event => {
    if (!menu.hidden && !ui.contains(event.target)) close();
  });

  ui.append(toggle, menu);
  document.body.append(ui);
}
