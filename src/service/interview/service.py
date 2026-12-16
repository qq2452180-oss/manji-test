"""接收访谈请求并调用图；会话保存与恢复交给 InterviewSessionManager。"""

from copy import deepcopy
from typing import BinaryIO, Literal

from langgraph.graph.state import CompiledStateGraph
from langchain_core.messages import AIMessage, HumanMessage, RemoveMessage
import psycopg

from ...langgraph.state import OpeningContext, WorkflowState
from ...common.dialogue.message_ids import next_message_id
from ...langgraph.llm.qwen import ModelAccountUnavailableError, qwen_timeout_limit
from ...langgraph.node.interview_context import (
    interview_chapter_id, is_global_interview, is_photo_context, saved_interview_context,
)
from ...langgraph.node.writing import build_writing_materials
from ..catalog import CatalogError, CatalogService
from ..media import MediaService
from ..story import StoryRepository, StoryVersionConflict
from ..biography import BiographyService
from .repository import InterviewSessionRepository
from . import seed_voice
from .memory_input import InterviewMemoryService, load_selected_topic
from .session import (
    InterviewError, InterviewSessionManager, ResumeMode, graph_config, has_pending_input,
    serialize_messages, validate_resume_mode,
)


def _model_account_error(exc: ModelAccountUnavailableError, session_id: str) -> InterviewError:
    return InterviewError(str(exc), 503, session_id, code=exc.code)


