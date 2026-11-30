from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import Mock

from fastapi.testclient import TestClient
import psycopg
import pytest

from src.service.catalog import CatalogError
from src.service.catalog.templates import read_volumes
from src.tests.test_guest_auth import guest_database
from src.tests.test_home import home_app, new_user


@pytest.mark.parametrize("decade, titles, topics", [
    (50, ["童年", "少年", "青年", "三十岁前后", "四十岁前后", "五十岁前后", "晚年生活"], 116),
    (60, ["童年", "少年", "青年", "三十岁前后", "四十岁前后", "退休前后", "近些年"], 145),
    (70, ["童年", "少年", "青年", "三十岁前后", "四十岁前后", "近些年"], 123),
])
def test_complete_templates(decade, titles, topics):
    outline = read_volumes(decade)
    assert [volume["title"] for volume in outline] == titles
    entries = [topic for volume in outline for section in volume["sections"] for topic in section["topics"]]
    assert len(entries) == topics
    assert all(topic["title"].strip() and topic["description"].strip() for topic in entries)


@pytest.mark.parametrize("decade", [50, 60, 70])
def test_member_chapter_cards_show_their_template_volumes(home_app, guest_database, decade):
    # The shared fixture assigns two generic chapters to the 70 cohort for interview tests.
    with psycopg.connect(guest_database) as connection:
        connection.execute("UPDATE chapter SET birth_decade = NULL WHERE birth_decade = 70")
    with TestClient(home_app) as client:
        _, headers = new_user(client)
        response = client.put("/api/catalog/mine", headers=headers, json={"birth_decade": decade})
        assert response.status_code == 200
        assert [(c["title"], c["decade_title"]) for c in response.json()["chapters"]] == [
            (volume["title"], volume["decade"]) for volume in read_volumes(decade)
        ]


def test_member_chapter_volume_survives_reordering_and_older_titles(home_app, guest_database):
    with TestClient(home_app) as client:
        _, headers = new_user(client)
        path = "/api/catalog/mine"
        chapters = client.put(path, headers=headers, json={"birth_decade": 60}).json()["chapters"]
        childhood, school, youth = chapters[:3]
        with psycopg.connect(guest_database) as connection:
            connection.execute("UPDATE chapter SET title = '我的童年', sort_order = 100 WHERE id = %s",
                               (childhood["id"],))
            connection.execute("UPDATE chapter SET volume_title = NULL WHERE id = %s", (school["id"],))
            connection.execute("UPDATE chapter SET title = '八十年代卷', volume_title = NULL WHERE id = %s",
                               (youth["id"],))
            custom_id, = connection.execute(
                "INSERT INTO chapter (title, birth_decade) VALUES ('特别回忆', 60) RETURNING id"
            ).fetchone()
        by_id = {c["id"]: c for c in client.get(path, headers=headers).json()["chapters"]}
        assert by_id[childhood["id"]]["title"] == "我的童年"
        for chapter, expected in [(childhood, "六十年代卷"), (school, "七十年代卷"), (youth, "八十年代卷")]:
            assert by_id[chapter["id"]]["decade_title"] == expected
            assert by_id[chapter["id"]]["topics"] == chapter["topics"]
        assert "decade_title" not in by_id[custom_id]
        assert all("decade_title" not in c for c in client.get("/api/catalog").json()["chapters"])


def test_member_selection_is_private_scoped_locked_and_reuses_ids(home_app, monkeypatch):
    model = Mock(side_effect=AssertionError("已固定模板不可触发职业生成"))
    monkeypatch.setattr("src.service.catalog.service.generate_occupation_topics", model)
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
        selected = client.put(path, headers=first, json={"birth_decade": 60})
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
        for selection in ({"birth_decade": 50}, {"birth_decade": 60, "occupation": "教师"}):
            rejected = client.put(path, headers=first, json=selection)
            assert rejected.status_code == 409
            assert rejected.json() == {"detail": "出生年代和职业已确认，不能修改模板。"}
            assert "no-store" in rejected.headers["cache-control"]
            assert client.get(path, headers=first).json() == catalog
        assert client.put(path, headers=first, json={"birth_decade": 60}).json() == catalog
        assert client.put(path, headers=second, json={"birth_decade": 60}).json() == catalog
        model.assert_not_called()


@pytest.mark.parametrize("gender", ["male", "female"])
def test_gender_is_saved_private_and_preserved_by_legacy_retries(home_app, guest_database, gender):
    path = "/api/catalog/mine"
    with TestClient(home_app) as client:
        owner, headers = new_user(client)
        _, other = new_user(client)
        for invalid in ("", "男", "unknown", 1, True):
            rejected = client.put(path, headers=headers, json={"birth_decade": 60, "gender": invalid})
            assert rejected.status_code == 422
        assert client.get(path, headers=headers).json()["birth_decade"] is None
        selection = {"birth_decade": 60, "gender": gender}
        response = client.put(path, headers=headers, json=selection)
        assert response.status_code == 200
        saved = response.json()
        assert saved["gender"] == gender
        assert client.get(path, headers=headers).json() == saved
        assert client.get(path, headers=other).json()["gender"] is None
        with psycopg.connect(guest_database) as connection:
            assert connection.execute("SELECT gender FROM users WHERE id = %s", (owner,)).fetchone() == (gender,)
        for retry in (selection, {"birth_decade": 60}, {"birth_decade": 60, "gender": None}):
            assert client.put(path, headers=headers, json=retry).json() == saved
        changed = {"birth_decade": 60, "gender": "female" if gender == "male" else "male"}
        assert client.put(path, headers=headers, json=changed).status_code == 409
        assert client.get(path, headers=headers).json() == saved


@pytest.mark.parametrize("selections", [
    [(50, None), (60, None)],
    [(60, None), (60, "教师")],
    [(60, "教师"), (60, "工人")],
    [(60, None, "male"), (60, None, "female")],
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
            imported = connection.execute(
                "SELECT DISTINCT birth_decade FROM chapter WHERE birth_decade IN (50, 60)"
            ).fetchall()
        assert imported == [(saved["birth_decade"],)]


def test_concurrent_identical_first_selections_reuse_the_same_topics(home_app):
    with TestClient(home_app) as client:
        owner, _ = new_user(client)
        barrier = Barrier(2)

        def select(_):
            barrier.wait(timeout=3)
            return home_app.state.catalog.select_catalog(owner, 60)

        with ThreadPoolExecutor(max_workers=2) as executor:
            first, repeated = executor.map(select, range(2))
        assert first == repeated
        assert sum(len(chapter["topics"]) for chapter in first["chapters"]) == 145
