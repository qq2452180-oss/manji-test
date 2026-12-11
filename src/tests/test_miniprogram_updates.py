"""微信原生客户端通过 wx.request / wx.uploadFile 的 POST 调用已有写入逻辑。"""

from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.auth.dependencies import get_current_user_id
from src.api.basic_info.router import router as basic_info
from src.api.biography.router import router as biography
from src.api.interview.router import router as interview


@pytest.fixture
def client():
    app = FastAPI()
    for router in (basic_info, biography, interview):
        app.include_router(router)
    app.state.basic_info = Mock()
    app.state.interview = Mock()
    app.state.home = Mock()
    app.state.covers = Mock()
    return TestClient(app)


def test_native_updates_require_member_and_keep_the_existing_payloads(client):
    profile = {"real_name": "林芳"}
    book = {"body": "记得那年春天。", "expected_updated_time": "2026-10-01T10:00:00Z"}
    mode = {"resume_mode": "voice"}
    endpoints = [
        ("/api/me/basic-info", profile),
        ("/api/biography", book),
        ("/api/interviews/9/mode", mode),
    ]
    for path, data in endpoints:
        assert client.post(path, json=data).status_code == 401
    client.app.dependency_overrides[get_current_user_id] = lambda: 12
    state = client.app.state
    state.basic_info.patch.return_value = profile
    state.interview.update_mode.return_value = mode
    state.home.update_biography.return_value = {"body": book["body"]}
    for path, data in endpoints:
        assert client.post(path, json=data).json() == client.patch(path, json=data).json()
    state.basic_info.patch.assert_called_with(12, profile)
    state.interview.update_mode.assert_called_with(12, "9", "voice")
    assert state.home.update_biography.call_args.args[:2] == (12, book["body"])


def test_native_cover_accepts_form_and_upload_with_the_same_ownership(client):
    path = "/api/biography/cover"
    fields = {"title": "春天", "color": "pine"}
    assert client.post(path, data=fields).status_code == 401
    client.app.dependency_overrides[get_current_user_id] = lambda: 31
    covers = client.app.state.covers
    covers.save.return_value = fields
    assert client.post(path, data=fields).json() == fields
    covers.save.assert_called_with(31, **fields, subtitle=None, author_name=None, photo=None, remove_photo=False)
    assert client.post(path, data=fields, files={"photo": ("cover.jpg", b"photo")}).json() == fields
    assert covers.save.call_args.args == (31,)
    assert covers.save.call_args.kwargs["photo"] is not None
