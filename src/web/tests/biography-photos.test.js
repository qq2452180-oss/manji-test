import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ConnectedLibraryPage from '../src/pages/ConnectedLibraryPage.vue';
import ConnectedBiographyAiPage from '../src/pages/ConnectedBiographyAiPage.vue';
import { setAuthToken } from '../src/lib/api.js';

vi.mock('../src/lib/navigation.js', () => ({ navigate: vi.fn() }));

const mediaId = '9007199254741009';
const marker = `[[photo:${mediaId}]]`;
const chapter = ['那年我六岁。', marker, '这是我家的老院。'].join('\n');
const nextChapter = '二、求学\n\n第一次去学校。';
const book = {
  body: ['一、童年', chapter, nextChapter].join('\n\n'),
  updated_time: '2026-12-10T08:00:00Z',
  photos: [{ session_id: '42', media_id: mediaId }],
};
const photoPath = `/api/interviews/42/photos/${mediaId}`;
const revised = ['这是我家的老院。', marker, '那一年，我刚满六岁。'].join('\n\n');
const json = body => Response.json(body);
let saved;

beforeEach(() => {
  setAuthToken('owner');
  saved = undefined;
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (url === photoPath) return {
      ok: true, headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => new Blob(['image'], { type: 'image/png' }),
    };
    if (url === '/api/biography/ai/review') return json({ advice: '可以调整叙事顺序。' });
    if (url === '/api/biography/ai/rewrite') return json({ revised_text: revised });
    if (url === '/api/biography' && options.method === 'PATCH') {
      saved = JSON.parse(options.body);
      return json({ ...book, body: saved.body });
    }
    if (url === '/api/biography') return json(book);
    throw new Error(`Unexpected request ${url}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());

async function click(page, label) {
  await page.findAll('button').find(button => button.isVisible() && button.text() === label).trigger('click');
  await flushPromises();
}

it('reads the private photo between its paragraphs and preserves it during a manual chapter edit', async () => {
  history.replaceState(null, '', '/web/biography.html#biography-chapter-1');
  const page = mount(ConnectedLibraryPage);
  await flushPromises();
  const first = page.get('.book-chapter-start');
  const photo = first.get('figure');
  expect(photo.get('img').attributes('src')).toMatch(/^blob:/);
  expect(photo.element.previousElementSibling.textContent).toBe('那年我六岁。');
  expect(photo.element.nextElementSibling.textContent).toBe('这是我家的老院。');
  expect(page.text()).not.toContain(marker);
  expect(fetch).toHaveBeenCalledWith(photoPath, expect.objectContaining({ credentials: 'same-origin' }));

  await click(page, '自己修改');
  const inputs = page.get('form').findAll('textarea');
  expect(inputs.map(input => input.element.value)).toEqual(['那年我六岁。', '这是我家的老院。']);
  await inputs[0].setValue('那一年，我刚满六岁。');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(saved).toEqual({
    body: ['一、童年', '那一年，我刚满六岁。', marker, '这是我家的老院。', nextChapter].join('\n\n'),
    expected_updated_time: book.updated_time,
  });
  expect(page.get('.book-chapter-start img').attributes('src')).toMatch(/^blob:/);
});

it('renders the original and rewritten chapter with its photo and saves the preview placement', async () => {
  history.replaceState(null, '', '/web/biography-ai.html?chapter=biography-chapter-1');
  const page = mount(ConnectedBiographyAiPage);
  await flushPromises();
  expect(page.get('[data-testid="revision-original"] img').exists()).toBe(true);
  await click(page, '打字');
  await page.get('textarea').setValue('先写院子。');
  await click(page, '看改稿');
  const preview = page.get('[data-testid="revision-preview"]');
  expect(preview.get('img').attributes('src')).toMatch(/^blob:/);
  expect(preview.text()).not.toContain(marker);
  expect(saved).toBeUndefined();
  await click(page, '确认保存');
  expect(saved.body).toBe(['一、童年', revised, nextChapter].join('\n\n'));
});
