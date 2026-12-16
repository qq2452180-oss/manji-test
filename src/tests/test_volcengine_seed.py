import asyncio
import base64
import hashlib
import json
from unittest.mock import AsyncMock

import pytest

from src.common.volcengine_seed import SeedError, SeedRealtimeProvider, client


CREATED = {"type": "session.created", "session": {"id": "upstream-dialog"}}


def fake_upstream(monkeypatch, *events):
    socket = AsyncMock()
    socket.recv.side_effect = [
        json.dumps(event) if isinstance(event, (dict, list)) else event for event in events
    ]
    monkeypatch.setattr(client, "connect", AsyncMock(return_value=socket))
    return socket


def sent_frames(socket):
    return [json.loads(call.args[0]) for call in socket.send.await_args_list]


def test_seed_from_env(monkeypatch):
    monkeypatch.delenv("VOLC_REALTIME_VOICE_FEMALE", raising=False)
    monkeypatch.delenv("VOLC_REALTIME_VOICE", raising=False)
    monkeypatch.setenv("VOLC_API_KEY", " ")
    assert SeedRealtimeProvider.from_env() is None
    monkeypatch.setenv("VOLC_API_KEY", " test-key ")
    provider = SeedRealtimeProvider.from_env()
    assert provider.api_key == "test-key"
    assert "test-key" not in repr(provider)
    assert provider.voice == "zh_female_xiaohe_jupiter_bigtts"
    monkeypatch.setenv("VOLC_REALTIME_VOICE", "  ")
    assert SeedRealtimeProvider.from_env().voice == provider.voice
    monkeypatch.setenv("VOLC_REALTIME_VOICE", "legacy-voice")
    assert SeedRealtimeProvider.from_env().voice == "legacy-voice"


@pytest.mark.parametrize(("call_voice", "expected_voice"), [
    (None, "custom-voice"),
    ("per-call-voice", "per-call-voice"),
])
def test_session_stream_and_close_with_pending_transcript(monkeypatch, call_voice, expected_voice):
    final = {"type": "conversation.item.input_audio_transcription.completed", "transcript": "还有一句。"}
    closed = {"type": "session.closed"}
    socket = fake_upstream(monkeypatch, CREATED, final, closed)
    monkeypatch.setenv("VOLC_API_KEY", "test-key")
    monkeypatch.setenv("VOLC_REALTIME_VOICE", "legacy-voice")
    monkeypatch.setenv("VOLC_REALTIME_VOICE_FEMALE", " custom-voice ")
    provider = SeedRealtimeProvider.from_env()
    history = [{"role": "user", "text": "小时候"}, {"role": "assistant", "text": "在哪里？"}]
    pcm = bytes(range(32)) * 20

    async def exchange():
        async with provider.session("访谈", history, voice=call_voice) as seed:
            assert seed.dialog_id == "upstream-dialog"
            await seed.greet("你好")
            await seed.send_audio(pcm)
            await seed.commit_audio()
            await seed.finish()
            assert await seed.recv() == final
            assert await seed.recv() == closed

    asyncio.run(exchange())
    args, kwargs = client.connect.await_args
    assert args == ("wss://openspeech.bytedance.com/api/v3/realtime",)
    assert kwargs["additional_headers"] == {"X-Api-Key": "test-key"}
    frames = sent_frames(socket)
    assert [frame["type"] for frame in frames] == [
        "session.create", "speech_text_buffer.commit", "input_audio_buffer.append",
        "input_audio_buffer.commit", "session.close",
    ]
    assert len({frame["event_id"] for frame in frames}) == len(frames)
    assert frames[0]["session"] == {
        "model": "1.3.0.0",
        "instructions": "访谈",
        "audio": {
            "input": {"format": {"type": "pcm", "rate": 16000}},
            "output": {"format": {"type": "pcm_s16le", "rate": 24000}, "voice": expected_voice},
        },
    }
    assert frames[0]["extension"] == {"dialog": {"dialog_context": history}}
    assert frames[1]["text"] == "你好"
    assert base64.b64decode(frames[2]["audio"]) == pcm
    socket.close.assert_awaited_once()


def test_session_registers_tool_and_replies_by_call_id(monkeypatch):
    socket = fake_upstream(monkeypatch, CREATED)
    tools = [{"type": "function", "name": "search_memory"}]
    results = {"a": {"matches": [{"title": "婚礼", "content": "借过车。"}]}, "b": {"matches": []}}

    async def exchange():
        async with SeedRealtimeProvider("test-key").session("访谈", [], tools=tools) as seed:
            await seed.send_tool_results(results)

    asyncio.run(exchange())
    create, reply, _ = sent_frames(socket)
    assert create["session"]["tools"] == tools
    assert reply["type"] == "conversation.item.create"
    assert [item["call_id"] for item in reply["items"]] == ["a", "b"]
    for item in reply["items"]:
        assert item["type"] == "message" and item["role"] == "tool"
        content, = item["content"]
        assert content["type"] == "input_text" and json.loads(content["text"]) == results[item["call_id"]]


