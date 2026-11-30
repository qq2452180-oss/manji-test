import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedUtilityPage from '../src/pages/ConnectedUtilityPage.vue';
import { ApiError, getAuthToken, getCurrentUser, logout, setAuthToken } from '../src/lib/api.js';
import { getCatalog } from '../src/lib/workflow-api.js';
import { FONT_SIZE_STORAGE_KEY, initializeFontSize } from '../src/lib/font-size.js';

vi.mock('../src/lib/api.js', async importOriginal => ({ ...(await importOriginal()), getCurrentUser: vi.fn(), logout: vi.fn() }));
vi.mock('../src/lib/workflow-api.js', async importOriginal => ({ ...(await importOriginal()), getCatalog: vi.fn() }));

const member = { id: 23, user_id: 23, is_guest: false, phone_e164: '+8613800138000' };
const catalog = { birth_decade: 70, gender: 'female', occupation: '医护人员', chapters: [] };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const testId = name => `[data-testid="${name}"]`;
const visibleButtons = wrapper => wrapper.findAll('button').filter(button => button.isVisible());
async function returnHome(wrapper) {
  expect(wrapper.get(testId('profile-back')).text()).toBe('返回我的');
  await wrapper.get(testId('profile-back')).trigger('click');
  await vi.waitFor(() => {
    expect(location.hash).toBe('');
    expect(wrapper.get('h1').text()).toBe('我的');
  });
  await flushPromises();
}
let stopFontSize;

beforeEach(() => {
  vi.resetAllMocks();
  history.replaceState(null, '', '/web/profile.html');
  setAuthToken('profile-owner');
  getCurrentUser.mockResolvedValue(member);
  getCatalog.mockResolvedValue(catalog);
  logout.mockImplementation(async () => { setAuthToken(''); });
  stopFontSize = initializeFontSize();
});
afterEach(() => {
  stopFontSize?.();
  document.documentElement.removeAttribute('data-manji-font-size');
  document.documentElement.style.removeProperty('--manji-text-scale');
});

