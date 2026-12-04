"""通过正式 HTTP/WS 路由和访谈图验证语音收发与保存，全程离线。"""

import asyncio
import base64
from contextlib import asynccontextmanager, contextmanager
import json
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.api.interview.router import interview_error, router as interview_router
from src.api.voice import router as voice_router
from src.common.volcengine_seed import SeedError
from src.service.interview import InterviewError
from src.service.voice import SeedVoiceService
from src.tests.workflow_support import make_interview_flow

ASR = "conversation.item.input_audio_transcription."
ORIGIN = "https://manji.example"
MIC = b"\x01\x00" * 320
SOUND = b"\x03\x00" * 480
OPENING_AUDIO = b"\x05\x00" * 480


def event(kind, **fields):
    return {"type": kind, **fields}


class QueueProvider:
    dialog_id = "test-dialog"

    def __init__(self):
        self.events = asyncio.Queue()
        opening_audio_ids = {"question_id": "opening-audio", "response_id": "opening-r"}
        self.on_greet = [
            event("response.created", question_id="opening-control"),
            event("response.output_audio.started", **opening_audio_ids),
            event("response.output_audio.delta", delta=base64.b64encode(OPENING_AUDIO).decode()),
            event("response.output_audio.done", **opening_audio_ids),
        ]
        self.on_audio = []
        self.on_commit = []
        self.audio = []
        self.greetings = []
        self.commits = 0
        self.silences = 0
        self.connections = 0
        self.close_delay = 0

    @asynccontextmanager
    async def session(self, instructions, history):
        self.connections += 1
        self.history = history
        try:
            yield self
        finally:
            await asyncio.sleep(self.close_delay)

    async def recv(self):
        try:
            message = await asyncio.wait_for(self.events.get(), timeout=3)
        except TimeoutError:
            raise SeedError("测试期望的语音事件未到达") from None
        if isinstance(message, SeedError):
            raise message
        return message

    async def greet(self, text):
        self.greetings.append(text)
        for message in self.on_greet:
            self.events.put_nowait(message)

    async def send_audio(self, pcm):
        self.audio.append(pcm)
        for message in self.on_audio:
            self.events.put_nowait(message)

    async def commit_audio(self):
        self.commits += 1
        for message in self.on_commit:
            # Sending commit returns before the next packet from the server.
            asyncio.get_running_loop().call_soon(self.events.put_nowait, message)

    async def send_silence(self):
        self.silences += 1

    async def finish(self):
        self.events.put_nowait(event("session.closed"))


@pytest.fixture
def voice(monkeypatch):
    flow = make_interview_flow(monkeypatch)
    app = FastAPI()
    app.state.auth = Mock()
    app.state.auth.get_user.return_value = {"id": 1, "is_guest": False}
    app.state.interview = flow.service
    provider = QueueProvider()
    app.state.seed_voice = SeedVoiceService(provider, flow.service)
    app.include_router(interview_router)
    app.include_router(voice_router)
    app.add_exception_handler(InterviewError, interview_error)
    with TestClient(app, base_url=ORIGIN, headers={"Authorization": "Bearer test-member"}) as client:
        started = client.post("/api/interviews", json={"resume_mode": "voice"})
        assert started.status_code == 201
        session_id = started.json()["session_id"]
        path = "/api/interviews/" + session_id
        opening = client.get(path).json()["messages"][0]["content"]
        flow.model.reset_mock()
        yield SimpleNamespace(client=client, provider=provider, flow=flow, path=path, opening=opening,
                              url="wss://manji.example" + path + "/voice/ws")


def receive_through(ws, kind):
    frames = []
    while True:
        frame = ws.receive()
        assert frame["type"] == "websocket.send", frames
        if "bytes" in frame:
            frames.append(frame["bytes"])
            continue
        message = json.loads(frame["text"])
        frames.append(message)
        if message["type"] == kind:
            return frames
        assert message["type"] not in {"error", "stopped"}, frames


@contextmanager
def connected(voice):
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready")
        greeting = receive_through(ws, "listening")
        assert any(isinstance(m, dict) and m.get("text") == voice.opening for m in greeting)
        assert [m for m in greeting if isinstance(m, bytes)] == [OPENING_AUDIO]
        assert voice.provider.greetings == [voice.opening]
        yield ws