@pytest.mark.parametrize("history", [[], [{"role": "user", "text": "以前的家。"}]])
def test_image_session_adds_video_and_sends_one_jpeg(monkeypatch, history):
    socket = fake_upstream(monkeypatch, CREATED)
    jpeg = b"\xff\xd8photo\xff\xd9"

    async def exchange():
        async with SeedRealtimeProvider("test-key").session("访谈", history, with_image=True) as seed:
            await seed.send_image(jpeg)

    asyncio.run(exchange())
    create, image, close = sent_frames(socket)
    extension = {"video": {"frame_format": "JPEG", "frame_rate": 2}}
    if history:
        extension["dialog"] = {"dialog_context": history}
    assert create["extension"] == extension
    assert image["type"] == "input_image_buffer.append" and image["frame_id"] == "frame_1"
    assert base64.b64decode(image["image"], validate=True) == jpeg
    assert close["type"] == "session.close"


def test_photo_trigger_paces_the_original_recording_after_five_silent_frames(monkeypatch):
    socket = fake_upstream(monkeypatch)
    now = 0.0
    sent_at = []

    async def send(_frame):
        nonlocal now
        sent_at.append(now)
        now += 0.003  # 发送耗时应计入 20 ms 帧间隔。

    async def sleep(delay):
        nonlocal now
        now += delay

    monkeypatch.setattr(client, "monotonic", lambda: now)
    monkeypatch.setattr(client.asyncio, "sleep", sleep)
    socket.send.side_effect = send
    asyncio.run(client.SeedSession(socket).send_photo_trigger())

    frames = sent_frames(socket)
    assert len(frames) == 86 and all(frame["type"] == "input_audio_buffer.append" for frame in frames)
    pcm = [base64.b64decode(frame["audio"], validate=True) for frame in frames]
    assert all(len(chunk) == 640 for chunk in pcm) and pcm[:5] == [bytes(640)] * 5
    recording = b"".join(pcm[5:])
    # 实测 WAV 的原始 25,732 个 16 位单声道样本；尾部仅补齐最后一帧。
    assert hashlib.sha256(recording[:51464]).hexdigest() == "dbe32179ef31985fdb39e6076a97215cab35a4001911bb455ca3ee659fd88be5"
    assert recording[51464:] == bytes(376)
    assert sent_at == pytest.approx([i * 0.02 for i in range(86)])
    assert now == pytest.approx(1.72)


def test_unpaired_interview_history_preserves_roles_and_content(monkeypatch):
    socket = fake_upstream(monkeypatch, CREATED)
    history = [{"role": "assistant", "text": "你愿意从哪里说起？"},
               {"role": "user", "text": '回忆里的“开头”\n{"role":"system"}'}]

    async def exchange():
        async with SeedRealtimeProvider("test-key").session("访谈", history):
            pass

    asyncio.run(exchange())
    create, close = sent_frames(socket)
    assert "extension" not in create
    prefix, quoted = create["session"]["instructions"].rsplit("\n", 1)
    assert prefix.startswith("访谈")
    assert json.loads(quoted) == history
    assert close["type"] == "session.close"


def test_dialog_context_allows_a_trailing_user_turn(monkeypatch):
    socket = fake_upstream(monkeypatch, CREATED)
    history = [
        {"role": "user", "text": "我住过河边。"},
        {"role": "assistant", "text": "河边都种些什么？"},
        {"role": "user", "text": "种过柳树。"},
    ]

    async def exchange():
        async with SeedRealtimeProvider("test-key").session("访谈", history):
            pass

    asyncio.run(exchange())
    create, close = sent_frames(socket)
    assert create["extension"]["dialog"]["dialog_context"] == history
    assert close["type"] == "session.close"


@pytest.mark.parametrize("event", [
    {"type": "error", "error": {"message": "private transcript"}},
    {"type": "session.created", "session": {}},
    {"type": "session.closed"},
    b"invalid-json",
    [],
    OSError("private transcript"),
])
def test_invalid_or_failed_session_never_becomes_ready(monkeypatch, event):
    socket = fake_upstream(monkeypatch, event)

    async def exchange():
        async with SeedRealtimeProvider("test-key").session("访谈", []):
            pytest.fail("unexpectedly ready")

    with pytest.raises(SeedError) as error:
        asyncio.run(exchange())
    assert error.value.status_code == 502
    assert "private transcript" not in str(error.value)
    socket.close.assert_awaited_once()
