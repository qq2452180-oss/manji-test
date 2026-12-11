"""把本次故事融入用户的传记全文。"""

from collections.abc import Mapping
from datetime import datetime
import json
from pathlib import Path

from ...langgraph.llm import call_qwen
from .photos import validate_photo_markers
from .repository import BiographyRepository, BiographyVersionConflict


class BiographyService:
    def __init__(self, repository: BiographyRepository) -> None:
        self._repository = repository

    def get(self, user_id: int) -> dict | None:
        return self._repository.get(user_id)

    def update(self, user_id: int, body: str, expected_updated_time: datetime) -> dict:
        current = self._repository.get(user_id)
        if current is None or current["updated_time"] != expected_updated_time:
            raise BiographyVersionConflict("传记已更新，请查看最新内容后再保存。")
        validate_photo_markers(body, (photo["media_id"] for photo in current.get("photos", [])))
        return self._repository.save(user_id, body, expected_updated_time)

    def merge_story(self, user_id: int, story: Mapping) -> dict:
        """读取旧稿、融合本次故事并保存新版全文。"""
        story_id = story.get("story_id")
        if any(type(value) is not int or value <= 0 for value in (user_id, story_id)):
            raise ValueError("传记融合缺少有效的用户或故事")
        if any(not isinstance(story.get(key), str) or not story[key].strip() for key in ("title", "body")):
            raise ValueError("已保存故事缺少有效标题或正文")

        current = self._repository.prepare(user_id, story_id, revision_id=story.get("revision_id"))
        photos = current.get("photos", [])
        expected_ids = set(current.get("existing_photo_ids", []))
        expected_ids.update(photo["media_id"] for photo in photos)
        messages = [
            ("system", _load_merge_prompt()),
            ("user", json.dumps({
                "existing_biography": current["body"],
                "story": {
                    "title": story["title"], "body": story["body"],
                    "life_event_id": current["story_life_event_id"],
                    "chapter": current["story_chapter"],
                },
                "life_events": current["life_events"],
                "story_index": current["story_index"],
                **({"photos": photos} if photos else {}),
            }, ensure_ascii=False)),
        ]
        body = _parse_body(call_qwen(messages, json_output=True))
        try:
            validate_photo_markers(body, expected_ids)
        except ValueError as exc:
            # 给模型一次纠正排版的机会。再次失败时交给既有的整理重试流程，保留旧稿。
            markers = "、".join(f"[[photo:{media_id}]]" for media_id in sorted(expected_ids)) or "无"
            correction = (
                f"请重新输出完整传记。上一次配图格式有误：{exc}。"
                f"正文应包含的全部照片标记为：{markers}。每个标记独立成段且只出现一次。"
            )
            body = _parse_body(call_qwen([*messages, ("user", correction)], json_output=True))
            validate_photo_markers(body, expected_ids)
        return self._repository.save(user_id, body, current.get("updated_time"))


def _load_merge_prompt() -> str:
    path = Path(__file__).with_name("merge_system.md")
    prompt = path.read_text(encoding="utf-8").strip()
    if not prompt:
        raise ValueError(f"prompt file is empty: {path}")
    return prompt


def _parse_body(raw: str) -> str:
    lines = raw.strip().splitlines()
    if len(lines) >= 3 and lines[0].strip().casefold() in {"```", "```json"} and lines[-1].strip() == "```":
        raw = "\n".join(lines[1:-1])
    payload = json.loads(raw)
    if (not isinstance(payload, dict) or set(payload) != {"body"}
            or not isinstance(payload["body"], str) or not payload["body"].strip()):
        raise ValueError("传记融合回复必须且只能包含非空字符串 body")
    return payload["body"].strip()
