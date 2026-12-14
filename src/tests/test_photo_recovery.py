"""照片开场的恢复与成文。独立 PostgreSQL 和真实图片，模型离线。"""

from io import BytesIO

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from src.tests.test_guest_auth import guest_database  # noqa: F401
from src.tests.test_home import new_user
from src.tests.test_story_supplements import (
    ADDITION, ORIGINAL, app, assert_success, models, new_story, story_detail, writing,  # noqa: F401
)


def photo():
    stream = BytesIO()
    Image.new("RGB", (32, 32), "green").save(stream, format="PNG")
    return {"photo": ("tree.png", stream.getvalue(), "image/png")}


def test_photo_draft_does_not_replace_progress_and_voice_recovers(guest_database, models, tmp_path):
    with TestClient(app(guest_database, tmp_path)) as client:
        owner, headers = new_user(client, with_catalog=True)
        # 先留一段真实的自由讲述，再点进章节的照片入口。
        older = assert_success(client.post("/api/interviews", headers=headers, json={"resume_mode": "text"}), 201)
        models.interview.reset_mock()
        start = assert_success(client.post("/api/interviews", headers=headers, json={
            "topic_id": 1, "resume_mode": "voice", "entry_source": "photo",
        }), 201)
        sid = start["session_id"]
        path = "/api/interviews/" + sid
        home = assert_success(client.get("/api/home", headers=headers))
        assert home["unfinished_interview"]["session_id"] == older["session_id"]
        assert home["topic_progress"] == []
        assert assert_success(client.get(path, headers=headers))["status"] == "awaiting_photo"

        saved = assert_success(client.post(path + "/photos", headers=headers, files=photo(),
                                           data={"first_turn": "true"}), 201)
        home = assert_success(client.get("/api/home", headers=headers))
        assert home["unfinished_interview"]["session_id"] == home["topic_progress"][0]["session_id"] == sid
        assert home["unfinished_interview"]["preview"] == "照片已保存，继续讲述"
        assert client.post(path + "/finish-background", headers=headers).status_code == 409

    # 重启后直接读已存的 JPEG。模拟 Seed 已经发问，用户还没开口就退出。
    with TestClient(app(guest_database, tmp_path)) as client:
        service = client.app.state.interview
        voice = service.seed_voice_context(owner, sid, {})
        assert voice["opening"] is None and voice["photo"]["jpeg"].startswith(b"\xff\xd8")
        question = "您记得这棵树下发生过什么事吗？"
        service.finish_voice_photo(owner, sid, saved["message_id"], question)
        service.release_seed_voice(owner, sid)

    with TestClient(app(guest_database, tmp_path)) as client:
        restored = assert_success(client.get(path, headers=headers))
        photo_turn, reply = restored["messages"]
        assert photo_turn["image_ids"] == [saved["media_id"]] and reply["content"] == question
        assert assert_success(client.get("/api/home", headers=headers))["unfinished_interview"]["preview"] == question
        assert client.post(path + "/finish", headers=headers).status_code == 409
        models.writer.assert_not_called()
        service = client.app.state.interview
        voice = service.seed_voice_context(owner, sid, {})
        assert "photo" not in voice and voice["opening"] == question
        service.save_seed_turn(owner, sid, "answer", ORIGINAL, reply="后来呢？")
        service.release_seed_voice(owner, sid)
        assert assert_success(client.post(path + "/finish", headers=headers))["status"] == "completed"
        book = assert_success(client.get("/api/biography", headers=headers))
        assert book["photos"] == [{"media_id": str(saved["media_id"]), "session_id": sid}]
        models.interview.assert_not_called()


