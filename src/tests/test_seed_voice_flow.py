"""通过正式 HTTP/WS 路由和访谈图验证语音收发与保存，全程离线。"""

import asyncio
import base64
from contextlib import asynccontextmanager, contextmanager
import json
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.api.interview.router import interview_error, router as interview_router
from src.api.voice import router as voice_router
from src.common.volcengine_seed import SeedDisconnected, SeedError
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
        self.on_tool_results = []
        self.tool_results = []
        self.on_trigger = []
        self.photo_inputs = []
        self.on_commit = []
        self.audio = []
        self.greetings = []
        self.commits = 0
        self.silences = 0
        self.connections = 0
        self.close_delay = 0

    @asynccontextmanager
    async def session(self, instructions, history, *, voice, with_image=False, tools=()):
        self.connections += 1
        self.tools = tools
        self.instructions = instructions
        self.history = history
        self.voice = voice
        self.with_image = with_image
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

    async def send_tool_results(self, results):
        self.tool_results.append(results)
        for message in self.on_tool_results:
            self.events.put_nowait(message)

    async def send_image(self, jpeg):
        self.photo_inputs.append(jpeg)

    async def send_photo_trigger(self):
        self.photo_inputs.append("trigger")
        for message in self.on_trigger:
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
    monkeypatch.setenv("VOLC_REALTIME_VOICE_FEMALE", " test-female-voice ")
    monkeypatch.setenv("VOLC_REALTIME_VOICE_MALE", " test-male-voice ")
    app = FastAPI()
    app.state.auth = Mock()
    app.state.auth.get_user.return_value = {"id": 1, "is_guest": False}
    app.state.basic_info = Mock()
    app.state.basic_info.get.return_value = {"gender": None}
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
        assert ws.receive_json() == event("ready", opening=True)
        greeting = receive_through(ws, "listening")
        assert any(isinstance(m, dict) and m.get("text") == voice.opening for m in greeting)
        assert [m for m in greeting if isinstance(m, bytes)] == [OPENING_AUDIO]
        assert voice.provider.greetings == [voice.opening]
        yield ws


def messages(voice):
    return [(m["role"], m["content"]) for m in voice.client.get(voice.path).json()["messages"]]


def upload_photo(voice):
    voice.flow.media.read_voice_frame.return_value = b"jpeg"
    result = voice.client.post(voice.path + "/photos", files={"photo": ("a.png", b"photo", "image/png")})
    assert result.status_code == 201 and voice.provider.connections == 0
    return result.json()["message_id"]


def test_photo_starts_one_reply_without_saving_or_displaying_the_trigger(voice):
    photo_id = upload_photo(voice)
    cue = "我发送了一张图片"
    reply = "这是您小时候住过的院子吗？"
    provider = voice.provider
    provider.on_trigger = [
        event(ASR + "started", item_id="photo"),
        event(ASR + "delta", item_id="photo", delta="我发送了"),
        event("response.created", question_id="photo"),
        event("response.output_audio.started", response_id="r1"),
        event("response.output_text.done", response_id="r1", text=reply),
        event("response.output_audio.delta", delta=base64.b64encode(SOUND).decode()),
        event(ASR + "completed", item_id="photo", transcript=cue),
        event("response.output_audio.done", response_id="r1"),
    ]
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready", photo=True, opening=True)
        assert provider.with_image and provider.photo_inputs == [b"jpeg", "trigger"]
        assert not provider.greetings and not provider.audio
        frames = receive_through(ws, "turn.saved")
        assert [m for m in frames if isinstance(m, bytes)] == [SOUND]
        assert [m["text"] for m in frames if isinstance(m, dict) and "text" in m] == [reply]
        row = next(iter(voice.flow.repository.rows.values()))
        assert row["context"][-1]["data"]["additional_kwargs"]["source_message_id"] == int(photo_id)
        assert messages(voice) == [("assistant", voice.opening), ("user", ""), ("assistant", reply)]

        # 真实用户即使说了同一句话，也应保留。
        provider.on_audio = [
            event(ASR + "completed", item_id="speech", transcript=cue),
            event("response.created", question_id="speech"),
            event("response.output_text.done", response_id="r2", text="您还记得当时的情景吗？"),
            event("response.output_audio.done", response_id="r2"),
        ]
        ws.send_bytes(MIC)
        assert receive_through(ws, "caption")[-1]["text"] == cue
        receive_through(ws, "turn.saved")
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert messages(voice)[-2] == ("user", cue)
    assert provider.commits == 0
    voice.flow.model.assert_not_called()


