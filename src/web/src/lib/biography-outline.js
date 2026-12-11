const chapterHeading = /^([一二三四五六七八九十百千万零〇]+、[^\S\r\n]*)\S.*$/u;
const sectionHeading = /^（[一二三四五六七八九十百千万零〇]+）[^\S\r\n]*\S.*$/u;

export function splitBiographyPhotos(source) {
  const result = [];
  let start = 0;
  for (const match of source.matchAll(/^[^\S\r\n]*\[\[photo:([1-9]\d*)\]\][^\S\r\n]*$/gm)) {
    result.push({ text: source.slice(start, match.index), start }, { mediaId: match[1] });
    start = match.index + match[0].length;
  }
  result.push({ text: source.slice(start), start });
  return result;
}

function* manuscriptBlocks(source) {
  const leading = source.length - source.trimStart().length;
  for (const part of splitBiographyPhotos(source.trim())) {
    if (part.mediaId) {
      yield part;
      continue;
    }
    const blocks = part.text.split(/(\r?\n\s*\r?\n)/);
    let offset = leading + part.start;
    for (let index = 0; index < blocks.length; index += 2) {
      const raw = blocks[index];
      const text = raw.trim();
      if (text) yield { text, start: offset + raw.length - raw.trimStart().length };
      offset += raw.length + (blocks[index + 1]?.length || 0);
    }
  }
}

export function parseBiography(body) {
  const passages = [];
  const chapters = [];

  for (const { text: heading, start, mediaId } of manuscriptBlocks(body || '')) {
    const chapter = chapters.at(-1);
    if (mediaId) {
      if (!passages.length) passages.push({ heading: null, paragraphs: [] });
      passages.at(-1).paragraphs.push({ mediaId });
    } else if (chapterHeading.test(heading)) {
      const id = `biography-chapter-${chapters.length + 1}`;
      chapters.push({ id, text: heading, start, sections: [] });
      passages.push({ heading: { type: 'chapter', id, text: heading }, paragraphs: [] });
    } else if (chapter && sectionHeading.test(heading)) {
      const id = `${chapter.id}-section-${chapter.sections.length + 1}`;
      chapter.sections.push({ id, text: heading });
      passages.push({ heading: { type: 'section', id, text: heading }, paragraphs: [] });
    } else {
      if (!passages.length) passages.push({ heading: null, paragraphs: [] });
      passages.at(-1).paragraphs.push(heading);
    }
  }
  return { passages, chapters };
}

export function getBiographyChapterDraft(source, chapterId = null) {
  if (!source) return null;
  const { chapters } = parseBiography(source);
  const index = chapters.findIndex(chapter => chapter.id === chapterId);
  if (chapterId !== null && index === -1) return null;

  const chapter = chapters[index];
  const prefix = chapter?.text.match(chapterHeading)[1] || '';
  const title = chapter?.text.slice(prefix.length) || '';
  const start = chapter ? chapter.start + prefix.length : source.length - source.trimStart().length;
  const block = source.slice(start, chapters[index + 1]?.start).trimEnd();
  if (!block) return null;

  const content = block.slice(title.length).trimStart();
  const end = start + block.length;
  return { prefix, title, body: content.replaceAll('\r\n', '\n'), start, bodyStart: end - content.length, end };
}

export function applyBiographyChapterDraft(source, draft, { title, body }) {
  const newline = source.slice(draft.start, draft.end).match(/\r?\n/)?.[0] || source.match(/\r?\n/)?.[0] || '\n';
  const content = body.trim().replaceAll('\r\n', '\n');
  const original = source.slice(draft.bodyStart, draft.end);
  const updatedBody = content === original.replaceAll('\r\n', '\n') ? original : content.replaceAll('\n', newline);
  const gap = source.slice(draft.start + draft.title.length, draft.bodyStart) || newline + newline;
  const updated = draft.prefix ? title.trim() + (updatedBody ? gap + updatedBody : '') : updatedBody;
  return source.slice(0, draft.start) + updated + source.slice(draft.end);
}
