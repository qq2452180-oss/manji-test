"""在真实访谈图上验证实时语音的并发、快照和恢复，不连接模型或数据库。"""

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

import psycopg
import pytest

from src.langgraph.graph import build_graph
from src.service.interview import InterviewError, InterviewService
from src.service.interview.finishing import BackgroundInterviewFinisher
from src.service.media.errors import MediaStorageError
from src.tests.workflow_support import make_interview_flow


@pytest.fixture
def flow(monkeypatch):
    flow = make_interview_flow(monkeypatch)
    flow.sid = flow.service.start(1, "voice", topic_id=13)["session_id"]
    flow.model.reset_mock()
    return flow


def restored(flow):
    return InterviewService(build_graph(story_repository=flow.story_repository), flow.media,
                            flow.repository, story_repository=flow.story_repository, catalog=flow.catalog)


def test_context_and_idempotent_home_return_after_cold_restart(flow):
    service, sid = flow.service, flow.sid
    first = service.seed_voice_context(1, sid, {})
    assert first["opening"] == "想聊哪段往事？"
    assert first["opening_id"] == "1"
    assert "住过的地方" in first["instructions"]
    assert first["history"] == []
    assert first["opening"] in first["instructions"]
    assert "语音输出硬约束" in first["instructions"]
    assert first["instructions"].rstrip().endswith("不要展开。")
    service.save_seed_turn(1, sid, "call:turn", "我住过河边。", reply="河边都种些什么？")
    service.release_seed_voice(1, sid)
    request = {"resume_kind": "home_return", "resume_request_id": "home-1"}
    recap = service.seed_voice_context(1, sid, request)
    assert recap["opening_id"] == "4" and "河边都种些什么" in recap["opening"]
    cold = restored(flow)
    assert cold.seed_voice_context(1, sid, request) == recap
    cold.release_seed_voice(1, sid)
    for mode, opening in [
        ("pause_replay", recap["opening"]),
        ("pause_continue", "回来啦，我们接着聊。河边都种些什么？"),
    ]:
        context = cold.seed_voice_context(1, sid, {"resume_kind": mode, "resume_message_id": "4"})
        assert context["opening"] == opening
        cold.release_seed_voice(1, sid)
    with pytest.raises(InterviewError, match="恢复位置"):
        cold.seed_voice_context(1, sid, {"resume_kind": "pause_replay", "resume_message_id": "3"})
    assert len(cold.get_session(1, sid)["messages"]) == 4
    flow.model.assert_not_called()


def test_concurrent_turn_finals_and_interruption_keep_one_user_transcript(flow):
    service, sid = flow.service, flow.sid
    service.seed_voice_context(1, sid, {})
    assert service.save_seed_turn(1, sid, "q1", "小时候") == "pending"
    assert service.get_session(1, sid)["status"] == "voice_reply_in_progress"
    with pytest.raises(InterviewError, match="尚待回复"):
        service.save_seed_turn(1, sid, "q2", "后来")
    assert service.save_seed_turn(1, sid, "q1", "小时候", interrupted=True) == "interrupted"
    assert service.save_seed_turn(1, sid, "q1", "小时候", reply="迟到的旧回复") == "interrupted"
    assert service.get_session(1, sid)["status"] == "interview_interrupted"
    with ThreadPoolExecutor(2) as executor:
        commits = [executor.submit(service.save_seed_turn, 1, sid, "q2", "后来", reply="在哪儿？") for _ in range(2)]
        assert [call.result() for call in commits] == ["answered", "answered"]
    with pytest.raises(InterviewError, match="内容不一致"):
        service.save_seed_turn(1, sid, "q2", "不一样")
    with pytest.raises(InterviewError, match="回复内容不一致"):
        service.save_seed_turn(1, sid, "q2", "后来", reply="不同的回复")
    service.release_seed_voice(1, sid)
    cold = restored(flow)
    assert cold.get_session(1, sid)["messages"] == service.get_session(1, sid)["messages"]
    assert [(msg["id"], msg["content"]) for msg in cold.get_session(1, sid)["messages"]] == [
        ("1", "想聊哪段往事？"), ("2", "小时候"), ("3", "后来"), ("4", "在哪儿？"),
    ]
    assert cold.save_seed_turn(1, sid, "q2", "后来", reply="在哪儿？") == "answered"
    flow.model.assert_not_called()


