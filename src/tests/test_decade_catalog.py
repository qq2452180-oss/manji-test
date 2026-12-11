from concurrent.futures import Future, ThreadPoolExecutor
import re
from threading import Barrier
from unittest.mock import Mock

from fastapi.testclient import TestClient
import psycopg
import pytest

from src.service.catalog import CatalogError, templates
from src.service.catalog.templates import read_volumes
from src.tests.test_guest_auth import guest_database
from src.tests.test_home import home_app, new_user, seeded_catalog
from src.tools.sync_topics import sync_topics


SELECTION = {"birth_decade": 60, "occupation": "教师", "gender": "female"}


@pytest.fixture(autouse=True)
def queued_topic_jobs(monkeypatch):
    """本组只验证建档和模板，职业补题由单独用例测试。"""
    executor = Mock()
    executor.submit.side_effect = lambda *_: Future()
    monkeypatch.setattr("src.service.catalog.service.ThreadPoolExecutor", Mock(return_value=executor))
    return executor.submit


@pytest.mark.parametrize("decade, titles, topics", [
    (50, ["童年", "少年", "青年", "三十岁前后", "四十岁前后", "五十岁前后", "晚年生活"], 117),
    (60, ["童年", "少年", "青年", "三十岁前后", "四十岁前后", "退休前后", "近些年"], 145),
    (70, ["童年", "少年", "青年", "三十岁前后", "四十岁前后", "近些年"], 123),
])
def test_complete_templates(decade, titles, topics):
    outline = read_volumes(decade)
    assert [volume["title"] for volume in outline] == titles
    assert sum(len(section["topics"]) for volume in outline for section in volume["sections"]) == topics


@pytest.mark.parametrize("decade", sorted(int(p.stem) for p in templates.DATA_DIRECTORY.glob("[0-9][0-9].md")))
def test_template_keys_and_content(decade):
    outline = read_volumes(decade)
    entries = [topic for volume in outline for section in volume["sections"] for topic in section["topics"]]
    assert entries
    assert all(topic["title"].strip() and topic["description"].strip() for topic in entries)
    for prefix, items in [("c", outline), ("t", entries)]:
        keys = [item["key"] for item in items]
        assert len(set(keys)) == len(keys)
        assert all(re.fullmatch(rf"{prefix}{decade}_[0-9]{{3}}", key) for key in keys)


@pytest.mark.usefixtures("seeded_catalog")
def test_first_selection_requires_all_three_fields_and_saves_profile(home_app, guest_database, queued_topic_jobs):
    path = "/api/catalog/mine"
    with TestClient(home_app) as client, psycopg.connect(guest_database, autocommit=True) as db:
        owner, headers = new_user(client)
        for field in SELECTION:
            incomplete = SELECTION.copy()
            incomplete.pop(field)
            assert client.put(path, headers=headers, json=incomplete).status_code == 422
        queued_topic_jobs.assert_not_called()
        assert client.get(path, headers=headers).json()["birth_decade"] is None
        assert db.execute("SELECT count(*) FROM user_basic_info").fetchone() == (0,)
        assert client.put(path, headers=headers, json=SELECTION).status_code == 200
        assert db.execute(
            "SELECT real_name, birth_decade, gender, occupation FROM user_basic_info WHERE user_id = %s",
            (owner,),
        ).fetchone() == (None, 60, "female", "教师")


@pytest.mark.usefixtures("seeded_catalog")
def test_first_selection_preserves_name_and_retry_preserves_later_edits(home_app):
    path = "/api/catalog/mine"
    profile = "/api/me/basic-info"
    with TestClient(home_app) as client:
        _, headers = new_user(client)
        original = {"real_name": "张华", "birth_decade": 50, "gender": "male", "occupation": "工人"}
        assert client.patch(profile, headers=headers, json=original).json() == original
        catalog = client.put(path, headers=headers, json=SELECTION).json()
        assert client.get(profile, headers=headers).json() == {**SELECTION, "real_name": "张华"}
        assert client.patch(profile, headers=headers, json=original).json() == original
        assert client.put(path, headers=headers, json=SELECTION).json() == catalog
        assert client.get(profile, headers=headers).json() == original


