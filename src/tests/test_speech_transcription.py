import base64
from io import BytesIO
from unittest.mock import Mock
import wave

from fastapi import FastAPI
from fastapi.testclient import TestClient
from openai.resources.chat.completions import Completions
import pytest

from src.api.voice import router


PATH = "/api/speech/transcribe"
MEMBER = {"Authorization": "Bearer token"}


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router)
    app.state.auth = Mock()
    app.state.auth.get_user.return_value = {"id": 7, "is_guest": False}
    with TestClient(app) as browser:
        yield browser


@pytest.fixture
def audio():
    output = BytesIO()
    with wave.open(output, "wb") as recording:
        recording.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        recording.writeframes(bytes(640))
    return {"audio": ("recording.wav", output.getvalue(), "audio/wav")}


@pytest.fixture
def model(monkeypatch):
    monkeypatch.setenv("API_KEY", "test-key")
    monkeypatch.setenv("BASE_URL", "https://asr.example.test/v1")
    create = Mock()
    monkeypatch.setattr(Completions, "create", create)
    return create


def test_upload_transcribes_once(client, model, audio):
    model.return_value.choices = [Mock(message=Mock(content="  保留最后一句。  "))]
    response = client.post(PATH, files=audio, headers=MEMBER)
    assert response.status_code == 200
    assert response.json() == {"text": "保留最后一句。"}
    model.assert_called_once()
    request = model.call_args.kwargs
    assert request["model"] == "qwen3-asr-flash"
    data = base64.b64encode(audio["audio"][1]).decode("ascii")
    assert request["messages"] == [{
        "role": "user",
        "content": [{"type": "input_audio", "input_audio": {"data": f"data:audio/wav;base64,{data}"}}],
    }]


def test_empty_transcript(client, model, audio):
    model.return_value.choices = [Mock(message=Mock(content=" "))]
    assert client.post(PATH, files=audio, headers=MEMBER).status_code == 422


def test_requires_member_before_calling_model(client, model, audio):
    assert client.post(PATH, files=audio).status_code == 401
    client.app.state.auth.get_user.return_value["is_guest"] = True
    assert client.post(PATH, files=audio, headers=MEMBER).status_code == 403
    model.assert_not_called()
