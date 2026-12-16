"""用临时 PostgreSQL 和真实 PNG 校验首图保存与重启后的防重，模型使用离线替身。"""

from io import BytesIO

from fastapi.testclient import TestClient
from PIL import Image
import psycopg
import pytest

from src.tests.test_guest_auth import guest_database  # noqa: F401
from src.tests.test_home import new_user
from src.tests.test_story_supplements import app, models  # noqa: F401


@pytest.mark.parametrize("mode", ["voice", "text"])
def test_first_photo_survives_restart_without_a_second_upload(guest_database, models, tmp_path, mode):
    image = BytesIO()
    Image.new("RGB", (32, 32), "green").save(image, format="PNG")
    form = {"first_turn": "true"}
    if mode == "text":
        form["text"] = "这是我家的小院。"
    files = {"photo": ("yard.png", image.getvalue(), "image/png")}

    with TestClient(app(guest_database, tmp_path)) as client:
        owner, headers = new_user(client, with_catalog=True)
        start = client.post("/api/interviews", headers=headers, json={
            "entry_source": "photo", "resume_mode": mode, "topic_id": 1,
        })
        assert start.status_code == 201 and start.json()["status"] == "awaiting_photo"
        sid = start.json()["session_id"]
        path = "/api/interviews/" + sid
        result = client.post(path + "/photos", headers=headers, files=files, data=form)
        expected = "voice_photo_saved" if mode == "voice" else "interview_replied"
        assert result.status_code == 201 and result.json()["status"] == expected
        session = client.get(path, headers=headers).json()
        [media_id] = next(m["image_ids"] for m in session["messages"] if m["image_ids"])
        saved = client.get(f"{path}/photos/{media_id}", headers=headers)
        assert saved.status_code == 200 and saved.headers["content-type"] == "image/jpeg"
        with Image.open(BytesIO(saved.content)) as jpeg:
            assert jpeg.format == "JPEG" and jpeg.size == (32, 32)

    # 模拟上传成功但客户端没收到回执。服务重启后，旧请求不能变成第二次上传。
    with TestClient(app(guest_database, tmp_path)) as client:
        assert client.post(path + "/photos", headers=headers, files=files, data=form).status_code == 409
        session = client.get(path, headers=headers).json()
        assert session["status"] == expected
        [photo] = [m for m in session["messages"] if m["role"] == "user"]
        assert photo["image_ids"] == [media_id]
        assert client.get(f"{path}/photos/{media_id}", headers=headers).content == saved.content
    with psycopg.connect(guest_database) as connection:
        count = connection.execute(
            "SELECT count(*) FROM media WHERE user_id = %s AND session_id = %s", (owner, sid),
        ).fetchone()[0]
        assert count == 1
    assert models.interview.call_count == (0 if mode == "voice" else 1)
