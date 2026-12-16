"""结合话题和记忆生成首问，随后逐轮接收输入并追加访谈回复。"""

from copy import deepcopy
import json

from langchain_core.messages import AIMessage, HumanMessage

from ...common.dialogue.message_ids import next_message_id
from ...service.memory import MemoryService
from ...service.memory.tool import MemoryTool
from ..llm import call_qwen
from ..prompt import load_interview_system_prompt
from ..state import WorkflowState
from .opening_context import (
    SUPPLEMENT_OPENING_TASK, first_opening_context, opening_context_data, saved_opening_context,
    validate_opening_context,
)
from .interview_context import (
    interview_context_data, is_photo_context, planning_context_data, saved_interview_context, saved_interview_plan,
)


def interview_node(state: WorkflowState, *, memory_service: MemoryService | None = None) -> WorkflowState:
    """首问和后续问答共用模型；首条消息持久化本场使用的记忆。"""
    messages = state.get("messages", [])
    metadata = {}
    background = []
    if not messages:
        context = validate_opening_context(state.get("opening_context", first_opening_context()))
        metadata["opening_context"] = context
        interview_context = deepcopy(state.get("interview_context", {}))
        metadata["interview_context"] = interview_context
        if state.get("entry_source") == "photo":
            # 这里只建会话。沿用第一条消息保存话题、记忆和原故事，正文留空。
            # 语音在传图并接通后由已有语音服务发送图片和预录触发音。
            # 文字在图文一起提交后才调用千问。现在提前返回，跳过普通首问。
            initial = AIMessage(
                id=next_message_id(messages), content="",
                additional_kwargs={**metadata, "kind": "photo_context"},
            )
            return {"opening_text": "", "messages": [initial]}
        background = [("system", opening_context_data(context))]
    else:
        interview_context = saved_interview_context(messages)
    plan = saved_interview_plan(messages)
    if plan is not None:
        background.append(("system", planning_context_data(plan)))
    elif messages:
        context = saved_opening_context(messages)
        if context and context["mode"] == "recap":
            background.append(("system", opening_context_data(context)))
    if interview_context is not None:
        background.append(("system", interview_context_data(interview_context)))
    history = []
    for message in messages:
        # 上面已经读过会话背景。这里仅组装真实对话，不给千问多发一句空的助手回复。
        if is_photo_context(message):
            continue
        if isinstance(message, HumanMessage) and message.additional_kwargs.get("media_ids"):
            # 切换到文字访谈后也只沿用用户写下的说明，不把语音照片发给千问。
            if "voice_photo_pending" in message.additional_kwargs:
                if message.content:
                    history.append(HumanMessage(id=message.id, content=message.content))
                continue
            content = []
            if message.content:
                content.append({"type": "text", "text": message.content})
            for media_id in message.additional_kwargs["media_ids"]:
                content.append({"type": "image_url", "image_url": {"url": state["image_urls"][media_id]}})
            message = HumanMessage(id=message.id, content=content)
        history.append(message)
    if not messages:
        # 触发首问的指令只用于模型请求，持久化的首条消息仍为助手回复。
        if interview_context.get('supplement_story'):
            history.append(('user', SUPPLEMENT_OPENING_TASK))
        else:
            history.append(("user", "现在开始本场访谈，用户尚未回答。结合所选话题与已有记忆，"
                        "生成自然的开场和一个首问。有所选话题时，直接从这个话题中的熟悉活动、生活对象或通常做法进入，"
                        "让简短回答也能带出可继续聊的过去生活，不先泛问成长地、次数或最早记录。没有所选话题时，"
                        "从已有记忆中选一个适合继续聊的真实往事线索；只有用途疑问或没有可用经历时，"
                        "从过去熟悉的一段生活找一个容易回答的入口，明确所聊的人生阶段，不默认询问近况。"
                        "首问只给一个回答任务，不附加其他问题或猜测的选项。"))
    options = {}
    if messages and memory_service is not None and state.get("user_id"):
        options["memory_tool"] = MemoryTool(memory_service, state["user_id"])
    raw = call_qwen([
        ("system", load_interview_system_prompt(interview_context)),
        *background,
        *history,
    ], json_output=False, enable_thinking=False, **options)
    assistant_text = _reply_text(raw)
    reply = AIMessage(
        id=next_message_id(messages), content=assistant_text, additional_kwargs=metadata,
    )
    if not messages:
        return {"opening_text": assistant_text, "messages": [reply]}
    return {"assistant_text": assistant_text, "messages": [reply]}


def _reply_text(raw: str) -> str:
    """直接使用播报正文；仅兼容明确的旧包装，不把异常数据读给用户。"""
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("访谈模型回复为空")
    text = raw.strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return _spoken_text(text)
    # 兼容旧模型的 assistant_text 对象及单对象数组，不扩展到其他字段。
    if isinstance(payload, list) and len(payload) == 1:
        payload = payload[0]
    if (
        not isinstance(payload, dict)
        or not isinstance(payload.get("assistant_text"), str)
        or not payload["assistant_text"].strip()
    ):
        raise ValueError("访谈模型回复格式无效")
    return _spoken_text(payload["assistant_text"].strip())


def _spoken_text(text: str) -> str:
    # 旧包装内的正文也必须可播报，不能借 assistant_text 绕过结构检查。
    if "```" in text or any(line.lstrip().startswith(("{", "[")) for line in text.splitlines()):
        raise ValueError("访谈模型回复格式无效")
    return text