class InterviewService:
    def __init__(
        self, graph: CompiledStateGraph, media: MediaService,
        repository: InterviewSessionRepository,
        *, story_repository: StoryRepository,
        memory_inputs: InterviewMemoryService | None = None,
        catalog: CatalogService | None = None,
        biography_service: BiographyService | None = None,
    ) -> None:
        self.graph = graph
        self._media = media
        self._repository = repository
        self._stories = story_repository
        self._memory_inputs = memory_inputs
        self._catalog = catalog
        self._biography = biography_service
        self._session_manager = InterviewSessionManager(
            graph, media, repository, story_repository=story_repository,
            load_start_context=self._load_start_context,
        )
        self.sessions = self._session_manager.sessions

    # 对外入口：开始、读取、恢复、提交输入、重试、结束。

    def start(
        self, user_id: int, resume_mode: ResumeMode | None = None, *, topic_id: int | None = None,
        target_story_id: int | None = None, entry_source: Literal["photo"] | None = None,
    ) -> dict:
        """读取本人历史，创建会话并保存开场，等待页面提交输入。"""
        validate_resume_mode(resume_mode, allow_none=True)
        if entry_source == "photo" and resume_mode not in ("voice", "text"):
            raise InterviewError("照片开场需要指定语音或文字", 422)
        if target_story_id is not None:
            if topic_id is None:
                raise InterviewError("补充故事需要原故事的话题", 422)
            return self._start_supplement(user_id, target_story_id, topic_id, resume_mode, entry_source)
        try:
            selected_topic = load_selected_topic(
                topic_id, catalog=self._catalog, user_id=user_id,
            ) if topic_id is not None else None
        except CatalogError as exc:
            raise InterviewError(str(exc), exc.status_code) from exc
        except ValueError as exc:
            raise InterviewError(str(exc), 422) from exc
        start_context = self._load_start_context(user_id, global_interview=selected_topic is None)
        start_context["entry_source"] = entry_source
        start_context["interview_context"]["selected_topic"] = selected_topic
        if selected_topic is None:
            # Save an explicit scope so new global sessions remain distinct from old topicless records.
            start_context["interview_context"]["interview_scope"] = "global"
        try:
            record = self._repository.create(user_id, resume_mode=resume_mode)
        except psycopg.Error as exc:
            raise InterviewError("会话创建失败，请重试", 503) from exc

        session_id = str(record["id"])
        session_lock = self._session_manager.register(
            session_id, user_id, resume_mode=resume_mode,
        )
        with session_lock:
            try:
                state = self.graph.invoke({
                    "user_id": user_id, "source_session_id": session_id,
                    **start_context,
                }, graph_config(session_id))
            except ModelAccountUnavailableError as exc:
                raise _model_account_error(exc, session_id) from exc
            except Exception as exc:
                raise InterviewError("首问生成失败，请重试", 502, session_id) from exc
            self._session_manager.save(session_id)
        return {**_build_session_response(session_id, state), "resume_mode": resume_mode}

    def _start_supplement(self, user_id, story_id, topic_id, resume_mode, entry_source):
        try:
            revision, topic = self._stories.start_supplement(user_id, story_id, topic_id, resume_mode)
        except LookupError as exc:
            raise InterviewError(str(exc), 404) from exc
        except ValueError as exc:
            raise InterviewError(str(exc), 409) from exc
        except psycopg.Error as exc:
            raise InterviewError('补充会话暂时无法创建，请重试', 503) from exc
        session_id = revision['source_session_id']
        # Registration and cold restoration share one lock; duplicate start requests reuse the same graph.
        with self._session_manager._restore_lock:
            if session_id not in self.sessions:
                record = self._repository.get(user_id, int(session_id))
                if record['context']:
                    self._session_manager._restore_session(record)
                self._session_manager.register(session_id, user_id, resume_mode=record['resume_mode'])
        with self.sessions[session_id]['lock']:
            state = self.graph.get_state(graph_config(session_id)).values
            messages = state.get("messages", [])
            # 同一篇故事只保留一条进行中的补充。尚未传图时，允许重新选择讲述方式。
            waiting = len(messages) == 1 and is_photo_context(messages[0])
            if waiting:
                self._session_manager.require_saved(session_id)
                if resume_mode and resume_mode != self.sessions[session_id]["resume_mode"]:
                    self._set_mode_locked(user_id, session_id, resume_mode)

            if not messages or (waiting and entry_source is None):
                start_context = self._session_manager.supplement_context(user_id, revision, topic)
                start_context["entry_source"] = entry_source
                if waiting:
                    # 改走普通入口时，只移除这一条内部背景，让原访谈节点正常生成首问。
                    start_context["messages"] = [RemoveMessage(id=messages[0].id)]
                try:
                    state = self.graph.invoke({
                        'user_id': user_id, 'source_session_id': session_id,
                        'revision_id': revision['id'], 'target_story_id': story_id,
                        'revision_status': revision['status'], **start_context,
                    }, graph_config(session_id))
                except ModelAccountUnavailableError as exc:
                    raise _model_account_error(exc, session_id) from exc
                except Exception as exc:
                    raise InterviewError('补充开场暂时无法生成，请重试', 502, session_id) from exc
                self._session_manager.save(session_id)
            return {**_build_session_response(session_id, state),
                    'resume_mode': self.sessions[session_id]['resume_mode']}

    def _load_start_context(self, user_id: int, *, global_interview: bool = False) -> WorkflowState:
        """读取本场访谈记忆；恢复已有会话使用保存的记忆快照。"""
        try:
            history = self._stories.get_opening_history(user_id) if global_interview else None
            has_story = history["has_story"] if history is not None else self._stories.has_story(user_id)
            if (has_story or self._repository.has_opening(user_id)
                    or self._repository.has_user_input(user_id)):
                mode = "returning_without_summary"
            else:
                mode = "first"
            opening_context: OpeningContext = {
                "mode": mode,
                # 新会话摘要只存在于故事记忆中；旧 recap 快照仍由原路径兼容。
                "previous_story_id": None,
                "previous_story_summary": "",
            }
            memory = self._memory_inputs.build(
                user_id, global_interview=global_interview, history=history,
            ) if self._memory_inputs else {}
            state: WorkflowState = {"opening_context": opening_context, "interview_context": memory}
        except psycopg.Error as exc:
            raise InterviewError("访谈历史读取失败，请重试", 503) from exc
        return state

    def get_session(self, user_id: int, session_id: str) -> dict:
        """读取当前会话；内存缺失时先恢复上次保存的消息历史。"""
        with self._session_manager.get_or_restore_lock(session_id, user_id):
            snapshot = self.graph.get_state(graph_config(session_id))
            result = _build_session_response(session_id, snapshot.values)
            next_node = snapshot.next[0] if snapshot.next else result.get("next_node")
            voice_active = self.sessions[session_id].get("seed_voice_active", False)
            if next_node == "interview":
                # 通话中正在生成的回答无需重试。断线后保留待回复状态。
                next_node = result["next_node"]
                if voice_active and result["status"] == "reply_pending":
                    result["status"] = "voice_reply_in_progress"
            return {
                **result,
                "resume_mode": self.sessions[session_id]["resume_mode"],
                "messages": serialize_messages(snapshot.values),
                "next_node": next_node,
                "save_pending": self.sessions[session_id]["save_pending"],
                **({"voice_active": True} if voice_active else {}),
            }

    def resume(self, user_id: int, session_id: str) -> dict:
        """保留原问答和选题，按本场入口刷新记忆。"""
        with self._session_manager.available_for_input(session_id, user_id):
            # 刷新背景不会接通语音，选图期间仍可使用。
            state = self._require_input_ready(session_id)
            global_interview = is_global_interview(state)
            try:
                latest = self._memory_inputs.build(
                    user_id, global_interview=global_interview,
                ) if self._memory_inputs else {}
            except psycopg.Error as exc:
                raise InterviewError("访谈记忆读取失败，请重试", 503, session_id) from exc

            config = graph_config(session_id)
            opening = deepcopy(next(message for message in state["messages"] if isinstance(message, AIMessage)))
            context = opening.additional_kwargs.get("interview_context") or {}
            context.update(latest)
            if not global_interview:
                context.pop("life_event_context", None)
                context.pop("previous_story_id", None)
            opening.additional_kwargs["interview_context"] = context
            self.graph.update_state(config, {
                "messages": [opening], "interview_context": deepcopy(context),
            }, as_node="interview")
            self._session_manager.save(session_id)
            return {
                **_build_session_response(session_id, self.graph.get_state(config).values),
                "resume_mode": self.sessions[session_id]["resume_mode"],
            }

    def update_mode(self, user_id: int, session_id: str, resume_mode: ResumeMode) -> dict:
        """保存用户明确选择的恢复模式，不修改图状态或触发访谈回复。"""
        validate_resume_mode(resume_mode)
        with self._session_manager.available_for_input(session_id, user_id):
            state = self._require_input_ready(session_id)
            # 首图发送前允许改用打字或语音，旧会话仍兼容历史模式 photo。
            if is_photo_context(state["messages"][-1]) and resume_mode not in ("voice", "text"):
                raise InterviewError("照片开场需要指定语音或文字", 422, session_id)
            return self._set_mode_locked(user_id, session_id, resume_mode)

    def _set_mode_locked(self, user_id: int, session_id: str, resume_mode: ResumeMode) -> dict:
        """两处调用都已持有会话锁，复用原来的写库和内存更新逻辑。"""
        try:
            record = self._repository.update_mode(user_id, int(session_id), resume_mode)
        except psycopg.Error as exc:
            raise InterviewError("聊天模式保存失败，请重试", 503) from exc
        if record is None:
            raise InterviewError("会话不存在或访谈已结束", 409)
        self.sessions[session_id]["resume_mode"] = record["resume_mode"]
        return {"session_id": session_id, "resume_mode": record["resume_mode"]}

    def upload_photo(
        self, user_id: int, session_id: str, stream: BinaryIO, text: str = "",
        *, first_turn: bool = False,
    ) -> dict:
        """在原会话锁内完成首传判断和保存，避免两次点击都被当作首图。"""
        with self._session_manager.available_for_input(session_id, user_id):
            return self._run_interview(session_id, text, photo=stream, first_turn=first_turn)

    def submit_text(self, user_id: int, session_id: str, text: str) -> dict:
        """提交文字，每次输入执行一轮访谈。"""
        if not text.strip():
            raise InterviewError("请输入文字或上传图片", 422)
        with self._session_manager.available_for_input(session_id, user_id):
            return self._run_interview(session_id, text)

    def require_voice_ready(self, user_id: int, session_id: str) -> None:
        """通话准备／首次启动时核验实际图状态，不能只看上次数据库快照。"""
        with self._session_manager.available_for_input(session_id, user_id):
            self._require_voice_ready(session_id)

    def seed_voice_context(self, user_id: int, session_id: str, start: dict) -> dict:
        with self._session_manager.available_for_input(session_id, user_id):
            if self.sessions[session_id]["save_pending"]:
                self._session_manager.save(session_id)
            self._require_voice_ready(session_id)
            context = seed_voice.voice_context(self._session_manager, session_id, start)
            self.sessions[session_id]["seed_voice_active"] = True
            return context

    def release_seed_voice(self, user_id: int, session_id: str) -> None:
        with self._session_manager.get_or_restore_lock(session_id, user_id):
            self.sessions[session_id].pop("seed_voice_active", None)

    def finish_voice_photo(
        self, user_id: int, interview_id: str, message_id: str, reply: str | None,
    ) -> None:
        """把照片回复关联到上传时已有的用户消息，打断时只结束该照片轮次。"""
        with self._session_manager.get_or_restore_lock(interview_id, user_id):
            seed_voice.finish_photo(self._session_manager, interview_id, message_id, reply)

    def save_seed_turn(
        self, user_id: int, session_id: str, key: str, transcript: str,
        *, reply: str | None = None, interrupted: bool = False,
    ) -> str:
        with self._session_manager.get_or_restore_lock(session_id, user_id):
            return seed_voice.save_turn(
                self._session_manager, session_id, key, transcript, reply=reply, interrupted=interrupted,
            )

    def submit_voice(
        self, user_id: int, session_id: str, text: str, *, timeout_seconds: float | None = None,
    ) -> dict:
        """语音转写复用访谈图；桥接层按腾讯请求 ID 去重，成功只返回已保存回复。"""
        if not isinstance(text, str) or not text.strip():
            raise InterviewError("请输入有效的语音讲述", 422)
        with self._session_manager.available_for_input(session_id, user_id):
            self._require_voice_ready(session_id)
            # 在腾讯等待上限内给出结果，为快照保存及网络传输预留时间。
            # ContextVar 随 LangGraph 执行上下文传播，不影响并发的文字请求。
            with qwen_timeout_limit(timeout_seconds):
                return self._run_interview(session_id, text)

    def _require_input_ready(self, session_id: str) -> WorkflowState:
        """保留原有的保存、结束和待回复检查，供刷新背景、切换模式和通话共用。"""
        self._session_manager.require_saved(session_id)
        snapshot = self.graph.get_state(graph_config(session_id))
        if snapshot.values.get("interview_finished"):
            raise InterviewError("访谈已结束", 409)
        if (snapshot.next != ("interview",) or not snapshot.values.get("messages")
                or has_pending_input(snapshot.values)):
            raise InterviewError("上一轮回复尚未完成，请先挂断并继续处理上一条", 409)
        return snapshot.values

    def _require_voice_ready(self, session_id: str) -> None:
        state = self._require_input_ready(session_id)
        # 首图还没保存时，Seed 拿不到图片。先返回 409，不建立上游通话。
        if is_photo_context(state["messages"][-1]):
            raise InterviewError("请先发送照片", 409, session_id)

    def retry(self, user_id: int, session_id: str) -> dict:
        """先补存失败的快照；仍有待回复输入时继续生成，不追加用户消息。"""
        with self._session_manager.available_for_input(session_id, user_id):
            if self.sessions[session_id]["save_pending"]:
                state = self._session_manager.save(session_id)
                if not has_pending_input(state):
                    return _build_session_response(session_id, state)

            snapshot = self.graph.get_state(graph_config(session_id))
            if snapshot.next != ("interview",) or (
                snapshot.values.get("messages") and not has_pending_input(snapshot.values)
            ):
                raise InterviewError("当前没有需要重试的回复", 409)
            messages = snapshot.values.get("messages", [])
            if messages and messages[-1].additional_kwargs.get("seed_turn_status") == "pending":
                # 连接已释放；保留已确认的讲述，用户可以重连 Seed 或直接整理。
                pending = messages[-1]
                seed_voice.save_turn(self._session_manager, session_id,
                                     pending.additional_kwargs["seed_turn_id"], pending.content, interrupted=True)
                return _build_session_response(session_id, self.graph.get_state(graph_config(session_id)).values)
            opening = snapshot.values.get("opening_context", {})
            if not snapshot.values.get("messages") and opening.get("mode") == "first":
                try:
                    # 首问失败后可能已在另一场看到介绍，只复核开场模式，不重读记忆。
                    if self._repository.has_opening(user_id):
                        self.graph.update_state(graph_config(session_id), {
                            "opening_context": {**opening, "mode": "returning_without_summary"},
                        }, as_node="interview")
                except psycopg.Error as exc:
                    raise InterviewError("访谈历史读取失败，请重试", 503) from exc
            return self._run_interview(session_id)

    def finish(self, user_id: int, session_id: str, *, rebase: bool = False) -> dict:
        """结束并整理本次讲述。仅有访谈操作的会话保留问答，归档后不再成文。"""
        with self._session_manager.available_for_input(session_id, user_id):
            self._session_manager.require_saved(session_id)
            config = graph_config(session_id)
            snapshot = self.graph.get_state(config)
            if snapshot.values.get("archived_without_story"):
                return _build_session_response(session_id, snapshot.values)
            if rebase:
                revision_id = snapshot.values.get('revision_id')
                if not revision_id:
                    raise InterviewError('当前讲述不需要重新整理', 409, session_id)
                try:
                    self._stories.rebase_revision(user_id, revision_id)
                except ValueError as exc:
                    raise InterviewError(str(exc), 409, session_id) from exc
                self.graph.update_state(config, {'revision_status': 'pending'}, as_node='interview')
                snapshot = self.graph.get_state(config)
            if not is_global_interview(snapshot.values) and interview_chapter_id(snapshot.values) is None and not (
                snapshot.values.get("story_id")
                and type(snapshot.values.get("chapter_id")) is int
                and snapshot.values["chapter_id"] > 0
            ):
                raise InterviewError("这段旧访谈没有所属章节，请从章节下的话题开始新访谈；原讲述仍保留", 409, session_id)
            if not snapshot.values.get("interview_finished"):
                if (snapshot.next != ("interview",) or not snapshot.values.get("messages")
                        or has_pending_input(snapshot.values)):
                    raise InterviewError("本轮回复未完成，请先重试", 409)
                try:
                    build_writing_materials(snapshot.values)
                except ValueError as exc:
                    raise InterviewError(str(exc), 409, session_id) from exc

                self.graph.update_state(config, {"interview_finished": True}, as_node="interview")
                self._session_manager.save(session_id)
                if snapshot.values.get('revision_id'):
                    self._stories.mark_revision_pending(user_id, snapshot.values['revision_id'])
                snapshot = self.graph.get_state(config)

            if snapshot.next in (
                ("writing",), ("memory_update",), ("summary",),
            ):
                try:
                    self.graph.invoke(None, config)
                except StoryVersionConflict as exc:
                    self.graph.update_state(config, {'revision_status': 'conflict'}, as_node='interview')
                    raise InterviewError(str(exc), 409, session_id, code='STORY_VERSION_CONFLICT') from exc
                except ModelAccountUnavailableError as exc:
                    raise _model_account_error(exc, session_id) from exc
                except Exception as exc:
                    pending = self.graph.get_state(config).next
                    step = {
                        ("memory_update",): "记忆更新",
                        ("summary",): "摘要",
                    }.get(pending)
                    if step:
                        raise InterviewError(
                            f"故事已保存，{step}尚未完成，请点击继续整理重试",
                            503 if isinstance(exc, psycopg.Error) else 502, session_id,
                        ) from exc
                    raise InterviewError(
                        '故事暂时未能整理，讲述已保留，请继续整理重试',
                        503 if isinstance(exc, psycopg.Error) else 502, session_id,
                    ) from exc
                snapshot = self.graph.get_state(config)
            if (self._biography is not None
                    and _build_session_response(session_id, snapshot.values)["status"] == "completed"):
                try:
                    self._biography.merge_story(user_id, snapshot.values)
                except ModelAccountUnavailableError as exc:
                    raise _model_account_error(exc, session_id) from exc
                except Exception as exc:
                    raise InterviewError(
                        '故事已保存，传记更新尚未完成，请点击继续整理重试',
                        503 if isinstance(exc, psycopg.Error) else 502, session_id,
                    ) from exc
            return _build_session_response(session_id, snapshot.values)

    # 轮次执行与保存：新输入只追加一次；失败重试沿用图中已有的用户消息。

    def _run_interview(
        self, session_id: str, text: str | None = None, *,
        photo: BinaryIO | None = None, first_turn: bool = False,
    ) -> dict:
        """先保存新输入。语音照片到此为止，其余输入和回复重试继续执行访谈节点。"""
        self._session_manager.require_saved(session_id)
        config = graph_config(session_id)
        snapshot = self.graph.get_state(config)
        state = snapshot.values
        if state.get("interview_finished"):
            raise InterviewError("访谈已结束", 409)

        update: WorkflowState = {}
        voice_photo = False
        # text=None 是重试已保存的回复。语音传图时 text=""，仍需执行首次提交检查。
        if text is not None:
            messages = state.get("messages")
            if snapshot.next != ("interview",) or not messages or has_pending_input(state):
                raise InterviewError("本轮回复未完成，请先重试", 409)

            # 客户端声明本次是首传，实际是否还在等首图由服务端最后一条消息决定。
            waiting = is_photo_context(messages[-1])
            if first_turn and not waiting:
                raise InterviewError("首轮已处理，请刷新讲述记录", 409, session_id)

            text = text.strip()
            mode = self.sessions[session_id]["resume_mode"]
            if waiting:
                # 在写文件前检查。普通访谈中途加图仍允许只发一张照片。
                if photo is None:
                    raise InterviewError("请先发送照片", 409, session_id)
                if not first_turn:
                    raise InterviewError("请从照片入口发送第一张照片", 422, session_id)
                if mode == "text" and not text:
                    raise InterviewError("请写下想讲的内容，再发送照片", 422, session_id)
                if mode == "voice" and text:
                    raise InterviewError("语音开场只发送照片", 422, session_id)

            metadata: dict = {"media_ids": []}
            if photo is not None:
                user_id = state["user_id"]
                voice_photo = mode == "voice"
                media_id = self._media.upload(user_id, session_id, photo, voice=voice_photo)
                metadata["media_ids"] = [media_id]
                if voice_photo:
                    # 标记这张照片待 Seed 处理。接通后沿用原来的发图和预录触发音逻辑。
                    metadata["voice_photo_pending"] = True
                else:
                    # 按媒体编号准备图片，访谈节点会把图片和文字组装成一条消息。
                    update["image_urls"] = {
                        **state.get("image_urls", {}),
                        media_id: self._session_manager.load_photo_data_url(user_id, session_id, media_id),
                    }
            update["messages"] = [HumanMessage(
                id=next_message_id(messages), content=text, additional_kwargs=metadata,
            )]

        try:
            if update:
                self.graph.update_state(config, update, as_node="interview")
                state = self._session_manager.save(session_id)
                if voice_photo:
                    # 返回 voice_photo_saved，Web 收到确认后才接通语音。这里不调用千问。
                    return _build_session_response(session_id, state)
            # 图文首轮只执行一次访谈节点，不再单独提交文字。
            state = self.graph.invoke(None, config)
        except InterviewError:
            raise
        except ModelAccountUnavailableError as exc:
            raise _model_account_error(exc, session_id) from exc
        except Exception as exc:
            raise InterviewError("本轮回复失败，请重试", 502) from exc
        self._session_manager.save(session_id)
        return _build_session_response(session_id, state)