def test_interruption_and_save_retry_on_missing_connection_do_not_invoke_qwen(flow):
    service, sid = flow.service, flow.sid
    service.seed_voice_context(1, sid, {})
    service.save_seed_turn(1, sid, "q1", "以前在河边玩。")
    cold = restored(flow)
    assert cold.get_session(1, sid)["status"] == "reply_pending"
    cold.retry(1, sid)
    assert cold.get_session(1, sid)["status"] == "interview_interrupted"
    assert cold.seed_voice_context(1, sid, {})["opening"] is None
    flow.repository.save.side_effect = psycopg.OperationalError("unavailable")
    with pytest.raises(InterviewError, match="保存失败"):
        cold.save_seed_turn(1, sid, "q2", "还游过泳。", reply="谁教的？")
    assert cold.get_session(1, sid)["save_pending"]
    flow.repository.save.side_effect = flow.repository._save
    assert cold.save_seed_turn(1, sid, "q2", "还游过泳。", reply="谁教的？") == "answered"
    cold.release_seed_voice(1, sid)
    assert len(restored(flow).get_session(1, sid)["messages"]) == 4
    flow.model.assert_not_called()
    assert cold.finish(1, sid)["story_id"]


def test_canceled_answer_can_be_organized_as_standalone_narration(flow):
    service, sid = flow.service, flow.sid
    service.seed_voice_context(1, sid, {})
    service.save_seed_turn(1, sid, "q1", "我是在南街长大的。", interrupted=True)
    service.release_seed_voice(1, sid)
    cold = restored(flow)
    assert cold.finish(1, sid)["story_id"]
    assert "我是在南街长大的。" in str(flow.writer.call_args)
    flow.model.assert_not_called()


def test_retrying_failed_home_opening_does_not_append_another_message(flow):
    service, sid = flow.service, flow.sid
    start = {"resume_kind": "home_return", "resume_request_id": "retry"}
    flow.repository.save.side_effect = psycopg.OperationalError("store unavailable")
    with pytest.raises(InterviewError, match="保存失败"):
        service.seed_voice_context(1, sid, start)
    assert not service.get_session(1, sid).get("voice_active")
    flow.repository.save.side_effect = flow.repository._save
    context = service.seed_voice_context(1, sid, start)
    assert context["opening_id"] == "2"
    assert len(restored(flow).get_session(1, sid)["messages"]) == 2
    flow.model.assert_not_called()


def test_active_voice_excludes_other_writers_but_leaves_history_readable(flow):
    service, sid = flow.service, flow.sid
    with pytest.raises(InterviewError) as foreign:
        service.seed_voice_context(2, sid, {})
    assert foreign.value.status_code == 404
    def connect():
        try:
            return service.seed_voice_context(1, sid, {})["opening_id"]
        except InterviewError as exc:
            return exc.status_code
    with ThreadPoolExecutor(2) as executor:
        calls = [executor.submit(connect) for _ in range(2)]
        assert {call.result() for call in calls} == {"1", 409}
    assert service.get_session(1, sid)["voice_active"] is True
    finisher = BackgroundInterviewFinisher(service)
    try:
        for action in [
            lambda: service.submit_text(1, sid, "另一标签页"), lambda: service.finish(1, sid),
            lambda: service.update_mode(1, sid, "text"), lambda: service.retry(1, sid),
            lambda: service.resume(1, sid), lambda: finisher.submit(1, sid),
            lambda: service.upload_photo(1, sid, BytesIO()), lambda: service.require_voice_ready(1, sid),
            lambda: service.submit_voice(1, sid, "腾讯转写"),
        ]:
            with pytest.raises(InterviewError) as error:
                action()
            assert error.value.status_code == 409
    finally:
        finisher.close()
    service.release_seed_voice(1, sid)
    service.update_mode(1, sid, "text")
    flow.model.assert_not_called()


def test_text_mode_photo_reply_available_in_seed_history_when_resuming(flow):
    service, sid = flow.service, flow.sid
    service.update_mode(1, sid, "text")
    service.upload_photo(1, sid, BytesIO(b"image"))
    flow.model.assert_called_once()
    service.update_mode(1, sid, "voice")
    flow.model.reset_mock()
    context = service.seed_voice_context(1, sid, {"resume_kind": "pause_continue", "resume_message_id": "3"})
    assert context["opening"] == "回来啦，我们接着聊。后来呢？"
    assert context["history"][-2:] == [
        {"role": "user", "text": "（已上传照片）"}, {"role": "assistant", "text": "后来呢？"},
    ]
    flow.model.assert_not_called()


def test_pause_continue_cue_only_for_a_statement(flow):
    service, sid = flow.service, flow.sid
    service.save_seed_turn(1, sid, "q1", "我住过河边。", reply="我明白了。")
    service.release_seed_voice(1, sid)
    context = service.seed_voice_context(
        1, sid, {"resume_kind": "pause_continue", "resume_message_id": "3"},
    )
    assert context["opening"] == "回来啦，我们接着聊。"
    assert len(service.get_session(1, sid)["messages"]) == 3