def messages(voice):
    return [(m["role"], m["content"]) for m in voice.client.get(voice.path).json()["messages"]]


def test_closing_tab_releases_voice_claim(voice):
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready")
    assert voice.client.patch(voice.path + "/mode", json={"resume_mode": "voice"}).status_code == 200


def test_one_voice_turn_is_played_and_persisted_once(voice):
    voice.provider.close_delay = 0.2
    with connected(voice) as ws:
        assert messages(voice) == [("assistant", voice.opening)]
        with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as duplicate:
            duplicate.send_json(event("start", token="test-member"))
            assert duplicate.receive_json()["status"] == 409
        assert voice.provider.connections == 1

        heard = event(ASR + "completed", item_id="question-1", transcript="我住在河边。")
        reply = event("response.output_text.done", response_id="reply-1", text="河边是什么样子？")
        voice.provider.on_audio = [
            event(ASR + "started", item_id="question-1"),
            event(ASR + "delta", item_id="question-1", delta="我住在"),
            event("response.created", question_id="question-1"),
            heard, heard,
            event("response.output_text.delta", response_id="reply-1", delta="河边"),
            event("response.output_text.delta", response_id="reply-1", delta="是什么样子"),
            reply, reply,
            event("response.output_audio.started", response_id="reply-1"),
            event("response.output_audio.delta", response_id="reply-1", delta=base64.b64encode(SOUND).decode()),
            event("response.output_audio.done", response_id="reply-1"),
        ]
        ws.send_bytes(MIC)
        frames = receive_through(ws, "turn.saved")
        assert voice.provider.audio == [MIC]
        assert [m for m in frames if isinstance(m, bytes)] == [SOUND]
        captions = [m for m in frames if isinstance(m, dict) and m.get("role") == "assistant"]
        assert [m["text"] for m in captions] == [reply["text"]]
        assert len({m["turn_id"] for m in captions}) == 1
        expected = [("assistant", voice.opening), ("user", heard["transcript"]), ("assistant", reply["text"])]
        assert messages(voice) == expected
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
        resumed = voice.client.patch(voice.path + "/mode", json={"resume_mode": "voice"})
        assert resumed.status_code == 200
    assert messages(voice) == expected
    persisted = next(iter(voice.flow.repository.rows.values()))["context"]
    assert [m["data"]["content"] for m in persisted] == [text for _, text in expected]
    voice.flow.model.assert_not_called()


def test_stop_after_only_the_opening(voice):
    with connected(voice) as ws:
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert messages(voice) == [("assistant", voice.opening)]


@pytest.mark.parametrize("cancel_opening", [True, False])
def test_late_opening_audio_does_not_interrupt_first_reply(voice, cancel_opening):
    late_done = voice.provider.on_greet.pop()
    cancel = [event("response.canceled", question_id="opening-control")] if cancel_opening else []
    reply_ids = {"question_id": "user-1", "response_id": "reply-1"}
    voice.provider.on_audio = [
        event("response.created", question_id="user-1"),
        *cancel,
        event(ASR + "completed", item_id="user-1", transcript="我住在河边。"),
        event("response.output_audio.delta", delta=base64.b64encode(MIC).decode()),
        event("response.output_text.done", text="河边是什么样子？", **reply_ids),
        event("response.output_audio.started", **reply_ids),
        late_done,
        event("response.output_audio.delta", delta=base64.b64encode(SOUND).decode()),
        event("response.output_audio.done", **reply_ids),
    ]
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready")
        ws.send_bytes(MIC)
        frames = receive_through(ws, "turn.saved")
        assert [m for m in frames if isinstance(m, bytes)] == [OPENING_AUDIO, SOUND]
        signals = [m["type"] for m in frames if isinstance(m, dict)]
        assert signals.count("interrupt") == int(cancel_opening)
        assert signals.count("listening") == 1
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert messages(voice) == [
        ("assistant", voice.opening), ("user", "我住在河边。"), ("assistant", "河边是什么样子？"),
    ]


