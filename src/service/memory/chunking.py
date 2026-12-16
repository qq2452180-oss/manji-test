"""按自然段、句末及停顿切分故事正文。"""

import re

from ..story.layout import split_story_paragraphs

TARGET_CHARS = 150
MAX_CHARS = 200

_SENTENCE_END = re.compile(r'(?:[。！？!?…]+[”’」』）】"]*|\n)')
_PAUSE = re.compile(r"[，、；：,;:]")
_TRAILING = '。！？!?…，、；：,;:】”’」』）"'


def _chunk_end(text: str, start: int) -> int:
    limit = start + MAX_CHARS
    if limit >= len(text):
        return len(text)
    if text[limit] == "\n":
        return limit

    # 硬切时把句末标点、右引号与它们前面的字留在一起。
    end = limit
    while end > start and text[end] in _TRAILING:
        end -= 1
    if end == start:
        return limit
    target = start + TARGET_CHARS
    paragraph = text.rfind("\n", target, end + 1)
    if paragraph >= 0:
        return paragraph
    sentence = max((m.end() for m in _SENTENCE_END.finditer(text, start, end)), default=0)
    if sentence >= target:
        return sentence
    pause = max((m.end() for m in _PAUSE.finditer(text, start, end)), default=0)
    if pause >= target:
        return pause
    return sentence or pause or end


def split_story(body: str) -> list[str]:
    """合并短段，优先在自然段末和句末切开，保留原文顺序和短尾段。"""
    text = "\n".join(split_story_paragraphs(body))
    chunks = []
    start = 0
    while start < len(text):
        end = _chunk_end(text, start)
        excerpt = text[start:end].strip()
        if excerpt:
            chunks.append(excerpt)
        start = end
        if text.startswith("\n", start):
            start += 1
    return chunks
