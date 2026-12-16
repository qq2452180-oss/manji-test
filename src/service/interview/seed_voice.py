"""在已有访谈图的暂停点读取语音上下文，保存 Seed 确认过的讲述与回答。"""

import re

from langchain_core.messages import AIMessage, HumanMessage

from ...common.dialogue.message_ids import next_message_id
from ...langgraph.node.interview_context import (
    interview_context_data, planning_context_data, saved_interview_context, saved_interview_plan,
)
from ...langgraph.node.opening_context import opening_context_data, saved_opening_context
from ...langgraph.prompt import load_interview_system_prompt
from .session import InterviewError, graph_config, has_pending_input


def _home_opening(messages, request_id):
    if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_id):
        raise InterviewError("缺少有效的恢复请求编号", 422)
    previous = next((message for message in reversed(messages)
                     if isinstance(message, AIMessage)
                     and message.additional_kwargs.get("resume_request_id") == request_id), None)
    latest = messages[-1]
    if previous is not None:
        if previous.id != latest.id:
            raise InterviewError("访谈已更新，请重新打开讲述", 409)
        return previous
    if "voice_photo_pending" in latest.additional_kwargs:
        # 看图时被打断，不能据此假定用户已经讲过一段经历。
        text = RESUME_CUE
    elif isinstance(latest, HumanMessage):
        # 上次打断了回复，保留用户讲述，不重问已经回答的老问题。
        text = "我们接着聊。您刚才说到的那段经历，后来怎么样了？"
    elif latest.additional_kwargs.get("kind") == "resume_opening":
        text = latest.content
    else:
        text = f"我们接着上次的话题聊。{latest.content}"
    return AIMessage(content=text, id=next_message_id(messages), additional_kwargs={
        "kind": "resume_opening", "resume_request_id": request_id, "source_message_id": latest.id,
    })


RESUME_CUE = "回来啦，我们接着聊。"


def _resume_opening(latest, message_id):
    text = latest.content.strip() if isinstance(latest.content, str) else ""
    parts = [part.strip() for part in re.split(r"(?<=[。！？!?])", text) if part.strip()]
    last = parts[-1] if parts else ""
    replay = last if last.endswith(("？", "?")) and len(last) <= 120 else ""
    return AIMessage(content=RESUME_CUE + replay, id=f"resume:{message_id}")


def voice_context(manager, session_id, start):
    """在调用方持有会话锁时准备首问或恢复播报。"""
    config = graph_config(session_id)
    messages = manager.graph.get_state(config).values["messages"]
    latest = messages[-1]
    kind = start.get("resume_kind")
    message_id = start.get("resume_message_id")
    request_id = start.get("resume_request_id")
    photo = None
    if latest.additional_kwargs.get("voice_photo_pending"):
        # 同一轮只处理最新照片，不让恢复开场抢在图片前写入助手消息。
        media_id = latest.additional_kwargs["media_ids"][0]
        photo = {"message_id": latest.id, "jpeg": manager.load_voice_frame(session_id, media_id)}
        opening = None
    elif kind == "home_return" and message_id is None:
        opening = _home_opening(messages, request_id)
        if opening.id != latest.id:
            manager.graph.update_state(config, {
                "messages": [opening], "assistant_text": opening.content,
            }, as_node="interview")
            manager.save(session_id)
            messages = [*messages, opening]
    elif kind in ("pause_replay", "pause_continue") and request_id is None:
        if not isinstance(latest, AIMessage) or not message_id or latest.id != message_id:
            raise InterviewError("恢复位置已变化，请刷新讲述记录", 409)
        opening = latest if kind == "pause_replay" else _resume_opening(latest, message_id)
    elif kind is None and message_id is None and request_id is None:
        opening = latest if isinstance(latest, AIMessage) else None
    else:
        raise InterviewError("语音恢复参数无效", 422)

    context = saved_interview_context(messages)
    instructions = [load_interview_system_prompt(context)]
    plan = saved_interview_plan(messages)
    if plan is not None:
        instructions.append(planning_context_data(plan))
    else:
        old_opening = saved_opening_context(messages)
        if old_opening and old_opening["mode"] == "recap":
            instructions.append(opening_context_data(old_opening))
    if context is not None:
        instructions.append(interview_context_data(context))
    # 开场是助手先说的，不能作为 dialog_context 的第一轮；把它放进 instructions。
    opening_message = next((message for message in messages if isinstance(message, AIMessage)), None)
    if opening_message is not None and opening_message.content:
        instructions.append(
            "## 本场开场已经说过\n"
            "下面这句话已经由你用语音对用户说过，不要重复，也不要重新介绍自己：\n"
            + opening_message.content
        )
    # 语音场景的简洁约束放在最后：Seed 更容易遵循靠后的指令。
    instructions.append(
        "## 语音输出硬约束（优先于以上所有风格要求）\n"
        "- 这是实时语音对话，不是文字聊天。每次回复最多 2 句话。\n"
        "- 称呼讲述者时始终用“您”，也可以自然省略称呼。\n"
        "- 不复述前文，不总结，不解释你在做什么。\n"
        "- 一次只问一个问题，优先用开放式问法，问完就停。\n"
        "- 看图时，把一处看得清的细节带进一句简短的开放式提问里，不先描述画面或让对方确认猜测。\n"
        "- 用口语短句，不用书面语、不用列表、不用 Markdown。\n"
        "- 用户只说了几个字时，只接一句，不要展开。"
    )
    history = []
    for message in messages:
        if message is opening_message:
            continue
        text = message.content
        if (isinstance(message, HumanMessage) and message.additional_kwargs.get("media_ids")
                and "voice_photo_pending" not in message.additional_kwargs):
            text = f"（已上传照片）{text}"
        if text:
            history.append({"role": "user" if isinstance(message, HumanMessage) else "assistant", "text": text})
    return {"instructions": "\n\n".join(instructions), "history": history, **({"photo": photo} if photo else {}),
            "opening": opening.content if opening else None, "opening_id": opening.id if opening else None}


