"""解析传记纯文本中的独立照片行，保证改稿前后的照片可追溯。"""

from collections.abc import Iterable
import re


_MARKER = re.compile(r"\[\[photo:([1-9][0-9]{0,18})\]\]")
_MAX_MEDIA_ID = 2**63 - 1


def _photo_id(line: str) -> str | None:
    match = _MARKER.fullmatch(line.strip())
    if match and int(match[1]) <= _MAX_MEDIA_ID:
        return match[1]
    return None


def marker_ids(body: str) -> list[str]:
    """按正文顺序读取合法编号，供查询照片归属使用。"""
    return list(dict.fromkeys(
        media_id for line in body.splitlines() if (media_id := _photo_id(line))
    ))


def validate_photo_markers(body: str, expected_ids: Iterable[str]) -> None:
    expected = set(expected_ids)
    found = set()
    has_text = False
    for line in body.splitlines():
        if "[[photo:" not in line:
            has_text = has_text or bool(line.strip())
            continue
        media_id = _photo_id(line)
        if media_id is None:
            raise ValueError("请将照片标记单独放在一行，并保留原编号")
        if media_id not in expected:
            raise ValueError("正文含有不属于本次传记的照片编号")
        if media_id in found:
            raise ValueError("同一张照片只能出现一次")
        found.add(media_id)
    if expected - found:
        raise ValueError("改稿遗漏了已有照片，请保留全部照片标记")
    if not has_text:
        raise ValueError("传记正文需要包含文字")
