import psycopg
import pytest
import yaml

from src.common.migrate import check_schema
from src.service.catalog import templates
from src.tests.test_guest_auth import guest_database
from src.tests.test_migrate import _install_previous_schema, database_url
from src.tools.sync_topics import main, needs_sync, sync_topics


@pytest.fixture
def db(guest_database, tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", guest_database)
    monkeypatch.setattr(templates, "DATA_DIRECTORY", tmp_path)
    with psycopg.connect(guest_database, autocommit=True) as connection:
        yield connection


def write_template(decade, title, entries, *, chapter_no=1):
    topics = [
        {"key": f"t{decade}_{number:03d}", "title": name, "description": f"聊聊{name}"}
        for number, name in entries
    ]
    volume = {
        "key": f"c{decade}_{chapter_no:03d}", "decade": f"{decade}年代卷",
        "title": title, "volume_title": f"{title}往事",
        "sections": [{"section": f"{title}生活", "topics": topics}],
    }
    document = {"full_biography_by_decade": {"decades": [volume]}}
    (templates.DATA_DIRECTORY / f"{decade}.md").write_text(yaml.safe_dump(document), encoding="utf-8")


def test_sync_preserves_ids_and_manual_disables_and_retires_missing_topics(db):
    write_template(80, "童年", [(1, "老家"), (2, "同学")])
    sync_topics()
    chapter = db.execute("SELECT id FROM chapter WHERE template_key = 'c80_001'").fetchone()[0]
    ids = dict(db.execute("SELECT template_key, id FROM topic WHERE chapter_id = %s", (chapter,)))
    db.execute("UPDATE topic SET is_enabled = FALSE WHERE id = %s", (ids["t80_001"],))

    write_template(80, "小学", [(3, "老师"), (1, "家乡")])
    sync_topics()
    sync_topics()
    assert db.execute(
        "SELECT id, title, volume_title, decade_title FROM chapter WHERE birth_decade = 80"
    ).fetchall() == [(chapter, "小学", "小学往事", "80年代卷")]
    assert db.execute(
        "SELECT template_key, title, description, section_title, sort_order, is_enabled FROM topic "
        "WHERE chapter_id = %s ORDER BY template_key", (chapter,),
    ).fetchall() == [
        ("t80_001", "家乡", "聊聊家乡", "小学生活", 2, False),
        ("t80_002", "同学", "聊聊同学", "童年生活", 2, False),
        ("t80_003", "老师", "聊聊老师", "小学生活", 1, True),
    ]
    updated_ids = dict(db.execute("SELECT template_key, id FROM topic WHERE chapter_id = %s", (chapter,)))
    assert ids.items() <= updated_ids.items()


def test_missing_chapter_retires_topics_only_in_imported_decades(db):
    write_template(80, "童年", [(1, "老家")])
    write_template(90, "童年", [(1, "学校")])
    sync_topics()

    write_template(80, "少年", [(2, "老师")], chapter_no=2)
    (templates.DATA_DIRECTORY / "90.md").unlink()
    assert needs_sync()
    sync_topics()
    assert not needs_sync()
    assert db.execute(
        "SELECT template_key, is_enabled FROM topic WHERE template_key IS NOT NULL ORDER BY template_key"
    ).fetchall() == [("t80_001", False), ("t80_002", True), ("t90_001", True)]


def test_sync_leaves_unkeyed_and_personal_topics_unchanged(db):
    write_template(80, "童年", [(1, "老家")])
    sync_topics()
    chapter = db.execute("SELECT id FROM chapter WHERE template_key = 'c80_001'").fetchone()[0]
    owner = db.execute("INSERT INTO users (username, password) VALUES ('owner', 'hash') RETURNING id").fetchone()[0]
    db.execute(
        "INSERT INTO topic (chapter_id, title, description, source, owner_user_id) VALUES "
        "(%s, '通用', '描述', 'template', NULL), (%s, '职业', '描述', 'occupation', %s), "
        "(%s, '自建', '描述', 'manual', %s)", (chapter, chapter, owner, chapter, owner),
    )
    unkeyed = "SELECT * FROM topic WHERE template_key IS NULL ORDER BY id"
    original = db.execute(unkeyed).fetchall()
    assert not needs_sync()

    write_template(80, "小学", [(1, "家乡")])
    sync_topics()
    assert db.execute(unkeyed).fetchall() == original


def test_sync_rejects_moving_existing_topic_key_to_another_chapter(db):
    write_template(80, "童年", [(1, "老家")])
    sync_topics()
    write_template(80, "少年", [(1, "同学")], chapter_no=2)
    with pytest.raises(ValueError):
        sync_topics()
    assert db.execute(
        "SELECT c.template_key, t.title FROM chapter c JOIN topic t ON t.chapter_id = c.id "
        "WHERE t.template_key = 't80_001'"
    ).fetchall() == [("c80_001", "老家")]
    assert db.execute("SELECT id FROM chapter WHERE template_key = 'c80_002'").fetchone() is None


def test_empty_decade_rolls_back_prior_updates_and_disables(db):
    write_template(80, "童年", [(1, "老家")])
    write_template(90, "少年", [(1, "学校")])
    sync_topics()
    query = "SELECT * FROM topic WHERE template_key IS NOT NULL ORDER BY id"
    original = db.execute(query).fetchall()

    write_template(80, "童年", [(2, "新家")])
    write_template(90, "少年", [])
    with pytest.raises(ValueError):
        sync_topics()
    assert db.execute(query).fetchall() == original


def test_database_error_rolls_back_all_templates(db):
    write_template(80, "童年", [(1, "老家")])
    write_template(90, "少年", [(1, None)])
    with pytest.raises(psycopg.errors.NotNullViolation):
        sync_topics()
    assert db.execute("SELECT birth_decade FROM birth_decade_options ORDER BY birth_decade").fetchall() == [
        (50,), (60,), (70,),
    ]
    assert db.execute("SELECT id FROM chapter WHERE template_key IS NOT NULL").fetchall() == []


@pytest.mark.parametrize("command", [needs_sync, sync_topics])
def test_missing_template_files_fail_before_connecting(tmp_path, monkeypatch, command):
    monkeypatch.setattr(templates, "DATA_DIRECTORY", tmp_path)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(ValueError, match="没有找到年代模板"):
        command()


@pytest.mark.parametrize("conflict", ["topic_in_same_chapter", "topic_across_decades", "chapter_across_decades"])
def test_duplicate_template_keys_fail_before_planning_or_importing(tmp_path, monkeypatch, conflict):
    monkeypatch.setattr(templates, "DATA_DIRECTORY", tmp_path)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    write_template(80, "童年", [(1, "老家")])
    if conflict == "topic_in_same_chapter":
        write_template(80, "童年", [(1, "老家"), (1, "学校")])
    else:
        write_template(90, "童年", [(1, "学校")])
        path = tmp_path / "90.md"
        prefix = "c" if conflict == "chapter_across_decades" else "t"
        path.write_text(path.read_text(encoding="utf-8").replace(f"{prefix}90_001", f"{prefix}80_001"),
                        encoding="utf-8")
    for command in (needs_sync, sync_topics):
        with pytest.raises(ValueError, match="重复的模板编号"):
            command()


def test_plan_outputs_only_json_and_preserves_disabled_records(db, capsys):
    write_template(80, "童年", [(1, "老家"), (2, "同学")])
    main(["--plan"])
    assert capsys.readouterr().out == '{"needs_sync": true}\n'
    assert not db.execute("SELECT 1 FROM birth_decade_options WHERE birth_decade = 80").fetchall()
    sync_topics()
    capsys.readouterr()
    db.execute("UPDATE chapter SET is_enabled = FALSE WHERE birth_decade = 80")
    db.execute("UPDATE topic SET is_enabled = FALSE WHERE template_key = 't80_001'")
    main(["--plan"])
    assert capsys.readouterr().out == '{"needs_sync": false}\n'

    # 删除文件内的启用题需要下架；检查本身不写库。
    write_template(80, "童年", [(1, "老家")])
    assert needs_sync()
    assert db.execute("SELECT is_enabled FROM topic WHERE template_key = 't80_002'").fetchone() == (True,)
    sync_topics()
    assert not needs_sync()
    assert db.execute("SELECT is_enabled FROM topic WHERE template_key = 't80_001'").fetchone() == (False,)


def test_plan_detects_changes_to_imported_fields_and_new_topics(db):
    write_template(80, "童年", [(1, "老家")])
    sync_topics()
    for change in (
        "UPDATE chapter SET title = '旧名' WHERE birth_decade = 80",
        "UPDATE chapter SET decade_title = NULL WHERE birth_decade = 80",
        "UPDATE chapter SET volume_title = NULL WHERE birth_decade = 80",
        "UPDATE chapter SET sort_order = 4 WHERE birth_decade = 80",
        "UPDATE topic SET title = '旧题' WHERE template_key = 't80_001'",
        "UPDATE topic SET description = '旧描述' WHERE template_key = 't80_001'",
        "UPDATE topic SET section_title = NULL WHERE template_key = 't80_001'",
        "UPDATE topic SET sort_order = 5 WHERE template_key = 't80_001'",
    ):
        db.execute(change)
        assert needs_sync()
        sync_topics()
        assert not needs_sync()
    write_template(80, "童年", [(1, "老家"), (2, "同学")])
    assert needs_sync()
    sync_topics()
    assert not needs_sync()


def test_migrate_and_import_commit_or_roll_back_together(database_url, tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", database_url)
    monkeypatch.setattr(templates, "DATA_DIRECTORY", tmp_path)
    with psycopg.connect(database_url, autocommit=True) as observer:
        _install_previous_schema(observer, 18)
        ledger_query = "SELECT * FROM src_schema_migrations ORDER BY version"
        previous_history = observer.execute(ledger_query).fetchall()
        write_template(80, "童年", [(1, "老家")])
        write_template(90, "少年", [(1, None)])
        with pytest.raises(psycopg.errors.NotNullViolation):
            main(["--migrate"])
        assert observer.execute(ledger_query).fetchall() == previous_history
        assert observer.execute("SELECT to_regclass('user_basic_info')").fetchone() == (None,)
        assert not observer.execute("SELECT id FROM chapter").fetchall()

        write_template(90, "少年", [(1, "学校")])
        main(["--migrate"])
        check_schema(observer)
        assert observer.execute("SELECT template_key FROM topic ORDER BY template_key").fetchall() == [
            ("t80_001",), ("t90_001",),
        ]
        assert not needs_sync()


def test_plan_and_migrate_are_mutually_exclusive():
    with pytest.raises(SystemExit) as error:
        main(["--plan", "--migrate"])
    assert error.value.code == 2
