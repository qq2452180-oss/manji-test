"""图文传记只采用已保存到相应访谈的上传记录，照片读取遵循原接口的账号归属。"""

from io import BytesIO
import json

from fastapi.testclient import TestClient
from PIL import Image
import psycopg
from psycopg.types.json import Jsonb

from src.service.biography import BiographyRepository
from src.service.media.repository import MediaRepository
from src.tests.test_biography_integration import FIRST, app, begin, models, success  # noqa: F401
from src.tests.test_guest_auth import guest_database  # noqa: F401
from src.tests.test_home import new_user
from src.tests.test_revision_postprocessing import revision_database  # noqa: F401


def test_uploaded_image_can_be_read_from_the_saved_book_after_restart(guest_database, models, tmp_path):
    image = BytesIO()
    Image.new("RGB", (5, 7), "blue").save(image, format="PNG")
    raw = image.getvalue()
    with TestClient(app(guest_database, tmp_path)) as client:
        _, headers = new_user(client)
        _, other = new_user(client)
        path = begin(client, headers)
        success(client.post(path + "/photos", headers=headers, files={"photo": ("old.png", raw, "image/png")}), 201)
        uploaded = success(client.get(path, headers=headers))
        media_id = str(next(m["image_ids"][0] for m in uploaded["messages"] if m["image_ids"]))
        saved = client.get(path + "/photos/" + media_id, headers=headers)
        assert saved.status_code == 200 and saved.headers["content-type"] == "image/jpeg"
        with Image.open(BytesIO(saved.content)) as jpeg:
            assert jpeg.format == "JPEG" and jpeg.size == (5, 7) and jpeg.getpixel((0, 0))[2] > 240
        success(client.post(path + "/input", headers=headers, json={"text": "这是我和妹妹在家门前的合影。"}))
        success(client.post(path + "/finish", headers=headers))
        materials = json.loads(models.merger.call_args.args[0][-1][1])
        assert [photo["media_id"] for photo in materials["photos"]] == [media_id]
        context = materials["photos"][0]["context"]
        assert [turn for turn in context if "attached_here" in turn] == [
            {"role": "user", "text": "", "attached_here": True},
        ]
        assert {"role": "user", "text": "这是我和妹妹在家门前的合影。"} in context
        ref = {"media_id": media_id, "session_id": path.rsplit("/", 1)[1]}
        marker = f"[[photo:{media_id}]]"
        stored = success(client.get("/api/biography", headers=headers))
        assert stored["photos"] == [ref] and marker in stored["body"].splitlines()

    with TestClient(app(guest_database, tmp_path)) as client:
        book = success(client.get("/api/biography", headers=headers))
        assert book == stored
        assert client.get(path + "/photos/" + media_id, headers=headers).content == saved.content
        assert client.get(path + "/photos/" + media_id, headers=other).status_code == 404
        assert success(client.get("/api/biography", headers=other)).get("photos", []) == []
        edited = success(client.patch("/api/biography", headers=headers, json={
            "body": "一、小时候\n\n" + FIRST + "\n\n" + marker, "expected_updated_time": book["updated_time"],
        }))
        assert edited["photos"] == [ref]
        invalid = client.patch("/api/biography", headers=headers, json={
            "body": edited["body"] + "\n\n[[photo:999999]]", "expected_updated_time": edited["updated_time"],
        })
        assert invalid.status_code == 422
        assert success(client.get("/api/biography", headers=headers))["body"] == edited["body"]


def test_cold_start_revisions_retries_and_spurious_media_links(revision_database):
    repository = BiographyRepository(revision_database)
    media = MediaRepository(revision_database)
    with psycopg.connect(revision_database) as connection:
        unrelated_session = connection.execute(
            "INSERT INTO interview_sessions (user_id) VALUES (1) RETURNING id",
        ).fetchone()[0]
    original = media.create(1, "1", "original.png")
    revision = media.create(1, "2", "revision.png")
    unrelated = media.create(1, str(unrelated_session), "unrelated.png")
    foreign = media.create(2, "1", "another-owner.png")
    orphan = media.create(1, "1", "orphan.png")
    with psycopg.connect(revision_database) as connection:
        for session, attachments in (
            (1, [original, original, unrelated, foreign]), (2, [revision]), (unrelated_session, [unrelated]),
        ):
            connection.execute("UPDATE interview_sessions SET context = %s WHERE id = %s", (
                Jsonb([
                    {"type": "human", "data": {"id": 1, "content": "我的合照", "additional_kwargs": {"media_ids": attachments}}},
                    {"type": "ai", "data": {"id": 2, "content": "哪一年？", "additional_kwargs": {"media_ids": [orphan]}}},
                    {"type": "human", "data": {"id": 3, "content": "一九六七年。"}},
                ]), session,
            ))
    original_prepared = repository.prepare(1, 1)
    assert [photo["media_id"] for photo in original_prepared["photos"]] == [str(original)]
    cold = repository.prepare(1, 1, revision_id=1)
    assert [photo["media_id"] for photo in cold["photos"]] == [str(original), str(revision)]
    assert cold["existing_photo_ids"] == []
    # A preexisting malformed or untrusted marker cannot authorize another
    # account's media, a mismatched session, or an unattached upload.
    marked = "传记旧稿。\n\n" + "\n\n".join(f"[[photo:{i}]]" for i in (original, unrelated, foreign, orphan))
    stored = repository.save(1, marked, None)
    assert stored["photos"] == [{"media_id": str(original), "session_id": "1"}]
    for _ in range(2):
        warm = repository.prepare(1, 1, revision_id=1)
        assert [photo["media_id"] for photo in warm["photos"]] == [str(revision)]
        assert warm["existing_photo_ids"] == [str(original)]
