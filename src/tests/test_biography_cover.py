"""传记封面的账号隔离、独立保存与照片回滚。"""

from io import BytesIO

from fastapi.testclient import TestClient
from PIL import Image
import psycopg

from src.service.biography import BiographyRepository
from src.tests.test_biography_integration import biography, success
from src.tests.test_guest_auth import guest_database  # noqa: F401
from src.tests.test_home import home_app, new_user  # noqa: F401


COVER = "/api/biography/cover"
PHOTO = COVER + "/photo"
FIELDS = {"title": "巷口的家", "subtitle": "从童年说起", "author_name": "林芳", "color": "pine"}


def png(color):
    stream = BytesIO()
    Image.new("RGB", (4, 4), color).save(stream, "PNG")
    return stream.getvalue()


def test_cover_edits_preserve_manuscript_and_keep_photos_private(home_app, guest_database, tmp_path):
    with TestClient(home_app) as client:
        owner, headers = new_user(client)
        other, other_headers = new_user(client)
        books = BiographyRepository(guest_database)
        books.save(owner, "一、童年\n\n巷口有一棵树。", None)
        books.save(other, "一、故乡", None)
        before = biography(client, headers)
        original, replacement = png("red"), png("blue")
        saved = success(client.put(COVER, headers=headers, data=FIELDS, files={"photo": ("a.png", original)}))
        assert saved == {**FIELDS, "photo_url": PHOTO}
        assert biography(client, headers) == {**before, "cover": saved}
        assert biography(client, other_headers)["cover"] is None
        assert client.get(PHOTO, headers=other_headers).status_code == 404

        text = {"title": "老巷往事", "color": "sand"}
        edited = success(client.put(COVER, headers=headers, data=text))
        assert edited == {**text, "subtitle": None, "author_name": None, "photo_url": PHOTO}
        photo = client.get(PHOTO, headers=headers)
        assert photo.content == original and photo.headers["cache-control"] == "private, no-store"

        success(client.put(COVER, headers=headers, data=text, files={"photo": ("b.png", replacement)}))
        assert client.get(PHOTO, headers=headers).content == replacement
        assert [path.read_bytes() for path in (tmp_path / "files").iterdir()] == [replacement]
        removed = success(client.put(COVER, headers=headers, data={**text, "remove_photo": "true"}))
        assert removed == {**edited, "photo_url": None}
        assert biography(client, headers) == {**before, "cover": removed}
        assert client.get(PHOTO, headers=headers).status_code == 404
        assert not list((tmp_path / "files").iterdir())


def test_failed_cover_replacement_rolls_back_text_and_new_file(home_app, guest_database, tmp_path):
    with TestClient(home_app) as client:
        owner, headers = new_user(client)
        BiographyRepository(guest_database).save(owner, "一、童年", None)
        original = png("red")
        saved = success(client.put(COVER, headers=headers, data=FIELDS, files={"photo": ("a.png", original)}))
        with psycopg.connect(guest_database) as db:
            db.execute("ALTER TABLE biography_cover ADD CONSTRAINT keep_title CHECK (title <> '新书名')")
        failed = client.put(COVER, headers=headers, data={**FIELDS, "title": "新书名"},
                            files={"photo": ("b.png", png("blue"))})
        assert failed.status_code == 503
        assert biography(client, headers)["cover"] == saved
        assert client.get(PHOTO, headers=headers).content == original
        assert [path.read_bytes() for path in (tmp_path / "files").iterdir()] == [original]