def test_disconnected_photo_trigger_is_not_replayed_on_reconnect(voice):
    upload_photo(voice)
    voice.provider.on_trigger = [event(ASR + "delta", item_id="photo", delta="我发送"),
                                 SeedError("语音服务连接已中断。")]
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json()["status"] == 502
    assert messages(voice) == [("assistant", voice.opening), ("user", "")]
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready")
        assert not voice.provider.with_image and voice.provider.photo_inputs == [b"jpeg", "trigger"]
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    voice.flow.model.assert_not_called()


def test_closing_tab_releases_voice_claim(voice):
    with voice.client.websocket_connect(voice.url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready", opening=True)
    assert voice.client.patch(voice.path + "/mode", json={"resume_mode": "voice"}).status_code == 200


def test_suspended_mini_program_without_disconnect_commits_tail_and_releases_claim(voice, monkeypatch):
    from importlib import import_module
    monkeypatch.setattr(import_module("src.api.voice.router"), "MINI_FRAME_IDLE_SECONDS", 0.1)
    voice.provider.on_audio = [
        event(ASR + "started", item_id="last"),
        event(ASR + "delta", item_id="last", delta="搬回"),
    ]
    voice.provider.on_commit = [
        event("input_audio_buffer.committed"),
        event(ASR + "completed", item_id="last", transcript="搬回了老家。"),
    ]
    with voice.client.websocket_connect(voice.url.replace("/voice/ws", "/voice/mini-ws"),
                                        headers={"Authorization": "Bearer " + "m" * 43}) as ws:
        ws.send_json(event("start"))
        receive_through(ws, "listening")
        ws.send_bytes(MIC)
        # WeChat is suspended while the native socket remains connected.
        assert receive_through(ws, "stopped")[-1] == {"type": "stopped", "reason": "frame_idle"}
        assert voice.client.patch(voice.path + "/mode", json={"resume_mode": "voice"}).status_code == 200
    assert voice.provider.commits == 1
    assert messages(voice)[-1] == ("user", "搬回了老家。")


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


@pytest.mark.parametrize(("gender", "expected_voice"), [
    ("male", "test-female-voice"),
    ("female", "test-male-voice"),
    (None, "test-female-voice"),
])
def test_call_selects_voice_from_member_gender(voice, gender, expected_voice):
    basic_info = voice.client.app.state.basic_info
    basic_info.get.return_value = {"gender": gender}
    with connected(voice) as ws:
        basic_info.get.assert_called_once_with(1)
        assert voice.provider.voice == expected_voice
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")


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
        assert ws.receive_json() == event("ready", opening=True)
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


def test_stop_after_new_pcm_waits_for_the_last_transcript(voice):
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


@pytest.mark.parametrize("tail_text", ["七下", None])
def test_previous_final_cannot_acknowledge_a_later_quiet_frame(voice, monkeypatch, tail_text):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.2)
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "started", item_id="previous"),
            event(ASR + "delta", item_id="previous", delta="我之前"),
        ]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        # While a quiet second utterance is in flight, the provider finishes
        # transcribing the FIRST utterance. Only its text has been confirmed.
        voice.provider.on_audio = [event(ASR + "completed", item_id="previous", transcript="我之前住在乡下。")]
        ws.send_bytes(b"\x01\x00" + bytes(638))
        receive_through(ws, "caption")
        voice.provider.on_commit = [event("input_audio_buffer.committed")]
        if tail_text:
            voice.provider.on_commit.extend([
                event(ASR + "started", item_id="quiet"),
                event(ASR + "completed", item_id="quiet", transcript=tail_text),
            ])
        ws.send_json(event("stop"))
        assert receive_through(ws, "stopped")[-1] == {"type": "stopped"}
    assert voice.provider.commits == 1
    saved = [message["data"]["content"] for message in next(iter(voice.flow.repository.rows.values()))["context"]
             if message["type"] == "human"]
    assert saved == (["我之前住在乡下。", tail_text] if tail_text else ["我之前住在乡下。"])


