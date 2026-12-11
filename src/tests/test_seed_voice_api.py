"""实时语音的同源握手、账号归属和浏览器可读的错误回执。"""

from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.voice import router
from src.service.auth import AuthError
from src.service.auth.service import public_session_id
from src.service.interview import InterviewError

ORIGIN = "https://manji.example"
PATH = "/api/interviews/41/voice/ws"
URL = "wss://manji.example" + PATH
TOKEN = "x" * 43
COOKIE = "c." + "y" * 43
MINI_URL = URL.replace("/voice/ws", "/voice/mini-ws")


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router)
    app.state.auth = Mock()
    app.state.auth.get_user.return_value = {"id": 7, "is_guest": False}

    async def run(ws, user_id, interview_id, start, **kwargs):
        await ws.send_json({"type": "ready"})
        await ws.close()

    app.state.seed_voice = Mock(run=AsyncMock(side_effect=run))
    with TestClient(app) as browser:
        yield browser


def assert_error(ws, status):
    error = ws.receive_json()
    assert error["type"] == "error" and error["status"] == status
    assert isinstance(error["message"], str) and error["message"]
    assert ws.receive()["type"] == "websocket.close"


def test_cookie_uses_bound_session_and_passes_resume_options_without_credentials(client):
    client.cookies.set("manji_session", COOKIE)
    resume = {"resume_kind": "home_return", "resume_request_id": "resume-2"}
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        ws.send_json({"type": "start", "session_id": public_session_id(COOKIE), **resume})
        assert ws.receive_json() == {"type": "ready"}
    client.app.state.auth.get_user.assert_called_once_with(COOKIE)
    assert client.app.state.seed_voice.run.await_args.args[1:] == (7, "41", {"type": "start", **resume})


def test_legacy_token_on_loopback_accepts_resume_message_id(client):
    with client.websocket_connect("ws://127.0.0.1:8003" + PATH, headers={"Origin": "http://127.0.0.1:8003"}) as ws:
        ws.send_json({"type": "start", "token": TOKEN, "resume_kind": "pause_replay", "resume_message_id": "12"})
        assert ws.receive_json() == {"type": "ready"}
    client.app.state.auth.get_user.assert_called_once_with(TOKEN)
    assert client.app.state.seed_voice.run.await_args.args[1:] == (
        7, "41", {"type": "start", "resume_kind": "pause_replay", "resume_message_id": "12"},
    )


@pytest.mark.parametrize(("url", "headers"), [
    (URL, {"Origin": "https://other.example"}), (URL, {}),
    (URL, {"Origin": ORIGIN, "Sec-Fetch-Site": "cross-site"}),
    ("ws://manji.example" + PATH, {"Origin": ORIGIN, "X-Forwarded-Proto": "https"}),
])
def test_rejects_invalid_origin_or_insecure_remote_before_authentication(client, url, headers):
    with client.websocket_connect(url, headers=headers) as ws:
        assert_error(ws, 403)
    client.app.state.auth.get_user.assert_not_called()
    client.app.state.seed_voice.run.assert_not_awaited()


@pytest.mark.parametrize(("cookie", "login", "status"), [
    (None, {"session_id": public_session_id(COOKIE)}, 401),
    (COOKIE, {}, 401),
    (COOKIE, {"session_id": public_session_id(TOKEN)}, 409),
    (COOKIE, {"token": TOKEN}, 409),
    (COOKIE, {"session_id": public_session_id(COOKIE), "token": TOKEN}, 422),
])
def test_rejects_missing_or_conflicting_login_context(client, cookie, login, status):
    if cookie:
        client.cookies.set("manji_session", cookie)
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        ws.send_json({"type": "start", **login})
        assert_error(ws, status)
    client.app.state.auth.get_user.assert_not_called()
    client.app.state.seed_voice.run.assert_not_awaited()


@pytest.mark.parametrize("frame", [b"pcm", "{", '{"type":"stop"}'])
def test_first_frame_must_be_start_json(client, frame):
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        if isinstance(frame, bytes):
            ws.send_bytes(frame)
        else:
            ws.send_text(frame)
        assert_error(ws, 422)
    client.app.state.seed_voice.run.assert_not_awaited()


def test_invalid_token_guest_and_disabled_service(client):
    auth = client.app.state.auth.get_user
    auth.side_effect = AuthError("请重新登录", 401)
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        ws.send_json({"type": "start", "token": TOKEN})
        assert_error(ws, 401)
    auth.side_effect = None
    auth.return_value["is_guest"] = True
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        ws.send_json({"type": "start", "token": TOKEN})
        assert_error(ws, 403)
    client.app.state.seed_voice.run.assert_not_awaited()
    auth.return_value["is_guest"] = False
    client.app.state.seed_voice = None
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        ws.send_json({"type": "start", "token": TOKEN})
        assert_error(ws, 503)


def test_interview_service_rejection_reaches_browser_before_close(client):
    client.app.state.seed_voice.run.side_effect = InterviewError("会话不存在，请先开始访谈", 404)
    with client.websocket_connect(URL, headers={"Origin": ORIGIN}) as ws:
        ws.send_json({"type": "start", "token": TOKEN})
        assert_error(ws, 404)


def test_mini_program_handshake_binds_bearer_owner_and_interview(client):
    with client.websocket_connect(MINI_URL, headers={"Authorization": f"Bearer {TOKEN}"}) as ws:
        ws.send_json({"type": "start", "resume_kind": "home_return"})
        assert ws.receive_json() == {"type": "ready"}
    client.app.state.auth.get_user.assert_called_once_with(TOKEN)
    assert client.app.state.seed_voice.run.await_args.args[1:] == (7, "41", {"type": "start", "resume_kind": "home_return"})


@pytest.mark.parametrize(("url", "headers", "status"), [
    (MINI_URL, {"Origin": ORIGIN}, 401),
    (MINI_URL, {"Authorization": f"Bearer {COOKIE}"}, 401),
    (MINI_URL, {"Cookie": f"manji_session={COOKIE}", "Authorization": f"Bearer {TOKEN}"}, 401),
    (MINI_URL.replace("wss:", "ws:"), {"Authorization": f"Bearer {TOKEN}"}, 403),
])
def test_mini_program_requires_explicit_non_browser_token_over_tls(client, url, headers, status):
    with client.websocket_connect(url, headers=headers) as ws:
        assert_error(ws, status)
    client.app.state.auth.get_user.assert_not_called()


def test_mini_program_rejects_credential_override_and_guest(client):
    headers = {"Authorization": f"Bearer {TOKEN}"}
    with client.websocket_connect(MINI_URL, headers=headers) as ws:
        ws.send_json({"type": "start", "token": TOKEN})
        assert_error(ws, 422)
    client.app.state.auth.get_user.return_value["is_guest"] = True
    with client.websocket_connect(MINI_URL, headers=headers) as ws:
        ws.send_json({"type": "start"})
        assert_error(ws, 403)
    client.app.state.seed_voice.run.assert_not_awaited()