def test_stop_commits_pending_speech_and_saves_the_final_transcript(voice):
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "started", item_id="last"),
            event(ASR + "delta", item_id="last", delta="我后来"),
        ]
        ws.send_bytes(MIC)
        assert receive_through(ws, "caption")[-1]["text"] == "我后来"
        voice.provider.on_commit = [
            event("input_audio_buffer.committed"),
            event(ASR + "completed", item_id="last", transcript="我后来回了老家。"),
        ]
        ws.send_json(event("stop"))
        frames = receive_through(ws, "stopped")
        assert any(m["type"] == "turn.saved" for m in frames)
    assert voice.provider.commits == 1
    assert messages(voice) == [("assistant", voice.opening), ("user", "我后来回了老家。")]
    voice.flow.model.assert_not_called()


def test_stop_after_new_pcm_waits_for_the_current_commit_acknowledgement(voice):
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="first", transcript="我住在河边。"),
            event("response.created", question_id="first"),
            event("response.output_text.done", response_id="first-reply", text="后来呢？"),
            event("response.output_audio.done", response_id="first-reply"),
        ]
        ws.send_bytes(MIC)
        receive_through(ws, "turn.saved")
        # 页面紧接着挂断，最后一帧 PCM 已上传，供应商尚未报告识别开始。
        voice.provider.on_audio = []
        voice.provider.on_commit = [
            event("input_audio_buffer.committed"),
            event(ASR + "started", item_id="last"),
            event(ASR + "completed", item_id="last", transcript="后来搬到了城里。"),
            event("response.created", question_id="last"),
            event("response.output_text.done", response_id="last-reply", text="当时住在哪儿？"),
            event("response.output_audio.started", response_id="last-reply"),
            event("response.output_audio.delta", delta=base64.b64encode(SOUND).decode()),
            event("response.output_audio.done"),
        ]
        ws.send_bytes(MIC)
        ws.send_json(event("stop"))
        frames = receive_through(ws, "stopped")
        assert [m["type"] for m in frames] == ["turn.saved", "stopped"]
    assert voice.provider.commits == 1
    assert messages(voice)[-2:] == [("user", "后来搬到了城里。"), ("assistant", "当时住在哪儿？")]


def test_stop_timeout_keeps_the_last_asr_draft(voice, monkeypatch):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.2)
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "started", item_id="last"),
            event(ASR + "delta", item_id="last", delta="我后来回了老家。"),
        ]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        voice.provider.on_commit = [event("input_audio_buffer.committed")]
        ws.send_json(event("stop"))
        frames = receive_through(ws, "stopped")
        assert all(m["type"] != "error" for m in frames)
    assert voice.provider.commits == 1
    assert messages(voice) == [("assistant", voice.opening), ("user", "我后来回了老家。")]


@pytest.mark.parametrize(("closed", "expected_status"), [(True, 502), (False, 503)])
def test_commit_receipt_without_final_asr_cannot_acknowledge_a_stop(voice, monkeypatch, closed, expected_status):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.2)
    with connected(voice) as ws:
        voice.provider.on_commit = [event("input_audio_buffer.committed")]
        if closed:
            voice.provider.on_commit.append(event("session.closed"))
        ws.send_bytes(MIC)
        ws.send_json(event("stop"))
        assert receive_through(ws, "error")[-1]["status"] == expected_status
        assert ws.receive()["type"] == "websocket.close"
    assert voice.provider.commits == 1
    assert messages(voice) == [("assistant", voice.opening)]


def test_upstream_disconnect_preserves_both_final_transcripts_waiting_for_replies(voice):
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="a", transcript="我在乡下长大。"),
            event("response.created", question_id="a"),
            event(ASR + "completed", item_id="b", transcript="后来去了城里。"),
            SeedError("语音服务连接已中断。"),
        ]
        ws.send_bytes(MIC)
        assert receive_through(ws, "error")[-1]["status"] == 502
        assert ws.receive()["type"] == "websocket.close"
    assert messages(voice) == [("assistant", voice.opening), ("user", "我在乡下长大。"), ("user", "后来去了城里。")]
    persisted = next(iter(voice.flow.repository.rows.values()))["context"]
    assert [m["data"]["content"] for m in persisted][-2:] == ["我在乡下长大。", "后来去了城里。"]


