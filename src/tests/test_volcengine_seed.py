import asyncio
import base64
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


def test_session_stream_and_close_with_pending_transcript(monkeypatch):
    final = {"type": "conversation.item.input_audio_transcription.completed", "transcript": "还有一句。"}
    closed = {"type": "session.closed"}
    socket = fake_upstream(monkeypatch, CREATED, final, closed)
    monkeypatch.setenv("VOLC_API_KEY", "test-key")
    monkeypatch.setenv("VOLC_REALTIME_VOICE", " custom-voice ")
    provider = SeedRealtimeProvider.from_env()
    history = [{"role": "user", "text": "小时候"}, {"role": "assistant", "text": "在哪里？"}]
    pcm = bytes(range(32)) * 20

    async def exchange():
        async with provider.session("访谈", history) as seed:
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
            "output": {"format": {"type": "pcm_s16le", "rate": 24000}, "voice": "custom-voice"},
        },
    }
    assert frames[0]["extension"]["dialog"]["dialog_context"] == history
    assert frames[1]["text"] == "你好"
    assert base64.b64decode(frames[2]["audio"]) == pcm
    socket.close.assert_awaited_once()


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