@pytest.mark.parametrize("reply_complete", [True, False])
def test_close_receipt_timeout_after_saved_transcript_returns_stopped(voice, monkeypatch, reply_complete):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.2)

    async def finish_without_receipt():
        pass

    monkeypatch.setattr(voice.provider, "finish", finish_without_receipt)
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="saved", transcript="我住在河边。"),
            event("response.created", question_id="saved"),
            event("response.output_text.done", response_id="r1", text="河边有什么？"),
        ]
        if reply_complete:
            voice.provider.on_audio.append(event("response.output_audio.done", response_id="r1"))
        ws.send_bytes(MIC)
        receive_through(ws, "turn.saved" if reply_complete else "caption")
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert messages(voice)[-2:] == [("user", "我住在河边。"), ("assistant", "河边有什么？")]


def test_save_failure_is_not_reported_as_stopped_or_tail_review(voice, monkeypatch):
    import psycopg

    repository = voice.flow.repository
    original_save = repository.save
    with connected(voice) as ws:
        # The cleanup pass can retry the write, but it must not hide the
        # original database error or offer the client a tail-review bypass.
        def fail_once(**kwargs):
            monkeypatch.setattr(repository, "save", original_save)
            raise psycopg.OperationalError("test")

        monkeypatch.setattr(repository, "save", fail_once)
        voice.provider.on_audio = [event(ASR + "completed", item_id="last", transcript="最后一句。")]
        ws.send_bytes(MIC)
        error = receive_through(ws, "error")[-1]
    assert error == {"type": "error", "status": 503, "code": "INTERVIEW_SAVE_PENDING", "message": "会话保存失败，请重试"}


@pytest.mark.parametrize(("permanent", "extra_tail"), [(False, False), (True, False), (False, True)])
def test_hangup_reports_the_result_of_retrying_a_final_transcript_write(voice, monkeypatch, permanent, extra_tail):
    import psycopg

    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.15)
    repository = voice.flow.repository
    original_save = repository.save
    with connected(voice) as ws:
        voice.provider.on_audio = [event(ASR + "delta", item_id="last", delta="我住在")]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        if extra_tail:
            voice.provider.on_audio = []
            ws.send_bytes(b"\x01\x00" + bytes(638))

        def fail_write(**kwargs):
            if not permanent:
                monkeypatch.setattr(repository, "save", original_save)
            raise psycopg.OperationalError("test")

        monkeypatch.setattr(repository, "save", fail_write)
        voice.provider.on_commit = [
            event("input_audio_buffer.committed"),
            event(ASR + "completed", item_id="last", transcript="我住在河边。"),
        ]
        ws.send_json(event("stop"))
        if permanent:
            error = receive_through(ws, "error")[-1]
            assert (error["status"], error["code"]) == (503, "INTERVIEW_SAVE_PENDING")
        else:
            assert receive_through(ws, "stopped")[-1] == {"type": "stopped"}
    saved = [m["data"]["content"] for m in next(iter(repository.rows.values()))["context"] if m["type"] == "human"]
    assert saved == ([] if permanent else ["我住在河边。"])


