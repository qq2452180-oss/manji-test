// The server stores one manuscript. Keep the original offsets so editing one chapter preserves the rest verbatim.
function sectionsOf(body) {
  const parts = [];
  const headings = /(?:^|\r?\n\s*\r?\n)([一二三四五六七八九十百千万零〇]+、[^\r\n]+)(?=\r?\n|$)/g;
  let match;
  while ((match = headings.exec(body)) !== null) {
    parts.push({ title: match[1], start: match.index + match[0].length - match[1].length });
  }
  if (!parts.length || body.slice(0, parts[0].start).trim()) {
    if (body.trim()) parts.unshift({ title: parts.length ? '开篇' : '正文', start: 0 });
  }
  return parts.map((part, index) => {
    let end = index + 1 < parts.length ? parts[index + 1].start : body.length;
    const text = body.slice(part.start, end).trimEnd();
    end = part.start + text.length;
    const heading = text.startsWith(part.title) && /^[一二三四五六七八九十百千万零〇]+、/.test(part.title);
    const prefix = heading ? text.match(/^[^\r\n]+(?:\s*\r?\n\s*)?/)[0] : '';
    const paragraphs = text.slice(prefix.length).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    return { ...part, contentStart: part.start + prefix.length, end, paragraphs };
  });
}

// Split only standalone marker lines. Text on either side stays editable as a unit.
function photoBlocks(text) {
  const marker = /^[^\S\r\n]*\[\[photo:([1-9]\d{0,18})\]\][^\S\r\n]*\r?$/gm;
  const blocks = [];
  let start = 0;
  let match;
  while ((match = marker.exec(text)) !== null) {
    const before = text.slice(start, match.index).trim();
    if (before) blocks.push({ text: before });
    blocks.push({ mediaId: match[1] });
    start = marker.lastIndex;
  }
  const after = text.slice(start).trim();
  if (after || !blocks.length) blocks.push({ text: after });
  return blocks;
}
module.exports = { sectionsOf, photoBlocks };