def _build_session_response(session_id: str, state: WorkflowState) -> dict:
    """根据当前状态构建响应；这里只描述进度，流程跳转仍由图控制。"""
    context = saved_interview_context(state.get("messages", []))
    if context is None:
        context = state.get("interview_context", {})
    topic = context.get("selected_topic")
    selected_topic = (
        {key: topic[key] for key in ("id", "chapter_id", "title", "description")}
        if isinstance(topic, dict)
        and all(type(topic.get(key)) is int and topic[key] > 0 for key in ("id", "chapter_id"))
        and all(isinstance(topic.get(key), str) for key in ("title", "description"))
        else None
    )
    if selected_topic is not None and isinstance(topic.get("chapter_title"), str):
        selected_topic["chapter_title"] = topic["chapter_title"]
    common = {
        "session_id": session_id, "selected_topic": selected_topic,
        "interview_scope": "global" if context.get("interview_scope") == "global" else "chapter" if selected_topic else None,
    }
    if state.get('target_story_id'):
        common['target_story_id'] = state['target_story_id']
    if state.get("archived_without_story"):
        return {**common, "status": "archived_without_story", "next_node": None}
    if state.get('revision_status') == 'conflict':
        return {**common, 'status': 'revision_conflict', 'next_node': 'writing'}
    # 读取会话和重新进入同一篇故事的补充时，都要识别已保存、尚未回复的图文。
    if not state.get("messages") or (not state.get("interview_finished") and has_pending_input(state)):
        return {**common, "status": "reply_pending", "next_node": "interview"}
    if (
        state.get("interview_finished")
        and state.get("story_id")
        and (is_global_interview(state) or (type(state.get("chapter_id")) is int and state["chapter_id"] > 0))
        and state.get("profile_processed", True)
        and state.get("life_event_processed", True)
        and isinstance(state.get("summary"), str) and state["summary"].strip()
    ):
        return {
            **common,
            "status": "completed",
            "next_node": None,
            "story_id": state["story_id"],
            "title": state["title"],
            "body": state["body"],
            "chapter_id": state.get("chapter_id"),
            **({"source_session_id": state["source_session_id"], "photo_layout": state["photo_layout"]}
               if state.get("photo_layout") else {}),
        }
    if state.get("interview_finished"):
        if "story_id" not in state or (state.get("chapter_id") is None and not is_global_interview(state)):
            next_node = "writing"
        elif not state.get("profile_processed", True) or not state.get("life_event_processed", True):
            next_node = "memory_update"
        else:
            next_node = "summary"
        return {
            **common,
            "status": "writing_pending",
            "next_node": next_node,
        }
    latest = state["messages"][-1]
    # 背景记录只在创建会话时写入。它仍是最后一条，说明还没收到首图。
    if is_photo_context(latest):
        return {**common, "status": "awaiting_photo", "next_node": None}
    if latest.additional_kwargs.get("voice_photo_pending"):
        return {
            **common, "status": "voice_photo_saved", "next_node": None,
            "message_id": latest.id, "media_id": latest.additional_kwargs["media_ids"][0],
        }
    if latest.additional_kwargs.get("seed_turn_status") == "interrupted":
        return {**common, "status": "interview_interrupted", "next_node": None}
    if "assistant_text" in state:
        assistant_message_id = next((
            message.id for message in reversed(state.get("messages", []))
            if isinstance(message, AIMessage) and message.content == state["assistant_text"]
        ), None)
        return {
            **common,
            "status": "interview_replied",
            "next_node": None,
            "assistant_text": state["assistant_text"],
            "assistant_message_id": assistant_message_id,
        }
    return {
        **common,
        "status": "awaiting_first_input",
        "next_node": None,
        "opening_text": state["opening_text"],
    }