@pytest.mark.parametrize("mini_program", [False, True])
@pytest.mark.parametrize("outcome", ["timeout", "blank_final", "asr_failed", "disconnected"])
def test_stop_keeps_the_last_nonempty_asr_draft(voice, monkeypatch, mini_program, outcome):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.12)
    url = voice.url.replace("/voice/ws", "/voice/mini-ws") if mini_program else voice.url
    headers = {"Authorization": "Bearer " + "m" * 43} if mini_program else {"Origin": ORIGIN}
    with voice.client.websocket_connect(url, headers=headers) as ws:
        ws.send_json(event("start") if mini_program else event("start", token="test-member"))
        receive_through(ws, "listening")
        voice.provider.on_audio = [
            event(ASR + "started", item_id="last"),
            event(ASR + "delta", item_id="last", delta="七下"),
        ]
        ws.send_bytes(b"\x01\x00" + bytes(638))
        receive_through(ws, "caption")
        voice.provider.on_commit = [event("input_audio_buffer.committed"), event(ASR + "delta", item_id="last", delta=" ")]
        if outcome == "blank_final":
            voice.provider.on_commit.append(event(ASR + "completed", item_id="last", transcript=" "))
        elif outcome == "asr_failed":
            voice.provider.on_commit.append(event(ASR + "failed", item_id="last"))
        elif outcome == "disconnected":
            voice.provider.on_commit.append(SeedDisconnected("语音服务连接已中断。"))
        ws.send_json(event("stop"))
        assert receive_through(ws, "stopped")[-1] == {"type": "stopped"}
    assert voice.provider.commits == 1
    assert messages(voice) == [("assistant", voice.opening), ("user", "七下")]


def test_stop_keeps_older_draft_when_extra_audio_has_no_words(voice, monkeypatch):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.1)
    with connected(voice) as ws:
        voice.provider.on_audio = [event(ASR + "delta", item_id="old", delta="我后来")]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        voice.provider.on_audio = []
        ws.send_bytes(b"\x01\x00" + bytes(638))
        voice.provider.on_commit = [event("input_audio_buffer.committed")]
        ws.send_json(event("stop"))
        assert receive_through(ws, "stopped")[-1] == {"type": "stopped"}
    assert messages(voice)[-1] == ("user", "我后来")


def test_failed_tail_draft_write_remains_a_storage_error(voice, monkeypatch):
    import psycopg

    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.1)
    with connected(voice) as ws:
        voice.provider.on_audio = [event(ASR + "delta", item_id="last", delta="我后来")]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        monkeypatch.setattr(voice.flow.repository, "save", Mock(side_effect=psycopg.OperationalError("test")))
        voice.provider.on_commit = [event("input_audio_buffer.committed")]
        ws.send_json(event("stop"))
        error = receive_through(ws, "error")[-1]
    assert error == {"type": "error", "status": 503, "code": "INTERVIEW_SAVE_PENDING", "message": "会话保存失败，请重试"}


@pytest.mark.parametrize("outcome", ["closed", "timeout", "blank_final", "asr_failed"])
def test_stop_without_any_recognized_text_does_not_create_a_message(voice, monkeypatch, outcome):
    monkeypatch.setattr("src.service.voice.service.STOP_TIMEOUT", 0.2)
    with connected(voice) as ws:
        voice.provider.on_commit = [event("input_audio_buffer.committed")]
        if outcome == "closed":
            voice.provider.on_commit.append(event("session.closed"))
        elif outcome == "blank_final":
            voice.provider.on_commit.append(event(ASR + "completed", item_id="empty", transcript=" "))
        elif outcome == "asr_failed":
            voice.provider.on_commit.append(event(ASR + "failed", item_id="empty"))
        ws.send_bytes(MIC)
        ws.send_json(event("stop"))
        assert receive_through(ws, "stopped")[-1] == {"type": "stopped"}
        assert ws.receive()["type"] == "websocket.close"
    assert voice.provider.commits == 1
    assert messages(voice) == [("assistant", voice.opening)]