def test_unimported_decade_does_not_lock_selection_or_save_profile(home_app, guest_database, queued_topic_jobs):
    with TestClient(home_app) as client, psycopg.connect(guest_database, autocommit=True) as db:
        _, headers = new_user(client)
        assert client.put("/api/catalog/mine", headers=headers, json=SELECTION).status_code == 503
        assert client.get("/api/catalog/mine", headers=headers).json()["birth_decade"] is None
        assert db.execute("SELECT count(*) FROM user_basic_info").fetchone() == (0,)
        queued_topic_jobs.assert_not_called()


def test_legacy_selection_without_gender_can_retry_without_rewriting_profile(home_app, guest_database):
    with TestClient(home_app) as client, psycopg.connect(guest_database, autocommit=True) as db:
        owner, headers = new_user(client)
        db.execute("UPDATE users SET birth_decade = 70, occupation = '教师' WHERE id = %s", (owner,))
        response = client.put("/api/catalog/mine", headers=headers, json={"birth_decade": 70, "occupation": "教师"})
        assert response.status_code == 200
        assert response.json()["occupation_status"] == "generating"
        assert db.execute("SELECT count(*) FROM user_basic_info").fetchone() == (0,)


def test_new_birth_decade_is_shared_by_catalog_and_profile(home_app, guest_database, tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", guest_database)
    monkeypatch.setattr(templates, "DATA_DIRECTORY", tmp_path)
    options = "/api/catalog/birth-decades"
    path = "/api/catalog/mine"
    profile = "/api/me/basic-info"
    selection = {**SELECTION, "birth_decade": 80}
    with TestClient(home_app) as client:
        assert client.get(options).json() == {"birth_decades": [50, 60, 70]}
        _, headers = new_user(client)
        assert client.put(path, headers=headers, json=selection).status_code == 422
        assert client.patch(profile, headers=headers, json=selection).status_code == 422
        template = tmp_path / "80.md"
        template.write_text("""full_biography_by_decade:
  decades:
    - key: c80_001
      title: 童年
      volume_title: 童年往事
      decade: 1980年代
      sections:
        - section: 家庭生活
          topics:
            - key: t80_001
              title: 小时候的家
              description: 您小时候家里是什么样子？
""", encoding="utf-8")
        sync_topics()
        template.unlink()
        assert client.get(options).json() == {"birth_decades": [50, 60, 70, 80]}
        result = client.put(path, headers=headers, json=selection)
        assert result.status_code == 200
        chapter, = result.json()["chapters"]
        assert chapter["decade_title"] == "1980年代"
        assert chapter["volume_title"] == "童年往事"
        assert chapter["topics"][0]["source"] == "template"
        assert client.get(path, headers=headers).json()["chapters"] == [chapter]
        assert client.put(path, headers=headers, json={**selection, "birth_decade": 90}).status_code == 422
        assert client.patch(profile, headers=headers, json={"birth_decade": 80}).json()["birth_decade"] == 80


@pytest.mark.usefixtures("seeded_catalog")
@pytest.mark.parametrize("decade", [50, 60, 70])
def test_member_chapter_cards_use_template_decades(home_app, guest_database, decade):
    with TestClient(home_app) as client:
        _, headers = new_user(client)
        response = client.put("/api/catalog/mine", headers=headers, json={**SELECTION, "birth_decade": decade})
        assert response.status_code == 200
        chapters = response.json()["chapters"]
        outline = read_volumes(decade)
        assert [c["title"] for c in chapters] == [v["title"] for v in outline]
        assert [c["volume_title"] for c in chapters] == [v["volume_title"] for v in outline]
        assert [c["decade_title"] for c in chapters] == [v["decade"] for v in outline]
        assert all(t["source"] == "template" for c in chapters for t in c["topics"])
        with psycopg.connect(guest_database) as connection:
            rows = connection.execute(
                "SELECT volume_title, decade_title, template_key FROM chapter WHERE birth_decade = %s "
                "ORDER BY sort_order", (decade,),
            ).fetchall()
            assigned = connection.execute(
                "SELECT c.template_key, t.title, t.template_key FROM topic t JOIN chapter c ON c.id = t.chapter_id "
                "WHERE c.birth_decade = %s AND t.owner_user_id IS NULL ORDER BY c.sort_order, t.sort_order", (decade,),
            ).fetchall()
        assert rows == [(v["volume_title"], v["decade"], v["key"]) for v in outline]
        assert assigned == [
            (volume["key"], topic["title"], topic["key"])
            for volume in outline for section in volume["sections"] for topic in section["topics"]
        ]


@pytest.mark.usefixtures("seeded_catalog")
def test_member_catalog_reads_current_decade_titles_from_database(home_app, guest_database):
    with TestClient(home_app) as client:
        _, headers = new_user(client)
        path = "/api/catalog/mine"
        chapters = client.put(path, headers=headers, json=SELECTION).json()["chapters"]
        childhood, school, youth = chapters[:3]
        with psycopg.connect(guest_database) as connection:
            connection.execute(
                "UPDATE chapter SET volume_title = '1960—1969年', decade_title = '六十年代往事', "
                "sort_order = 100 WHERE id = %s",
                (childhood["id"],),
            )
            connection.execute("UPDATE chapter SET volume_title = NULL WHERE id = %s", (school["id"],))
            connection.execute("UPDATE chapter SET title = '改名后的章节', volume_title = NULL WHERE id = %s",
                               (youth["id"],))
        updated = client.get(path, headers=headers).json()["chapters"]
        assert updated[-1]["id"] == childhood["id"]
        assert updated[-1]["title"] == "童年"
        assert updated[-1]["volume_title"] == "1960—1969年"
        assert updated[-1]["decade_title"] == "六十年代往事"
        by_id = {c["id"]: c for c in updated}
        assert by_id[school["id"]]["decade_title"] == "1970年代"
        assert by_id[youth["id"]]["decade_title"] == "1980年代"
        for chapter in chapters:
            assert by_id[chapter["id"]]["topics"] == chapter["topics"]
        assert all("decade_title" not in c for c in client.get("/api/catalog").json()["chapters"])


@pytest.mark.usefixtures("seeded_catalog")
def test_member_selection_is_private_scoped_locked_and_reuses_ids(home_app, queued_topic_jobs):
    path = "/api/catalog/mine"
    with TestClient(home_app) as client:
        assert client.get(path).status_code == 401
        assert client.put(path, json={"birth_decade": 60}).status_code == 401
        _, first = new_user(client)
        _, second = new_user(client)
        empty = {"birth_decade": None, "gender": None, "occupation": None, "chapters": []}
        assert client.get(path, headers=first).json() == empty
        assert client.post("/api/interviews", headers=first, json={"topic_id": 1}).status_code == 422
        assert client.put(path, headers=first, json={"birth_decade": 80}).status_code == 422
        selected = client.put(path, headers=first, json=SELECTION)
        assert selected.status_code == 200
        assert selected.headers["cache-control"] == "private, no-store"
        catalog = selected.json()
        assert catalog["birth_decade"] == 60
        assert sum(len(chapter["topics"]) for chapter in catalog["chapters"]) == 145
        chapter = catalog["chapters"][0]
        assert chapter["title"] == "童年"
        assert chapter["topics"][0]["section_title"] == "第一节 出生与家族起点"
        assert client.get(path, headers=first).json() == catalog
        assert client.get(path, headers=second).json() == empty
        topic_id = chapter["topics"][0]["id"]
        assert client.post("/api/interviews", headers=second, json={"topic_id": topic_id}).status_code == 422
        for selection in ({**SELECTION, "birth_decade": 50}, {**SELECTION, "occupation": "工人"}):
            rejected = client.put(path, headers=first, json=selection)
            assert rejected.status_code == 409
            assert rejected.json() == {"detail": "出生年代和职业已确认，不能修改模板。"}
            assert "no-store" in rejected.headers["cache-control"]
            assert client.get(path, headers=first).json() == catalog
        assert client.put(path, headers=first, json=SELECTION).json() == catalog
        queued_topic_jobs.assert_called_once()
        assert client.put(path, headers=second, json=SELECTION).json() == catalog


@pytest.mark.usefixtures("seeded_catalog")
@pytest.mark.parametrize("gender", ["male", "female"])
def test_gender_is_saved_private_and_preserved_by_legacy_retries(home_app, guest_database, gender):
    path = "/api/catalog/mine"
    with TestClient(home_app) as client:
        owner, headers = new_user(client)
        _, other = new_user(client)
        for invalid in ("", "男", "unknown", 1, True):
            rejected = client.put(path, headers=headers, json={**SELECTION, "gender": invalid})
            assert rejected.status_code == 422
        assert client.get(path, headers=headers).json()["birth_decade"] is None
        selection = {**SELECTION, "gender": gender}
        response = client.put(path, headers=headers, json=selection)
        assert response.status_code == 200
        saved = response.json()
        assert saved["gender"] == gender
        assert client.get(path, headers=headers).json() == saved
        assert client.get(path, headers=other).json()["gender"] is None
        with psycopg.connect(guest_database) as connection:
            assert connection.execute("SELECT gender FROM users WHERE id = %s", (owner,)).fetchone() == (gender,)
        for retry in (selection, {"birth_decade": 60, "occupation": "教师"}, {**selection, "gender": None}):
            assert client.put(path, headers=headers, json=retry).json() == saved
        changed = {**selection, "gender": "female" if gender == "male" else "male"}
        assert client.put(path, headers=headers, json=changed).status_code == 409
        assert client.get(path, headers=headers).json() == saved


@pytest.mark.usefixtures("seeded_catalog")
@pytest.mark.parametrize("selections", [
    [(50, "教师", "male"), (60, "教师", "male")],
    [(60, "教师", "female"), (60, "工人", "female")],
    [(60, "教师", "male"), (60, "教师", "female")],
])
def test_concurrent_first_selections_only_commit_one_combination(home_app, guest_database, selections):
    with TestClient(home_app) as client:
        owner, headers = new_user(client)
        barrier = Barrier(2)

        def select(selection):
            barrier.wait(timeout=3)
            try:
                return home_app.state.catalog.member_catalog(owner, *selection)
            except CatalogError as exc:
                assert exc.status_code == 409
                return None

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(select, selections))
        saved, = [result for result in results if result is not None]
        assert client.get("/api/catalog/mine", headers=headers).json() == saved
        assert home_app.state.catalog.member_catalog(owner, saved["birth_decade"], saved["occupation"]) == saved
        with psycopg.connect(guest_database) as connection:
            profile = connection.execute(
                "SELECT birth_decade, occupation, gender FROM user_basic_info WHERE user_id = %s", (owner,),
            ).fetchone()
        assert profile == (saved["birth_decade"], saved["occupation"], saved["gender"])


@pytest.mark.usefixtures("seeded_catalog")
def test_concurrent_identical_first_selections_reuse_the_same_topics(home_app):
    with TestClient(home_app) as client:
        owner, _ = new_user(client)
        barrier = Barrier(2)

        def select(_):
            barrier.wait(timeout=3)
            return home_app.state.catalog.select_catalog(owner, 60, "教师", "female")

        with ThreadPoolExecutor(max_workers=2) as executor:
            first, repeated = executor.map(select, range(2))
        assert first == repeated
        assert sum(len(chapter["topics"]) for chapter in first["chapters"]) == 145