def finish_photo(manager, session_id, message_id, reply):
    """同一照片只结算一次。合成提示音的 ASR 永远不作为用户讲述保存。"""
    if manager.sessions[session_id]["save_pending"]:
        manager.save(session_id)
    config = graph_config(session_id)
    snapshot = manager.graph.get_state(config)
    messages = snapshot.values["messages"]
    photo = next((m for m in reversed(messages) if m.id == message_id), None)
    if not isinstance(photo, HumanMessage) or "voice_photo_pending" not in photo.additional_kwargs:
        raise InterviewError("语音照片与当前会话不匹配", 409)
    if not photo.additional_kwargs["voice_photo_pending"]:
        return
    if snapshot.next != ("interview",) or messages[-1].id != message_id:
        raise InterviewError("语音照片与当前讲述不匹配", 409)
    reply = (reply or "").strip()
    photo = photo.model_copy(update={"additional_kwargs": {
        **photo.additional_kwargs, "voice_photo_pending": False,
        "seed_turn_status": "answered" if reply else "interrupted",
    }})
    update = {"messages": [photo]}
    if reply:
        update["assistant_text"] = reply
        update["messages"].append(AIMessage(
            content=reply, id=next_message_id(messages), additional_kwargs={"source_message_id": message_id},
        ))
    manager.graph.update_state(config, update, as_node="interview")
    manager.save(session_id)


def save_turn(manager, session_id, key, transcript, *, reply=None, interrupted=False):
    """在调用方持有的会话锁内推进一个已确认的用户轮次，不执行模型节点。"""
    if not isinstance(key, str) or not key or not isinstance(transcript, str) or not transcript.strip():
        raise InterviewError("语音讲述内容或轮次无效", 422)
    if reply is not None and (not isinstance(reply, str) or not reply.strip() or interrupted):
        raise InterviewError("语音回复内容或状态无效", 422)
    if manager.sessions[session_id]["save_pending"]:
        manager.save(session_id)
    config = graph_config(session_id)
    snapshot = manager.graph.get_state(config)
    state = snapshot.values
    messages = state.get("messages", [])
    if state.get("interview_finished") or snapshot.next != ("interview",) or not messages:
        raise InterviewError("访谈尚未就绪或已结束", 409)

    transcript = transcript.strip()
    user = next((message for message in reversed(messages) if isinstance(message, HumanMessage)
                 and message.additional_kwargs.get("seed_turn_id") == key), None)
    status = "pending"
    if interrupted:
        status = "interrupted"
    elif reply is not None:
        reply = reply.strip()
        status = "answered"
    if user is not None:
        if user.content != transcript:
            raise InterviewError("同一语音轮次的讲述内容不一致", 409)
        existing = user.additional_kwargs["seed_turn_status"]
        if existing == "answered" and reply is not None:
            saved = next((message for message in reversed(messages) if isinstance(message, AIMessage)
                          and message.additional_kwargs.get("seed_turn_id") == key), None)
            if saved is None or saved.content != reply:
                raise InterviewError("同一语音轮次的回复内容不一致", 409)
        if existing != "pending" or status == "pending":
            return existing
        if user.id != messages[-1].id:
            raise InterviewError("语音回复与当前讲述不匹配", 409)
    else:
        if has_pending_input(state):
            raise InterviewError("上一条讲述尚待回复", 409)
        user = HumanMessage(content=transcript, id=next_message_id(messages))

    # add_messages 会用相同的本地消息编号更新已保存的转写状态。
    user = user.model_copy(update={"additional_kwargs": {
        **user.additional_kwargs, "seed_turn_id": key, "seed_turn_status": status,
    }})
    update = {"messages": [user]}
    if reply is not None:
        update["assistant_text"] = reply
        update["messages"].append(AIMessage(
            content=reply, id=next_message_id([*messages, user]),
            additional_kwargs={"source_message_id": user.id, "seed_turn_id": key},
        ))
    manager.graph.update_state(config, update, as_node="interview")
    manager.save(session_id)
    return status
