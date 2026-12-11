"""根据用户提供的本章原文生成修改意见或改稿预览。"""

import json

from openai import OpenAIError

from ...langgraph.llm import call_qwen
from ..home import HomeError
from .photos import marker_ids, validate_photo_markers


REVIEW_PROMPT = (
    "你是传记编辑小暖。读完 chapter_text，判断作者想讲的事情是否已经表达清楚。"
    "如果读起来自然、意思清楚，用一句话告诉作者可以保留原文，点评到此为止。"
    "只有某处确实影响阅读或容易引起误解时，才指出具体原因，并给出一条可行的建议。"
    "尊重作者自己的口吻、称呼和叙述节奏。只依据原文，不推测人物身份或内心感受。"
    "用一小段平实的中文直接回复作者。"
)

REWRITE_PROMPT = (
    "你是传记编辑小暖。根据用户的 instruction 修改 chapter_text。"
    "advice 是先前展示的编辑建议；用户说按建议改时可以采用，"
    "与用户明确要求冲突时以 instruction 为准。"
    "保留原文事实和叙述口吻，仅使用原文或用户明确补充的信息。"
    "保留无需修改的内容、小节标题和段落空行，除非用户要求调整。"
    "独立一行的 [[photo:编号]] 是本章插图。每个原有标记须原样保留一次，"
    "随相关段落移动，每个标记独立成段。只使用原稿中的标记。"
    "只输出修改后的完整章节正文，不附章名、编辑说明或代码块。"
)


def _generate(prompt: str, fields: dict[str, str]) -> str:
    messages = [("system", prompt), ("user", json.dumps(fields, ensure_ascii=False))]
    try:
        return call_qwen(messages)
    except TimeoutError as exc:
        raise HomeError("生成超时，请重试", 504) from exc
    except (OpenAIError, RuntimeError) as exc:
        raise HomeError("AI 编辑服务暂不可用，请稍后重试", 503) from exc
    except (TypeError, ValueError) as exc:
        raise HomeError("未能生成有效文本，请重试", 502) from exc


def review_chapter(chapter_text: str) -> str:
    return _generate(REVIEW_PROMPT, {"chapter_text": chapter_text})


def rewrite_chapter(chapter_text: str, instruction: str, advice: str | None = None) -> str:
    fields = {"chapter_text": chapter_text, "instruction": instruction}
    if advice:
        fields["advice"] = advice
    allowed = marker_ids(chapter_text)
    revised = _generate(REWRITE_PROMPT, fields)
    try:
        validate_photo_markers(revised, allowed)
    except ValueError as exc:
        raise HomeError(f"改稿的配图有误，请重新生成。{exc}", 502) from exc
    return revised
