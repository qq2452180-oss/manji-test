"""整章意见和改稿通过正式路由生成，用户确认前不写入传记。"""

import json
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from src.api.app import create_app
from src.langgraph.llm.qwen import ModelAccountUnavailableError
from src.tests.test_guest_auth import bearer


AI = "/api/biography/ai"
CHAPTER = "我头一回进城。娘把我送到村口。"


@pytest.fixture
def client():
    app = create_app()
    app.state.auth = Mock()
    app.state.auth.get_user.return_value = {"id": 7, "is_guest": False}
    app.state.home = Mock()
    client = TestClient(app)
    yield client
    client.close()


@pytest.fixture
def model(monkeypatch):
    model = Mock()
    monkeypatch.setattr("src.service.biography.editing.call_qwen", model)
    return model


def test_review_and_rewrite_preview_without_saving(client, model):
    advice = "可以把两句话连起来，保留“娘”这个称呼。"
    revised = "我头一回进城，娘把我送到村口。"
    model.side_effect = [advice, revised]
    headers = bearer("token")

    review = client.post(AI + "/review", json={"chapter_text": CHAPTER}, headers=headers)
    assert review.status_code == 200
    assert review.json() == {"advice": advice}
    assert CHAPTER in model.call_args.args[0][-1][1]

    request = {"chapter_text": CHAPTER, "instruction": "按你的建议改。", **review.json()}
    rewrite = client.post(AI + "/rewrite", json=request, headers=headers)
    assert rewrite.status_code == 200
    assert rewrite.json() == {"revised_text": revised}
    assert json.loads(model.call_args.args[0][-1][1]) == request
    assert model.call_count == 2
    assert not client.app.state.home.mock_calls


def test_rewrite_with_only_user_instruction(client, model):
    model.return_value = "我头一回进城。我妈把我送到村口。"
    response = client.post(AI + "/rewrite", headers=bearer("token"), json={
        "chapter_text": CHAPTER, "instruction": "把娘改成我妈。",
    })
    assert response.status_code == 200
    assert response.json() == {"revised_text": model.return_value}


def test_rewrite_must_keep_the_chapters_original_photo_once(client, model):
    original = CHAPTER + "\n\n[[photo:42]]"
    request = {"chapter_text": original, "instruction": "把两句话连起来。"}
    revised = "我头一回进城，娘送我到村口。\n\n[[photo:42]]"
    model.side_effect = [CHAPTER, CHAPTER + "\n\n[[photo:7]]", revised]
    for _ in range(2):
        response = client.post(AI + "/rewrite", headers=bearer("token"), json=request)
        assert response.status_code == 502
    assert client.post(AI + "/rewrite", headers=bearer("token"), json=request).json() == {"revised_text": revised}


@pytest.mark.parametrize("action, payload", [
    ("review", {"chapter_text": CHAPTER}),
    ("rewrite", {"chapter_text": CHAPTER, "instruction": "保留口吻。"}),
])
def test_ai_requires_login(client, model, action, payload):
    assert client.post(f"{AI}/{action}", json=payload).status_code == 401
    model.assert_not_called()


@pytest.mark.parametrize("action, payload", [
    ("review", {"chapter_text": " "}),
    ("rewrite", {"chapter_text": CHAPTER, "instruction": " "}),
])
def test_blank_input_does_not_call_model(client, model, action, payload):
    response = client.post(f"{AI}/{action}", json=payload, headers=bearer("token"))
    assert response.status_code == 422
    model.assert_not_called()


@pytest.mark.parametrize("error, status", [
    (TimeoutError("upstream timeout"), 504),
    (ModelAccountUnavailableError(), 503),
    (ValueError("Qwen 模型返回的内容为空"), 502),
])
def test_model_errors_report_status_without_saving(client, model, error, status):
    model.side_effect = error
    response = client.post(AI + "/rewrite", headers=bearer("token"), json={
        "chapter_text": CHAPTER, "instruction": "合并两句话。",
    })
    assert response.status_code == status
    assert response.json()["detail"]
    assert not client.app.state.home.mock_calls