@pytest.mark.parametrize("reply", ["这张照片是在哪里拍的？", None])
def test_voice_photo_finishes_once_and_never_becomes_an_asr_turn(flow, reply):
    service, sid = flow.service, flow.sid
    flow.media.read_voice_frame.return_value = b"prepared jpeg"
    saved = service.upload_photo(1, sid, BytesIO(b"photo"))
    mid = saved["message_id"]
    ctx = service.seed_voice_context(1, sid, {"resume_kind": "pause_replay", "resume_message_id": "1"})
    assert ctx["photo"] == {"message_id": mid, "jpeg": b"prepared jpeg"}
    assert ctx["opening"] is None and ctx["opening_id"] is None and ctx["history"] == []
    with ThreadPoolExecutor(2) as executor:
        commits = [executor.submit(service.finish_voice_photo, 1, sid, mid, reply) for _ in range(2)]
        for commit in commits:
            commit.result()
    service.finish_voice_photo(1, sid, mid, None if reply else "迟到的回复")
    service.release_seed_voice(1, sid)
    rows = flow.repository.rows[int(sid)]["context"]
    photo = rows[1]["data"]
    assert photo["content"] == ""
    assert photo["additional_kwargs"]["media_ids"] == [saved["media_id"]]
    assert photo["additional_kwargs"]["voice_photo_pending"] is False
    assert photo["additional_kwargs"]["seed_turn_status"] == ("answered" if reply else "interrupted")
    assert len(rows) == (3 if reply else 2)
    if reply:
        assert rows[-1]["data"]["additional_kwargs"]["source_message_id"] == int(mid)
        assert rows[-1]["data"]["content"] == reply
    cold = restored(flow)
    after = cold.seed_voice_context(1, sid, {})
    assert "photo" not in after
    assert after["history"] == ([{"role": "assistant", "text": reply}] if reply else [])
    cold.save_seed_turn(1, sid, "real-1", "这是小时候的家。", reply="你还记得院子里的什么？")
    cold.release_seed_voice(1, sid)
    assert cold.finish(1, sid)["story_id"]
    assert "这是小时候的家。" in str(flow.writer.call_args)
    assert "我发送了一张图片" not in str(flow.writer.call_args)
    flow.media.read_voice_frame.assert_called_once()
    flow.media.read.assert_not_called()
    flow.model.assert_not_called()


def test_voice_photo_read_failure_does_not_start_call_or_consume_photo(flow):
    service, sid = flow.service, flow.sid
    saved = service.upload_photo(1, sid, BytesIO(b"photo"))
    flow.media.read_voice_frame.side_effect = [MediaStorageError("missing frame"), b"jpeg"]
    with pytest.raises(InterviewError, match="无法读取讲述照片"):
        service.seed_voice_context(1, sid, {})
    session = service.get_session(1, sid)
    assert session["status"] == "voice_photo_saved" and not session.get("voice_active")
    assert service.seed_voice_context(1, sid, {})["photo"] == {
        "message_id": saved["message_id"], "jpeg": b"jpeg",
    }
    flow.model.assert_not_called()


def test_voice_photo_only_latest_is_selected_and_failed_save_can_be_retried(flow):
    service, sid = flow.service, flow.sid
    flow.media.upload.side_effect = [17, 18]
    first = service.upload_photo(1, sid, BytesIO(b"one"))
    second = service.upload_photo(1, sid, BytesIO(b"two"))
    ctx = service.seed_voice_context(1, sid, {})
    assert ctx["photo"]["message_id"] == second["message_id"]
    flow.media.read_voice_frame.assert_called_once_with(1, sid, 18)
    with pytest.raises(InterviewError, match="不匹配"):
        service.finish_voice_photo(1, sid, first["message_id"], "误回前一张")
    flow.repository.save.side_effect = psycopg.OperationalError("storage unavailable")
    with pytest.raises(InterviewError, match="保存失败"):
        service.finish_voice_photo(1, sid, second["message_id"], "这是在哪里？")
    flow.repository.save.side_effect = flow.repository._save
    service.finish_voice_photo(1, sid, second["message_id"], None)
    service.release_seed_voice(1, sid)
    cold = restored(flow)
    assert [m["content"] for m in cold.get_session(1, sid)["messages"]][1:] == ["", "", "这是在哪里？"]
    assert "photo" not in cold.seed_voice_context(1, sid, {})
    flow.model.assert_not_called()
