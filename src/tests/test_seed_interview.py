"""在真实访谈图上验证实时语音的并发、快照和恢复，不连接模型或数据库。"""

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

import psycopg
import pytest

from src.langgraph.graph import build_graph
from src.service.interview import InterviewError, InterviewService
from src.service.interview.finishing import BackgroundInterviewFinisher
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


def test_photo_reply_available_in_seed_history_when_resuming(flow):
    service, sid = flow.service, flow.sid
    service.upload_photo(1, sid, BytesIO(b"image"))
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