def test_invalid_provider_event_at_hangup_keeps_draft_and_reports_error(voice):
    with connected(voice) as ws:
        voice.provider.on_audio = [event(ASR + "delta", item_id="last", delta="七下")]
        ws.send_bytes(MIC)
        receive_through(ws, "caption")
        voice.provider.on_commit = [SeedError("语音服务返回了无效的消息。")]
        ws.send_json(event("stop"))
        assert receive_through(ws, "error")[-1] == {
            "type": "error", "status": 502, "message": "语音服务返回了无效的消息。"
        }
    assert messages(voice)[-1] == ("user", "七下")


def test_upstream_disconnect_preserves_both_final_transcripts_waiting_for_replies(voice):
    with connected(voice) as ws:
        voice.provider.on_audio = [
            event(ASR + "completed", item_id="a", transcript="我在乡下长大。"),
            event("response.created", question_id="a"),
            event(ASR + "completed", item_id="b", transcript="后来去了城里。"),
            SeedDisconnected("语音服务连接已中断。"),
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


def request_memory(voice, search):
    voice.client.app.state.seed_voice.memory_service = Mock(search_memory=search)
    item = {"name": "search_memory", "call_id": "a", "arguments": '{"query":"婚礼 借车"}'}
    voice.provider.on_audio = [
        event(ASR + "completed", item_id="q", transcript="结婚时谁借给我车？"),
        event("response.created", question_id="q"),
        event("response.function_call_arguments.done", response_id="r", items=[item, dict(item, call_id="b")]),
    ]


@pytest.mark.parametrize(("hit", "matches", "reply"), [
    ({"title": "婚礼", "chunk_text": "周师傅借过车。", "score": 0.88},
     [{"title": "婚礼", "content": "周师傅借过车。"}], "您说的是周师傅吗？"),
    (None, [], "您还记得当时有哪些人在场吗？"),
])
def test_voice_searches_once_for_current_user_and_saves_only_final_reply(voice, hit, matches, reply):
    search = Mock(return_value=hit)
    request_memory(voice, search)
    voice.provider.on_audio.append(voice.provider.on_audio[-1])  # 重复投递同一批调用。
    voice.provider.on_tool_results = [
        event("response.output_text.done", response_id="r", text=reply),
        event("response.output_audio.started", response_id="r"),
        event("response.output_audio.delta", delta=base64.b64encode(SOUND).decode()),
        event("response.output_audio.done", response_id="r"),
    ]
    with connected(voice) as ws:
        tool, = voice.provider.tools
        assert tool["type"] == "function" and tool["name"] == "search_memory"
        assert "search_memory" in voice.provider.instructions
        ws.send_bytes(MIC)
        frames = receive_through(ws, "turn.saved")
        assert "周师傅借过车。" not in str(frames)
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    search.assert_called_once_with(1, "婚礼 借车")
    assert voice.provider.tool_results == [{"a": {"matches": matches}, "b": {"matches": []}}]
    assert messages(voice) == [
        ("assistant", voice.opening), ("user", "结婚时谁借给我车？"), ("assistant", reply),
    ]


def test_voice_memory_timeout_does_not_block_next_turn(voice, monkeypatch):
    monkeypatch.setattr("src.service.voice.service.MEMORY_TIMEOUT", 0.05)
    release = Event()

    def search(user_id, query):
        release.wait(2)
        return {"title": "婚礼", "chunk_text": "周师傅借过车。"}

    voice.client.app.state.seed_voice.memory_service = Mock(search_memory=search)
    with connected(voice) as ws:
        for index in (1, 2):
            key = str(index)
            voice.provider.on_audio = [
                event(ASR + "completed", item_id=key, transcript="那辆车呢？"),
                event("response.created", question_id=key, response_id=key),
                event("response.function_call_arguments.done", items=[{
                    "call_id": key, "name": "search_memory", "arguments": '{"query":"借车"}',
                }]),
            ]
            voice.provider.on_tool_results = [
                event("response.output_text.done", response_id=key, text="能再说说吗？"),
                event("response.output_audio.done", response_id=key),
            ]
            ws.send_bytes(MIC)
            receive_through(ws, "turn.saved")
            release.set()
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert voice.provider.tool_results == [
        {"1": {"matches": []}}, {"2": {"matches": [{"title": "婚礼", "content": "周师傅借过车。"}]}},
    ]


def test_barge_in_drops_late_memory_result(voice):
    started, release = Event(), Event()

    def search(user_id, query):
        started.set()
        release.wait(2)
        return {"title": "婚礼", "chunk_text": "周师傅借过车。"}

    request_memory(voice, search)
    with connected(voice) as ws:
        ws.send_bytes(MIC)
        assert started.wait(1)
        voice.provider.on_audio = [
            event("response.canceled", question_id="q"),
            event(ASR + "completed", item_id="next", transcript="先讲讲别的吧。"),
        ]
        ws.send_bytes(MIC)
        receive_through(ws, "interrupt")
        release.set()
        receive_through(ws, "caption")
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")
    assert voice.provider.tool_results == []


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


def test_photo_entry_uses_recorded_trigger_before_any_microphone_audio(voice):
    # 从创建照片会话开始计数，避免漏掉普通首问误调千问。
    started = voice.client.post("/api/interviews", json={"entry_source": "photo", "resume_mode": "voice"})
    assert started.status_code == 201 and started.json()["status"] == "awaiting_photo"
    path = "/api/interviews/" + started.json()["session_id"]
    voice.flow.media.read_voice_frame.return_value = b"jpeg"
    form = {"files": {"photo": ("a.png", b"photo", "image/png")}, "data": {"first_turn": "true"}}
    result = voice.client.post(path + "/photos", **form)
    assert result.status_code == 201 and result.json()["status"] == "voice_photo_saved"
    # 重复首传不能把同一张照片当成新一轮输入。
    assert voice.client.post(path + "/photos", **form).status_code == 409
    voice.flow.media.upload.assert_called_once()
    assert voice.provider.connections == 0

    # 模拟 Seed 只在收到触发音后回复。浏览器只发 start，不发任何麦克风帧。
    question = "这棵树让您想起了什么？"
    voice.provider.on_trigger = [
        event(ASR + "completed", item_id="photo", transcript="我发送了一张图片"),
        event("response.created", question_id="photo"),
        event("response.output_audio.started", response_id="r1"),
        event("response.output_text.done", response_id="r1", text=question),
        event("response.output_audio.delta", delta=base64.b64encode(SOUND).decode()),
        event("response.output_audio.done", response_id="r1"),
    ]
    url = "wss://manji.example" + path + "/voice/ws"
    with voice.client.websocket_connect(url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        assert ws.receive_json() == event("ready", photo=True, opening=True)
        frames = receive_through(ws, "turn.saved")
        assert SOUND in frames
        assert [m["text"] for m in frames if isinstance(m, dict) and "text" in m] == [question]
        ws.send_json(event("stop"))
        receive_through(ws, "stopped")

    assert voice.provider.photo_inputs == [b"jpeg", "trigger"]
    assert not voice.provider.audio and not voice.provider.greetings
    photo, reply = voice.client.get(path).json()["messages"]
    assert photo["role"] == "user" and photo["content"] == "" and photo["image_ids"]
    assert reply["role"] == "assistant" and reply["content"] == question
    voice.flow.model.assert_not_called()


def test_voice_before_first_photo_never_connects_to_seed(voice):
    started = voice.client.post("/api/interviews", json={"entry_source": "photo", "resume_mode": "voice"})
    path = "/api/interviews/" + started.json()["session_id"]
    url = "wss://manji.example" + path + "/voice/ws"
    with voice.client.websocket_connect(url, headers={"Origin": ORIGIN}) as ws:
        ws.send_json(event("start", token="test-member"))
        error = ws.receive_json()
        assert error["type"] == "error" and error["status"] == 409
    assert voice.provider.connections == 0
    assert voice.client.get(path).json()["status"] == "awaiting_photo"
    voice.flow.model.assert_not_called()