def test_next_response_arrives_before_its_asr_and_late_previous_events_keep_their_turn(voice):
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="q1", transcript="小时候在乡下。"),
            event("response.created", question_id="q1"),
            event("response.output_audio.started", response_id="r1"),
            event("response.created", question_id="q2"),
            event("response.output_audio.delta", response_id="r1", delta=base64.b64encode(MIC).decode()),
            event("response.output_text.done", response_id="r1", text="乡下是什么样的？"),
            event("response.output_audio.done", response_id="r1"),
            event(ASR + "completed", item_id="q2", transcript="后来进城了。"),
            event("response.output_audio.started", response_id="r2"),
            event("response.output_text.done", response_id="r2", text="进城后住在哪里？"),
            event("response.output_audio.delta", response_id="r2", delta=base64.b64encode(SOUND).decode()),
            event("response.output_audio.done", response_id="r2"),
        ]
        ws.send_bytes(MIC)
        first = receive_through(ws, "turn.saved")
        second = receive_through(ws, "turn.saved")
        assert first[-1]["turn_id"] != second[-1]["turn_id"]
        assert [m for m in first + second if isinstance(m, bytes)] == [SOUND]
        captions = [m["text"] for m in first + second if isinstance(m, dict) and m.get("role") == "assistant"]
        assert captions == ["进城后住在哪里？"]
        assert messages(voice) == [
            ("assistant", voice.opening), ("user", "小时候在乡下。"), ("assistant", "乡下是什么样的？"),
            ("user", "后来进城了。"), ("assistant", "进城后住在哪里？"),
        ]
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")


def test_barge_in_drops_old_audio_while_the_next_reply_plays(voice):
    stale = b"\x07\x00" * 480
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="a", transcript="当时我在读书。"),
            event("response.created", question_id="a"),
            event("response.output_text.done", response_id="r1", text="请说说当时的学校。"),
            event("response.output_audio.started", response_id="r1"),
            event("response.done", response={"usage": {"total_tokens": 60}}),
            event("response.canceled", question_id="a"),
        ]
        ws.send_bytes(MIC)
        first = receive_through(ws, "interrupt")
        assert all(m["type"] != "listening" for m in first)
        receive_through(ws, "turn.saved")
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="b", transcript="我想先说说老师。"),
            event("response.created", question_id="b"),
            event("response.output_audio.delta", response_id="r1", delta=base64.b64encode(stale).decode()),
            event("response.output_text.done", response_id="r2", text="您记得哪位老师？"),
            event("response.output_audio.started", response_id="r2"),
            event("response.output_audio.delta", response_id="r2", delta=base64.b64encode(SOUND).decode()),
            event("response.output_audio.done", response_id="r2"),
        ]
        ws.send_bytes(MIC)
        frames = receive_through(ws, "turn.saved")
        assert [m for m in frames if isinstance(m, bytes)] == [SOUND]
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert messages(voice) == [
        ("assistant", voice.opening), ("user", "当时我在读书。"),
        ("user", "我想先说说老师。"), ("assistant", "您记得哪位老师？"),
    ]


def test_stop_while_reply_audio_is_playing_saves_the_answer(voice):
    with connected(voice) as ws:
        heard = event(ASR + "completed", item_id="q1", transcript="我住在河边。")
        voice.provider.on_audio = [
            event(ASR + "started", item_id="q1"),
            heard,
            event("response.created", question_id="q1"),
            event("response.output_text.done", response_id="r1", text="河边是什么样子？"),
            event("response.output_audio.started", response_id="r1"),
            event("response.output_audio.delta", response_id="r1", delta=base64.b64encode(SOUND).decode()),
            # 故意不发 output_audio.done：模拟播到一半暂停。
        ]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        ws.send_json(event("stop"))
        frames = receive_through(ws, "stopped")
        assert any(m["type"] == "turn.saved" for m in frames)
    assert messages(voice) == [
        ("assistant", voice.opening), ("user", "我住在河边。"), ("assistant", "河边是什么样子？"),
    ]


def test_unmatched_canceled_does_not_create_a_pending_turn():
    from src.service.voice.turns import Turns

    turns = Turns("dialog", "opening")
    assert turns.response({"type": "response.canceled", "question_id": "ghost"}) is None
    assert not turns.pending