describe('connected profile settings', () => {
  it('reads the real protagonist information and keeps the approved menu and five navigation items', async () => {
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(wrapper.get('h1').text()).toBe('我的');
    expect(getCurrentUser).toHaveBeenCalledWith({ redirectOnUnauthorized: false, preserveAuthOnUnauthorized: true });
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(wrapper.get(testId('profile-information')).text()).toContain('70 后 · 女 · 医护人员');
    expect(['profile-help', 'profile-about', 'profile-signout'].map(id => wrapper.get(testId(id)).text()))
      .toEqual(['使用帮助', '关于慢记', '退出登录']);
    expect(wrapper.findAll('.prototype-nav a').map(link => link.text())).toEqual(['人生轨迹', '传记', '小暖', '家人', '我的']);
    expect(wrapper.get('.prototype-nav [aria-current="page"]').text()).toBe('我的');
    expect(wrapper.text()).not.toContain('讲述记录');
    expect(wrapper.text()).not.toContain('当前账号已登录');
    expect(wrapper.find('a[href*="history.html"]').exists()).toBe(false);

    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.findAll('dt').map(label => label.text())).toEqual(expect.arrayContaining(['出生年代', '性别', '主要职业']));
    expect(wrapper.findAll('dd').map(value => value.text())).toEqual(expect.arrayContaining(['70 后', '女', '医护人员']));
    expect(wrapper.find('input,select').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('示例资料');
    await returnHome(wrapper);
    expect(wrapper.get('h1').text()).toBe('我的');
    expect(wrapper.get(testId('profile-information')).isVisible()).toBe(true);
  });

  it('waits for member verification before loading the catalog while settings remain usable during the catalog read', async () => {
    const identity = deferred(), profile = deferred();
    getCurrentUser.mockReturnValueOnce(identity.promise);
    getCatalog.mockReturnValueOnce(profile.promise);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(getCatalog).not.toHaveBeenCalled();
    identity.resolve(member); await flushPromises();
    expect(getCatalog).toHaveBeenCalledOnce();
    expect(wrapper.get('[data-font-size="large"]').isVisible()).toBe(true);
    await wrapper.get(testId('profile-help')).trigger('click');
    expect(wrapper.text()).toContain('怎么开始讲故事');
    await returnHome(wrapper);
    profile.resolve(catalog); await flushPromises();
    expect(wrapper.get(testId('profile-information')).text()).toContain('70 后 · 女 · 医护人员');
  });

  it('applies font choices to the document immediately and restores them after reopening the page', async () => {
    let wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(wrapper.get('[data-font-size="standard"]').attributes('aria-pressed')).toBe('true');
    for (const [size, scale] of [['large', 7 / 6], ['extra', 4 / 3]]) {
      await wrapper.get(`[data-font-size="${size}"]`).trigger('click');
      expect(document.documentElement.dataset.manjiFontSize).toBe(size);
      expect(Number(document.documentElement.style.getPropertyValue('--manji-text-scale'))).toBeCloseTo(scale);
      expect(localStorage.getItem(FONT_SIZE_STORAGE_KEY)).toBe(size);
      expect(wrapper.get(`[data-font-size="${size}"]`).attributes('aria-pressed')).toBe('true');
      expect(wrapper.findAll('[data-font-size][aria-pressed="true"]')).toHaveLength(1);
    }
    wrapper.unmount();
    wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(wrapper.get('[data-font-size="extra"]').attributes('aria-pressed')).toBe('true');
    expect(document.documentElement.dataset.manjiFontSize).toBe('extra');
  });

  it.each([['profile-help', '怎么开始讲故事'], ['profile-about', '慢记']])('opens %s and returns without leaving the profile page', async (id, text) => {
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId(id)).trigger('click');
    expect(wrapper.text()).toContain(text);
    expect(wrapper.findAll('.prototype-nav a')).toHaveLength(5);
    await returnHome(wrapper);
    expect(wrapper.get(testId(id)).isVisible()).toBe(true);
    expect(location.pathname).toBe('/web/profile.html');
  });

  it('reuses the detail history entry when repeatedly opening help and returning home', async () => {
    history.pushState(null, '', '/web/profile.html');
    const initialLength = history.length;
    const wrapper = mount(ConnectedUtilityPage, { attachTo: document.body }); await flushPromises();
    for (let visit = 0; visit < 3; visit++) {
      await wrapper.get(testId('profile-help')).trigger('click');
      expect(location.hash).toBe('#help');
      expect(wrapper.get('h1').text()).toBe('使用帮助');
      expect(history.length).toBe(initialLength + 1);
      await returnHome(wrapper);
      expect(history.length).toBe(initialLength + 1);
      expect(document.activeElement).toBe(wrapper.get(testId('profile-help')).element);
    }
  });

  it('isolates a catalog failure and retries only personal information without blocking font controls', async () => {
    getCatalog.mockRejectedValueOnce(new Error('资料暂时无法读取'));
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get('[data-font-size="large"]').trigger('click');
    expect(document.documentElement.dataset.manjiFontSize).toBe('large');
    expect(wrapper.get(testId('profile-signout')).isVisible()).toBe(true);
    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.get('[role="alert"]').text()).toContain('资料暂时无法读取');
    await wrapper.get(testId('retry-profile-information')).trigger('click'); await flushPromises();
    expect(getCurrentUser).toHaveBeenCalledOnce();
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('dd').map(value => value.text())).toContain('医护人员');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('clears old personal information and returns home when the account changes during a pending profile read', async () => {
    const oldProfile = deferred(), newProfile = { ...catalog, birth_decade: 50, gender: 'male', occupation: '司机或运输从业者' };
    getCatalog.mockReturnValueOnce(oldProfile.promise).mockResolvedValueOnce(newProfile);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    getCurrentUser.mockResolvedValueOnce({ ...member, id: 24, user_id: 24 });
    setAuthToken('another-profile-owner'); await flushPromises();
    expect(wrapper.get('h1').text()).toBe('我的');
    expect(wrapper.get(testId('profile-information')).text()).toContain('50 后 · 男 · 司机或运输从业者');
    oldProfile.resolve(catalog); await flushPromises();
    expect(wrapper.text()).not.toContain('医护人员');
    expect(wrapper.get(testId('profile-information')).text()).toContain('50 后 · 男 · 司机或运输从业者');
  });

  it('requires logout confirmation, permits cancellation and blocks duplicate requests', async () => {
    const exiting = deferred();
    logout.mockReturnValueOnce(exiting.promise);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-signout')).trigger('click');
    let dialog = wrapper.get(testId('profile-signout-dialog'));
    expect(dialog.element.open).toBe(true);
    expect(logout).not.toHaveBeenCalled();
    await dialog.findAll('button').find(button => /继续使用|取消/.test(button.text())).trigger('click');
    expect(dialog.element.open).toBe(false);
    expect(logout).not.toHaveBeenCalled();

    await wrapper.get(testId('profile-signout')).trigger('click');
    dialog = wrapper.get(testId('profile-signout-dialog'));
    await dialog.get(testId('confirm-signout')).trigger('click');
    expect(logout).toHaveBeenCalledOnce();
    expect(dialog.get(testId('confirm-signout')).element.disabled).toBe(true);
    await dialog.get(testId('confirm-signout')).trigger('click');
    expect(logout).toHaveBeenCalledOnce();
    setAuthToken(''); exiting.resolve(); await flushPromises();
    expect(wrapper.find(testId('profile-information')).exists()).toBe(false);
    expect(dialog.element.open).toBe(false);
    expect(getAuthToken()).toBe('');
  });

  it('keeps a failed logout open for retry without clearing the current account', async () => {
    logout.mockRejectedValueOnce(new Error('网络暂时无法连接'));
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-signout')).trigger('click');
    const dialog = wrapper.get(testId('profile-signout-dialog'));
    await dialog.get(testId('confirm-signout')).trigger('click'); await flushPromises();
    expect(dialog.element.open).toBe(true);
    expect(dialog.get('[role="alert"]').text()).toContain('网络暂时无法连接');
    expect(dialog.get(testId('confirm-signout')).element.disabled).toBe(false);
    expect(getAuthToken()).toBe('profile-owner');
    await dialog.get(testId('confirm-signout')).trigger('click'); await flushPromises();
    expect(logout).toHaveBeenCalledTimes(2);
    expect(dialog.element.open).toBe(false);
    expect(getAuthToken()).toBe('');
  });

  it('closes the previous account logout dialog and ignores its late failure after another account takes over', async () => {
    const newIdentity = deferred(), oldLogout = deferred();
    logout.mockReturnValueOnce(oldLogout.promise);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-signout')).trigger('click');
    const dialog = wrapper.get(testId('profile-signout-dialog'));
    await dialog.get(testId('confirm-signout')).trigger('click');
    getCurrentUser.mockReturnValueOnce(newIdentity.promise);
    setAuthToken('another-profile-owner'); await flushPromises();
    expect(dialog.element.open).toBe(false);
    expect(wrapper.text()).not.toContain('医护人员');
    expect(logout).toHaveBeenCalledOnce();
    newIdentity.resolve({ ...member, id: 24, user_id: 24 }); await flushPromises();
    oldLogout.reject(new Error('上个账号的退出请求失败')); await flushPromises();
    expect(wrapper.get('h1').text()).toBe('我的');
    expect(wrapper.get(testId('profile-signout')).isVisible()).toBe(true);
    expect(wrapper.text()).not.toContain('上个账号的退出请求失败');
    expect(getAuthToken()).toBe('another-profile-owner');
  });

  it.each(['anonymous', 'guest', 'expired'])('does not load member information for an %s account', async state => {
    if (state === 'anonymous') setAuthToken('');
    if (state === 'guest') getCurrentUser.mockResolvedValueOnce({ ...member, is_guest: true });
    if (state === 'expired') getCurrentUser.mockRejectedValueOnce(new ApiError('登录已失效', { status: 401 }));
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(getCatalog).not.toHaveBeenCalled();
    expect(wrapper.find(testId('profile-information')).exists()).toBe(false);
    expect(wrapper.find(testId('profile-signout')).exists()).toBe(false);
    expect(wrapper.find('a[href*="login.html"]').exists()).toBe(true);
    if (state === 'anonymous') expect(getCurrentUser).not.toHaveBeenCalled();
    if (state === 'expired') expect(getAuthToken()).toBe('profile-owner');
  });

  it('preserves the family placeholder without fetching or rendering profile settings', async () => {
    history.replaceState(null, '', '/web/preview.html');
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(wrapper.get('h1').text()).toBe('家人');
    expect(wrapper.text()).toContain('家人功能后续开放');
    expect(wrapper.get('.prototype-nav [aria-current="page"]').text()).toBe('家人');
    expect(getCurrentUser).not.toHaveBeenCalled();
    expect(getCatalog).not.toHaveBeenCalled();
    expect(visibleButtons(wrapper)).toHaveLength(0);
  });
});
