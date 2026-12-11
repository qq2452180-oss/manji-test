import { beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConnectedLibraryPage from '../src/pages/ConnectedLibraryPage.vue';
import { setAuthToken } from '../src/lib/api.js';
import { getBiography, getBiographyCoverPhoto, saveBiographyCover } from '../src/lib/workflow-api.js';

vi.mock('../src/lib/workflow-api.js', async importOriginal => ({
  ...(await importOriginal()),
  getBiography: vi.fn(), getBiographyCoverPhoto: vi.fn(), saveBiographyCover: vi.fn(),
}));

const fields = { title: '老巷往事', subtitle: '记忆里的家', author_name: '林芳', color: 'wine' };

beforeEach(() => {
  vi.resetAllMocks();
  history.replaceState(null, '', '/web/biography.html');
  setAuthToken('book-owner');
});

async function openBook(cover = null) {
  getBiography.mockResolvedValue({ body: '一、童年\n\n巷口有一棵树。', updated_time: '2026-12-10T08:00:00Z', cover });
  const page = mount(ConnectedLibraryPage, { attachTo: document.body });
  await flushPromises();
  return page;
}

async function edit(page) {
  await page.get('.book-cover-actions .edit-cover').trigger('click');
  await flushPromises();
  return page.get('dialog[open]');
}

async function click(dialog, label) {
  await dialog.findAll('button').find(button => button.text() === label).trigger('click');
  await flushPromises();
}

it('opens the default cover and discards unsaved changes when cancelled', async () => {
  const page = await openBook();
  expect(page.get('.book-cover-art').text()).toContain('我的传记');
  const dialog = await edit(page);
  await dialog.get('[name="title"]').setValue('临时书名');
  expect(dialog.get('.volume strong').text()).toBe('临时书名');
  await click(dialog, '取消');
  expect(page.find('dialog[open]').exists()).toBe(false);
  expect(page.get('.book-cover-art').text()).toContain('我的传记');
  expect((await edit(page)).get('[name="title"]').element.value).toBe('我的传记');
  expect(saveBiographyCover).not.toHaveBeenCalled();
  expect(getBiographyCoverPhoto).not.toHaveBeenCalled();
});

it('keeps the draft when the file picker is cancelled and closes on dialog cancel', async () => {
  const page = await openBook();
  const dialog = await edit(page);
  await dialog.get('[name="title"]').setValue('未保存的书名');
  await dialog.get('input[type="file"]').trigger('cancel', { bubbles: true, cancelable: false });
  expect(page.get('dialog[open] [name="title"]').element.value).toBe('未保存的书名');
  await dialog.trigger('cancel');
  expect(page.find('dialog[open]').exists()).toBe(false);
  expect(saveBiographyCover).not.toHaveBeenCalled();
});

it('keeps the draft after a failed save and updates the cover after retry', async () => {
  const page = await openBook();
  const dialog = await edit(page);
  await dialog.get('[name="title"]').setValue(fields.title);
  await dialog.get('[name="subtitle"]').setValue(fields.subtitle);
  await dialog.get('[name="author_name"]').setValue(fields.author_name);
  await dialog.get('button[aria-label="枣红"]').trigger('click');
  saveBiographyCover.mockRejectedValueOnce(new Error('暂时无法保存')).mockResolvedValueOnce({ ...fields, photo_url: null });
  await click(dialog, '保存封面');
  expect(dialog.text()).toContain('暂时无法保存');
  expect(dialog.get('[name="title"]').element.value).toBe(fields.title);
  await click(dialog, '保存封面');
  expect(saveBiographyCover).toHaveBeenCalledTimes(2);
  expect(saveBiographyCover).toHaveBeenLastCalledWith({ ...fields, photo: undefined, remove_photo: false });
  expect(page.find('dialog[open]').exists()).toBe(false);
  const book = page.get('.book-cover-art').text();
  for (const text of [fields.title, fields.subtitle, fields.author_name]) expect(book).toContain(text);
});

it('keeps a private photo on text edits and removes it only when requested', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover');
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  getBiographyCoverPhoto.mockResolvedValue(new Blob(['photo'], { type: 'image/jpeg' }));
  const photo_url = '/api/biography/cover/photo';
  const page = await openBook({ ...fields, photo_url });
  expect(page.get('.book-cover-art img').attributes('src')).toBe('blob:cover');
  const edited = { ...fields, title: '巷口的家' };
  saveBiographyCover.mockResolvedValueOnce({ ...edited, photo_url }).mockResolvedValueOnce({ ...edited, photo_url: null });
  const dialog = await edit(page);
  await dialog.get('[name="title"]').setValue(edited.title);
  await click(dialog, '保存封面');
  expect(saveBiographyCover).toHaveBeenCalledExactlyOnceWith({ ...edited, photo: undefined, remove_photo: false });
  expect(page.get('.book-cover-art img').attributes('src')).toBe('blob:cover');
  const reopened = await edit(page);
  await click(reopened, '无图');
  await click(reopened, '保存封面');
  expect(saveBiographyCover).toHaveBeenLastCalledWith({ ...edited, photo: undefined, remove_photo: true });
  expect(page.find('.book-cover-art img').exists()).toBe(false);
  expect(revoke).toHaveBeenCalledWith('blob:cover');
});

it('allows reading while the cover photo is still loading and after a failed request', async () => {
  const pending = Promise.withResolvers();
  getBiographyCoverPhoto.mockReturnValue(pending.promise);
  const page = await openBook({ ...fields, photo_url: '/api/biography/cover/photo' });
  await page.get('.book-cover-art').trigger('click');
  expect(page.get('[data-testid="biography-manuscript"]').text()).toContain('巷口有一棵树。');
  pending.reject(new Error('照片暂时无法读取'));
  await flushPromises();
  expect(page.get('[data-testid="biography-manuscript"]').text()).toContain('巷口有一棵树。');
});