def test_photo_supplement_reuses_story_and_retries_only_the_reply(guest_database, models, tmp_path):
    with TestClient(app(guest_database, tmp_path)) as client:
        headers, original, story_id = new_story(client)
        models.interview.reset_mock()
        options = {"topic_id": 1, "target_story_id": story_id, "entry_source": "photo", "resume_mode": "voice"}
        sid = assert_success(client.post("/api/interviews", headers=headers, json=options), 201)["session_id"]
        path = "/api/interviews/" + sid
        home = assert_success(client.get("/api/home", headers=headers))
        assert home["unfinished_interview"] is None and home["topic_progress"][0]["session_id"] is None
        story = story_detail(client, headers, story_id)
        assert story["active_supplement"] is None
        assert [x["session_id"] for x in story["source_sessions"]] == [original]

    # 未传图时，重新选打字可沿用原补充编号。
    with TestClient(app(guest_database, tmp_path)) as client:
        options["resume_mode"] = "text"
        resumed = assert_success(client.post("/api/interviews", headers=headers, json=options), 201)
        assert resumed["session_id"] == sid and resumed["resume_mode"] == "text"
        assert resumed["status"] == "awaiting_photo"
        models.interview.assert_not_called()
        models.interview.side_effect = [RuntimeError("offline"), "奶奶常讲什么故事？"]
        data = {"first_turn": "true", "text": ADDITION}
        assert client.post(path + "/photos", headers=headers, files=photo(), data=data).status_code == 502

    # 已保存图文后再从普通入口进入，只重试回复，不清空讲述或重发照片。
    with TestClient(app(guest_database, tmp_path)) as client:
        resumed = assert_success(client.post("/api/interviews", headers=headers, json={
            "topic_id": 1, "target_story_id": story_id, "resume_mode": "voice",
        }), 201)
        assert resumed["session_id"] == sid and resumed["resume_mode"] == "text"
        assert resumed["status"] == "reply_pending"
        assert assert_success(client.get(path, headers=headers))["status"] == "reply_pending"
        assert assert_success(client.post(path + "/retry", headers=headers))["status"] == "interview_replied"
        assert models.interview.call_count == 2
        user, reply = assert_success(client.get(path, headers=headers))["messages"]
        assert user["content"] == ADDITION and len(user["image_ids"]) == 1
        assert reply["content"] == "奶奶常讲什么故事？"
        home = assert_success(client.get("/api/home", headers=headers))
        assert home["topic_progress"][0]["session_id"] == sid
        story = story_detail(client, headers, story_id)
        assert story["active_supplement"]["session_id"] == sid
        assert [x["session_id"] for x in story["source_sessions"]] == [original, sid]
        models.writer.return_value = writing(ORIGINAL + ADDITION)
        finished = assert_success(client.post(path + "/finish", headers=headers))
        assert finished["status"] == "completed" and finished["story_id"] == story_id
        assert story_detail(client, headers, story_id)["active_supplement"] is None
        book = assert_success(client.get("/api/biography", headers=headers))
        assert book["photos"] == [{"media_id": str(user["image_ids"][0]), "session_id": sid}]


@pytest.mark.parametrize("restart", [False, True])
def test_empty_photo_supplement_can_start_normally(guest_database, models, tmp_path, restart):
    def reopen(client):
        # 放弃照片改用普通文字，只生成一次首问。
        for _ in range(2):
            result = assert_success(client.post("/api/interviews", headers=headers, json={
                **base, "resume_mode": "text",
            }), 201)
            assert result["session_id"] == draft["session_id"] and result["resume_mode"] == "text"
            assert result["status"] == "awaiting_first_input"
        session = assert_success(client.get("/api/interviews/" + result["session_id"], headers=headers))
        assert [m["content"] for m in session["messages"]] == [models.interview.return_value]
        models.interview.assert_called_once()

    with TestClient(app(guest_database, tmp_path)) as client:
        headers, _, story_id = new_story(client)
        models.interview.reset_mock()
        base = {"topic_id": 1, "target_story_id": story_id}
        draft = assert_success(client.post("/api/interviews", headers=headers, json={
            **base, "entry_source": "photo", "resume_mode": "voice",
        }), 201)
        if not restart:
            return reopen(client)
    with TestClient(app(guest_database, tmp_path)) as client:
        reopen(client)
