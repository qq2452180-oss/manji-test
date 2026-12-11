"""个人信息接口使用真实账号和独立的 PostgreSQL 测试结构。"""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import Mock

from fastapi.testclient import TestClient
import psycopg
import pytest

from src.api.basic_info.router import router
from src.tests.test_browser_session import BROWSER, CREDENTIALS, bound, client as browser_client
from src.tests.test_guest_auth import bearer, guest_database, legacy_guest
from src.tests.test_home import home_app, new_user


PATH = "/api/me/basic-info"
EMPTY = {"real_name": None, "birth_decade": None, "gender": None, "occupation": None}
REQUIRED = {"birth_decade": 70, "gender": "female", "occupation": "教师"}


def test_basic_info_binds_browser_session_and_keeps_errors_private(browser_client):
    browser_client.app.include_router(router)
    storage = Mock()
    browser_client.app.state.basic_info = storage
    account = browser_client.post("/api/auth/register", json=CREDENTIALS, headers=BROWSER).json()
    headers = bound(account)
    assert browser_client.patch(PATH, headers=BROWSER, json=REQUIRED).status_code == 409
    invalid = browser_client.patch(PATH, headers=headers, json={"real_name": "不应回显" * 15})
    assert invalid.status_code == 422 and "不应回显" not in invalid.text
    assert invalid.headers["cache-control"] == "private, no-store"
    storage.patch.assert_not_called()

    storage.get.side_effect = psycopg.OperationalError("private database details")
    response = browser_client.get(PATH, headers=headers)
    assert response.status_code == 503 and "private database details" not in response.text
    assert response.headers["cache-control"] == "private, no-store"
    storage.get.assert_called_once_with(account["user"]["id"])


def test_basic_info_requires_member_and_is_scoped_to_current_account(home_app):
    with TestClient(home_app) as client:
        guest = bearer(legacy_guest(client)["token"])
        for headers, expected in [({}, 401), (guest, 403)]:
            assert client.get(PATH, headers=headers).status_code == expected
            assert client.patch(PATH, headers=headers, json=REQUIRED).status_code == expected

        _, member = new_user(client)
        other_id, other = new_user(client)
        assert client.get(PATH, headers=member).json() == EMPTY
        saved = client.patch(PATH, headers=member, json={**REQUIRED, "occupation": " 教师 ", "real_name": " 张华 "})
        assert saved.status_code == 200
        assert saved.headers["cache-control"] == "private, no-store"
        assert saved.json() == {**REQUIRED, "real_name": "张华"}
        assert client.patch(PATH, headers=member, json={"user_id": other_id, "real_name": "越权"}).status_code == 422
        assert client.get(PATH, headers=other).json() == EMPTY
        result = client.get(PATH, headers=member)
        assert result.headers["cache-control"] == "private, no-store"
        assert result.json() == saved.json()
        for name, expected in [(None, None), ("张华", "张华"), ("   ", None)]:
            changed = client.patch(PATH, headers=member, json={"real_name": name})
            assert changed.json() == {**REQUIRED, "real_name": expected}


def test_partial_legacy_info_can_be_completed_without_changing_the_catalog(home_app, guest_database, monkeypatch):
    generation = Mock(side_effect=AssertionError("编辑个人资料不应触发职业补题"))
    monkeypatch.setattr("src.service.catalog.service.generate_occupation_topics", generation)
    with TestClient(home_app) as client, psycopg.connect(guest_database, autocommit=True) as db:
        owner, headers = new_user(client)
        db.execute("UPDATE users SET birth_decade = 70 WHERE id = %s", (owner,))
        catalog = client.get("/api/catalog/mine", headers=headers).json()
        assert client.get(PATH, headers=headers).json() == {**EMPTY, "birth_decade": 70}
        assert client.patch(PATH, headers=headers, json={"gender": "female"}).status_code == 422
        assert db.execute("SELECT count(*) FROM user_basic_info").fetchone() == (0,)

        saved = client.patch(PATH, headers=headers, json={"gender": "female", "occupation": "教师"})
        assert saved.json() == {**REQUIRED, "real_name": None}
        changes = {"birth_decade": 60, "occupation": "工人", "gender": "male"}
        assert client.patch(PATH, headers=headers, json=changes).json() == {**changes, "real_name": None}
        assert client.get(PATH, headers=headers).json() == {**changes, "real_name": None}
        assert client.get("/api/catalog/mine", headers=headers).json() == catalog
        assert db.execute("SELECT birth_decade, gender, occupation FROM users WHERE id = %s", (owner,)).fetchone() == (
            70, None, None,
        )
        generation.assert_not_called()


def test_invalid_patches_leave_basic_info_unchanged(home_app):
    with TestClient(home_app) as client:
        _, headers = new_user(client)
        assert client.patch(PATH, headers=headers, json={"real_name": "张华"}).status_code == 422
        assert client.patch(PATH, headers=headers, json=REQUIRED).status_code == 200
        for patch in [
            {}, {"birth_decade": None}, {"birth_decade": 80}, {"birth_decade": "70"},
            {"gender": None}, {"gender": "other"}, {"occupation": None}, {"occupation": " \t "},
            {"occupation": "字" * 51}, {"real_name": "字" * 51}, {"real_name": 123}, {"real_name": "张\x00华"},
            {"real_name": "不能部分写入", "occupation": ""},
        ]:
            assert client.patch(PATH, headers=headers, json=patch).status_code == 422, patch
        assert client.get(PATH, headers=headers).json() == {**REQUIRED, "real_name": None}


def test_legacy_occupation_must_fit_basic_info_before_first_save(home_app, guest_database):
    with TestClient(home_app) as client, psycopg.connect(guest_database, autocommit=True) as db:
        owner, headers = new_user(client)
        for occupation in ("   ", "字" * 51):
            db.execute(
                "UPDATE users SET birth_decade = 70, gender = 'female', occupation = %s WHERE id = %s",
                (occupation, owner),
            )
            assert client.patch(PATH, headers=headers, json={"real_name": "张华"}).status_code == 422
        assert db.execute("SELECT count(*) FROM user_basic_info").fetchone() == (0,)
        corrected = client.patch(PATH, headers=headers, json={"occupation": "教师"})
        assert corrected.json() == {**REQUIRED, "real_name": None}


@pytest.mark.parametrize("already_saved", [False, True])
def test_concurrent_partial_updates_preserve_both_fields(home_app, guest_database, already_saved):
    with TestClient(home_app) as client, psycopg.connect(guest_database, autocommit=True) as db:
        owner, headers = new_user(client)
        db.execute("UPDATE users SET birth_decade = 70, gender = 'female', occupation = '教师' WHERE id = %s", (owner,))
        assert client.get(PATH, headers=headers).json() == {**REQUIRED, "real_name": None}
        assert db.execute("SELECT count(*) FROM user_basic_info").fetchone() == (0,)
        if already_saved:
            assert client.patch(PATH, headers=headers, json={"real_name": "原名"}).status_code == 200
        barrier = Barrier(2)

        def edit(patch):
            barrier.wait(timeout=5)
            return client.patch(PATH, headers=headers, json=patch).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            assert list(pool.map(edit, [{"real_name": "张华"}, {"occupation": "工人"}])) == [200, 200]
        assert client.get(PATH, headers=headers).json() == {**REQUIRED, "real_name": "张华", "occupation": "工人"}
        assert db.execute("SELECT count(*) FROM user_basic_info WHERE user_id = %s", (owner,)).fetchone() == (1,)
