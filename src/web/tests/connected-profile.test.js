import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedUtilityPage from '../src/pages/ConnectedUtilityPage.vue';
import { ApiError, getAuthToken, getCurrentUser, logout, setAuthToken } from '../src/lib/api.js';
import { getBasicInfo, getBirthDecades, updateBasicInfo } from '../src/lib/workflow-api.js';
import { FONT_SIZE_STORAGE_KEY, initializeFontSize } from '../src/lib/font-size.js';

vi.mock('../src/lib/api.js', async importOriginal => ({ ...(await importOriginal()), getCurrentUser: vi.fn(), logout: vi.fn() }));
vi.mock('../src/lib/workflow-api.js', async importOriginal => ({ ...(await importOriginal()), getBasicInfo: vi.fn(), getBirthDecades: vi.fn(), updateBasicInfo: vi.fn() }));

const member = { id: 23, user_id: 23, is_guest: false, masked_phone: '138****8000' };
const basicInfo = { real_name: null, birth_decade: 70, gender: 'female', occupation: '医护人员' };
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
  getBasicInfo.mockResolvedValue(basicInfo);
  getBirthDecades.mockResolvedValue([50, 60, 70]);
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
    expect(getBasicInfo).toHaveBeenCalledOnce();
    expect(wrapper.get(testId('profile-information')).text()).toContain('70 后 · 女 · 医护人员');
    expect(['profile-help', 'profile-about', 'profile-signout'].map(id => wrapper.get(testId(id)).text()))
      .toEqual(['使用帮助', '关于慢记', '退出登录']);
    expect(wrapper.findAll('.prototype-nav a').map(link => link.text())).toEqual(['访谈', '传记', '小暖', '家人', '我的']);
    expect(wrapper.get('.prototype-nav [aria-current="page"]').text()).toBe('我的');
    expect(wrapper.text()).not.toContain('讲述记录');
    expect(wrapper.text()).not.toContain('当前账号已登录');
    expect(wrapper.find('a[href*="history.html"]').exists()).toBe(false);

    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.findAll('.profile-edit-list button').map(row => row.text())).toEqual([
      '姓名未填写', '出生年代70 后', '性别女', '主要职业医护人员',
    ]);
    expect(wrapper.find('input,select').exists()).toBe(false);
    expect(wrapper.get('dl.connected-profile-facts').text()).toBe('手机号138****8000');
    expect(wrapper.text()).not.toContain('账号状态');
    expect(wrapper.text()).not.toContain('示例资料');
    await returnHome(wrapper);
    expect(wrapper.get('h1').text()).toBe('我的');
    expect(wrapper.get(testId('profile-information')).isVisible()).toBe(true);
  });

  it('shows an unbound phone for an older account and never displays a raw number', async () => {
    getCurrentUser.mockResolvedValueOnce({ id: 24, is_guest: false, phone_e164: '+8613800138000' });
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.get('dl.connected-profile-facts').text()).toBe('手机号未绑定');
    expect(wrapper.text()).not.toContain('13800138000');
  });

  it('saves only edited fields, refreshes the summary, and lets the user clear their name', async () => {
    const wrapper = mount(ConnectedUtilityPage, { attachTo: document.body }); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    await wrapper.get(testId('edit-real_name')).trigger('click');
    const name = wrapper.get('[name="real_name"]');
    expect(document.activeElement).toBe(name.element);
    expect(wrapper.get('[type="submit"]').element.disabled).toBe(true);
    await name.setValue('  张老师  ');
    updateBasicInfo.mockResolvedValueOnce({ ...basicInfo, real_name: '张老师' });
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(updateBasicInfo).toHaveBeenCalledExactlyOnceWith({ real_name: '张老师' });
    expect(wrapper.get('[role="status"]').text()).toContain('已保存');
    expect(wrapper.find('form').exists()).toBe(false);
    await returnHome(wrapper);
    expect(wrapper.get(testId('profile-information')).text()).toContain('张老师 · 70 后 · 女 · 医护人员');
    await wrapper.get(testId('profile-information')).trigger('click');
    await wrapper.get(testId('edit-real_name')).trigger('click');
    await wrapper.get('[name="real_name"]').setValue('  ');
    updateBasicInfo.mockResolvedValueOnce(basicInfo);
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(updateBasicInfo).toHaveBeenLastCalledWith({ real_name: null });
    expect(wrapper.get(testId('edit-real_name')).text()).toContain('未填写');
  });

  it('loads birth decades on edit, retries without losing the draft and reuses the options', async () => {
    getBirthDecades.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([70, 80]);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    expect(getBirthDecades).not.toHaveBeenCalled();
    await wrapper.get(testId('edit-birth_decade')).trigger('click'); await flushPromises();
    expect(wrapper.get('[name="birth_decade"]').element.value).toBe('70');
    await wrapper.get('[name="real_name"]').setValue('张老师');
    await wrapper.get('form [role="alert"] button').trigger('click'); await flushPromises();
    expect(wrapper.findAll('[name="birth_decade"] option').map(option => option.text())).toEqual(['70 后', '80 后']);
    await wrapper.get('[name="birth_decade"]').setValue('80');
    updateBasicInfo.mockResolvedValueOnce({ ...basicInfo, real_name: '张老师', birth_decade: 80 });
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(updateBasicInfo).toHaveBeenCalledExactlyOnceWith({ real_name: '张老师', birth_decade: 80 });
    await wrapper.get(testId('edit-birth_decade')).trigger('click');
    expect(getBirthDecades).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[name="birth_decade"]').element.value).toBe('80');
  });

  it('supports editing a legacy occupation and discarding edits without changing the saved profile', async () => {
    getBasicInfo.mockResolvedValueOnce({ ...basicInfo, occupation: '铁路调度员' });
    const wrapper = mount(ConnectedUtilityPage, { attachTo: document.body }); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    await wrapper.get(testId('edit-occupation')).trigger('click');
    expect(document.activeElement).toBe(wrapper.get('[name="occupation"]').element);
    expect(wrapper.get('[name="occupation"]').element.value).toBe('铁路调度员');
    await wrapper.get('[name="occupation"]').setValue('教师');
    await wrapper.get('form [type="button"]').trigger('click');
    expect(wrapper.find('form').exists()).toBe(false);
    expect(wrapper.get(testId('edit-occupation')).text()).toContain('铁路调度员');
    expect(updateBasicInfo).not.toHaveBeenCalled();
  });

  it('requires missing fields, keeps drafts after failure and blocks repeated submits', async () => {
    getBasicInfo.mockResolvedValueOnce({ ...basicInfo, gender: null, occupation: null });
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    await wrapper.get(testId('edit-gender')).trigger('click');
    await wrapper.get('[name="gender"]').setValue('male');
    await wrapper.get('form').trigger('submit');
    expect(updateBasicInfo).not.toHaveBeenCalled();
    await wrapper.get('[name="occupation"]').setValue('教师');
    await wrapper.get('[name="birth_decade"]').setValue('60');
    const pending = deferred();
    updateBasicInfo.mockReturnValueOnce(pending.promise);
    await wrapper.get('form').trigger('submit');
    await wrapper.get('form').trigger('submit');
    const changes = { gender: 'male', occupation: '教师', birth_decade: 60 };
    expect(updateBasicInfo).toHaveBeenCalledExactlyOnceWith(changes);
    expect(wrapper.get('[type="submit"]').element.disabled).toBe(true);
    pending.reject(new Error('未能保存资料')); await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('未能保存资料');
    expect(wrapper.get('[name="occupation"]').element.value).toBe('教师');
    updateBasicInfo.mockResolvedValueOnce({ ...basicInfo, ...changes });
    await wrapper.get('form').trigger('submit'); await flushPromises();
    expect(wrapper.get(testId('edit-birth_decade')).text()).toContain('60 后');
    expect(wrapper.get(testId('edit-gender')).text()).toContain('男');
    expect(wrapper.get(testId('edit-occupation')).text()).toContain('教师');
  });

  it('sends first-time users to the three-field setup without asking for their name here', async () => {
    getBasicInfo.mockResolvedValueOnce({ real_name: null, birth_decade: null, gender: null, occupation: null });
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.find('.profile-edit-list').exists()).toBe(false);
    expect(wrapper.get('a.connected-profile-primary').attributes('href')).toBe('./index.html');
    expect(wrapper.text()).not.toContain('姓名');
  });

  it('discards a pending edit response after an account change', async () => {
    const pending = deferred();
    updateBasicInfo.mockReturnValueOnce(pending.promise);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    await wrapper.get(testId('edit-real_name')).trigger('click');
    await wrapper.get('[name="real_name"]').setValue('上个账号');
    await wrapper.get('form').trigger('submit');
    getCurrentUser.mockResolvedValueOnce({ ...member, id: 24, user_id: 24 });
    getBasicInfo.mockResolvedValueOnce({ ...basicInfo, real_name: '新主人公' });
    setAuthToken('another-profile-owner'); await flushPromises();
    pending.resolve({ ...basicInfo, real_name: '上个账号' }); await flushPromises();
    expect(wrapper.find('form').exists()).toBe(false);
    expect(wrapper.get(testId('profile-information')).text()).toContain('新主人公');
    expect(wrapper.text()).not.toContain('上个账号');
  });

  it('waits for member verification before loading personal information while settings remain usable', async () => {
    const identity = deferred(), profile = deferred();
    getCurrentUser.mockReturnValueOnce(identity.promise);
    getBasicInfo.mockReturnValueOnce(profile.promise);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    expect(getBasicInfo).not.toHaveBeenCalled();
    identity.resolve(member); await flushPromises();
    expect(getBasicInfo).toHaveBeenCalledOnce();
    expect(wrapper.get('[data-font-size="large"]').isVisible()).toBe(true);
    await wrapper.get(testId('profile-help')).trigger('click');
    const firstAnswer = wrapper.get('.connected-profile-faq details[open]');
    expect(firstAnswer.text()).toContain('「访谈」');
    expect(firstAnswer.text()).toContain('「小暖」');
    await returnHome(wrapper);
    profile.resolve(basicInfo); await flushPromises();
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

  it.each([
    ['profile-information', '个人信息', '主人公资料'],
    ['profile-help', '使用帮助', '故事从哪儿讲起？'],
    ['profile-about', '关于慢记', '慢记'],
  ])('keeps the %s page title accessible without displaying it beside the back button', async (id, title, text) => {
    const wrapper = mount(ConnectedUtilityPage, { attachTo: document.body }); await flushPromises();
    await wrapper.get(testId(id)).trigger('click');
    expect(wrapper.get('h1.sr-only').text()).toBe(title);
    expect(document.activeElement).toBe(wrapper.get('h1').element);
    expect(document.title).toBe(`慢记 · ${title}`);
    expect(wrapper.get('.connected-profile-detail').text()).toContain(text);
    expect(wrapper.findAll('.prototype-nav a')).toHaveLength(5);
    await returnHome(wrapper);
    expect(wrapper.get('h1').classes()).not.toContain('sr-only');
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

  it('isolates a profile read failure and retries only personal information without blocking font controls', async () => {
    getBasicInfo.mockRejectedValueOnce(new Error('资料暂时无法读取'));
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get('[data-font-size="large"]').trigger('click');
    expect(document.documentElement.dataset.manjiFontSize).toBe('large');
    expect(wrapper.get(testId('profile-signout')).isVisible()).toBe(true);
    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.get('[role="alert"]').text()).toContain('资料暂时无法读取');
    await wrapper.get(testId('retry-profile-information')).trigger('click'); await flushPromises();
    expect(getCurrentUser).toHaveBeenCalledOnce();
    expect(getBasicInfo).toHaveBeenCalledTimes(2);
    expect(wrapper.get(testId('edit-occupation')).text()).toContain('医护人员');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('clears old personal information and returns home when the account changes during a pending profile read', async () => {
    const oldProfile = deferred(), newProfile = { ...basicInfo, birth_decade: 50, gender: 'male', occupation: '司机或运输从业者' };
    getBasicInfo.mockReturnValueOnce(oldProfile.promise).mockResolvedValueOnce(newProfile);
    const wrapper = mount(ConnectedUtilityPage); await flushPromises();
    await wrapper.get(testId('profile-information')).trigger('click');
    getCurrentUser.mockResolvedValueOnce({ ...member, id: 24, user_id: 24, masked_phone: '139****1234' });
    setAuthToken('another-profile-owner'); await flushPromises();
    expect(wrapper.get('h1').text()).toBe('我的');
    expect(wrapper.get(testId('profile-information')).text()).toContain('50 后 · 男 · 司机或运输从业者');
    oldProfile.resolve(basicInfo); await flushPromises();
    expect(wrapper.text()).not.toContain('医护人员');
    expect(wrapper.get(testId('profile-information')).text()).toContain('50 后 · 男 · 司机或运输从业者');
    await wrapper.get(testId('profile-information')).trigger('click');
    expect(wrapper.text()).toContain('139****1234');
    expect(wrapper.text()).not.toContain(member.masked_phone);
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
    expect(getBasicInfo).not.toHaveBeenCalled();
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
    expect(getBasicInfo).not.toHaveBeenCalled();
    expect(visibleButtons(wrapper)).toHaveLength(0);
  });
});
