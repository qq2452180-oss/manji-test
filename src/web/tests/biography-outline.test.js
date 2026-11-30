import { expect, it } from 'vitest';
import { applyBiographyChapterDraft, getBiographyChapterDraft, parseBiography } from '../src/lib/biography-outline.js';

it('indexes chapters and sections in reading order, retaining the introduction and repeated titles', () => {
  const paragraphs = ['写在前面。', '一、故乡', '（一）老屋', '第一段。', '二、故乡', '（一）老屋', '第二段。'];
  const { passages, chapters } = parseBiography(paragraphs.join('\r\n\r\n'));

  expect(passages.map(passage => passage.paragraphs)).toEqual([['写在前面。'], [], ['第一段。'], [], ['第二段。']]);
  expect(passages[0].heading).toBeNull();
  const headings = passages.slice(1).map(passage => passage.heading);
  expect(headings.map(heading => heading.text)).toEqual(['一、故乡', '（一）老屋', '二、故乡', '（一）老屋']);
  expect(headings.map(heading => heading.type)).toEqual(['chapter', 'section', 'chapter', 'section']);
  expect(chapters.map(chapter => [chapter.id, chapter.sections[0].id])).toEqual([
    [headings[0].id, headings[1].id], [headings[2].id, headings[3].id],
  ]);
  expect(new Set(headings.map(heading => heading.id)).size).toBe(4);
});

it('leaves old manuscripts, orphan sections and multiline paragraphs intact', () => {
  const paragraphs = ['（一）早年的事', '一、我还记得\n那天发生的事。', '后来我回到了家。'];
  expect(parseBiography(paragraphs.join('\n\n'))).toEqual({
    chapters: [],
    passages: [{ heading: null, paragraphs }],
  });
  expect(parseBiography(null)).toEqual({ chapters: [], passages: [] });
});

it('replaces only the selected chapter, including its sections, preserving numbering and surrounding text', () => {
  const before = '  序言。\n \n一、故乡\n\n旧院子。\r\n\r\n二、  ';
  const after = '\r\n \r\n三、故乡\n\n下一章。  ';
  const source = before + '故乡\r\n\r\n童年。\r\n\r\n（一）老屋\r\n\r\n瓦房。' + after;
  const draft = getBiographyChapterDraft(source, 'biography-chapter-2');
  expect(draft).toMatchObject({ prefix: '二、  ', title: '故乡', body: '童年。\n\n（一）老屋\n\n瓦房。' });
  const updated = applyBiographyChapterDraft(source, draft, { title: '童年往事', body: draft.body.replace('瓦房', '平房') });
  expect(updated).toBe(before + '童年往事\r\n\r\n童年。\r\n\r\n（一）老屋\r\n\r\n平房。' + after);
  expect(parseBiography(updated).chapters[1].text).toBe('二、  童年往事');
});

it('preserves original whitespace on unchanged text and accepts a first paragraph under an empty heading', () => {
  const source = '一、  故乡  \n\n\n村里。\r\n\r\n学校。\n\n二、青年\n\n三、后来';
  const first = getBiographyChapterDraft(source, 'biography-chapter-1');
  expect(applyBiographyChapterDraft(source, first, first)).toBe(source);
  const second = getBiographyChapterDraft(source, 'biography-chapter-2');
  expect(second.body).toBe('');
  expect(applyBiographyChapterDraft(source, second, { title: '青年', body: '去了北京。' }))
    .toBe(source.replace('二、青年', '二、青年\n\n去了北京。'));
});

it('edits unheaded manuscripts and introductions without changing the first numbered chapter', () => {
  for (const suffix of ['', '\n\n一、童年\n\n后文。']) {
    const source = '  写在前面。  ' + suffix;
    const draft = getBiographyChapterDraft(source);
    expect(draft).toMatchObject({ prefix: '', title: '', body: '写在前面。' });
    expect(applyBiographyChapterDraft(source, draft, { title: '', body: '修订后的序言。' })).toBe('  修订后的序言。  ' + suffix);
  }
  expect(getBiographyChapterDraft('一、童年')).toBeNull();
});
