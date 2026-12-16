"""完整 schema 初始化与校验；数据库用例仅连接专用测试库创建的临时库。"""

from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import shutil
import uuid

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
from psycopg.conninfo import conninfo_to_dict, make_conninfo
import pytest

from src.common.migrate import (
    MIGRATIONS_DIRECTORY,
    MigrationError,
    _transaction_body,
    apply_migrations,
    check_schema,
    load_migrations,
    main,
    plan_migrations,
)


SCHEMA_FILES = (
    "account/0001_users.sql",
    "interview/0002_interview_sessions.sql",
    "interview/0003_media.sql",
    "memory/0004_user_profiles.sql",
    "memory/0005_life_events.sql",
    "content/0006_chapter.sql",
    "content/0007_story.sql",
    "content/0008_topic.sql",
    "content/0009_story_revisions.sql",
    "content/0010_biography.sql",
    "interview/0011_rtc_calls.sql",
    "account/0012_sms_login.sql",
    "account/0013_session_expiry.sql",
    "content/0014_decade_catalog.sql",
    "content/0015_occupation_topics.sql",
    "content/0016_occupation_selection.sql",
    "account/0017_gender_selection.sql",
    "content/0018_chapter_stage_titles.sql",
    "account/0019_user_basic_info.sql",
    "content/0020_chapter_decade_labels.sql",
    "content/0021_template_keys.sql",
    "content/0022_restore_chapter_volume_titles.sql",
    "content/0023_birth_decades.sql",
    "content/0024_topic_source.sql",
    "content/0025_chapter_decade_title.sql",
    "content/0026_biography_cover.sql",
    "interview/0027_archive_without_story.sql",
    "memory/0028_story_memory.sql",
    "memory/0029_remove_chunking_version.sql",
)
BUSINESS_TABLES = {
    "users", "interview_sessions", "media", "user_profiles", "life_events", "chapter", "story", "topic", "story_revisions", "biography", "rtc_calls",
    "user_basic_info", "biography_cover", "story_memory_chunk",
}


@pytest.fixture
def database_url():
    test_url = os.getenv("MANJILU_TEST_DATABASE_URL", "").strip()
    if not test_url:
        pytest.skip("Set MANJILU_TEST_DATABASE_URL to a dedicated PostgreSQL test database")
    if not conninfo_to_dict(test_url).get("dbname", "").endswith("_test"):
        pytest.fail("Schema tests require a database name ending in _test", pytrace=False)
    name = "src_schema_" + uuid.uuid4().hex + "_test"
    with psycopg.connect(test_url, autocommit=True) as connection:
        connection.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        yield make_conninfo(test_url, dbname=name)
    finally:
        with psycopg.connect(test_url, autocommit=True) as connection:
            connection.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))


@pytest.fixture
def schema_directory(tmp_path):
    directory = tmp_path / "schema"
    shutil.copytree(MIGRATIONS_DIRECTORY, directory)
    return directory


def current_versions():
    return [item.version for item in load_migrations()]


def context_message(identifier, *, source=None):
    metadata = {"source_message_id": source} if source is not None else {}
    return {"type": "ai", "data": {
        "id": identifier, "content": "保留原文和照片", "additional_kwargs": metadata,
    }}


def test_schema_files_are_complete_ordered_and_keep_relative_category_paths():
    schema = load_migrations()
    assert [item.version for item in schema] == [f"{number:04d}" for number in range(1, len(SCHEMA_FILES) + 1)]
    assert tuple(item.filename for item in schema) == SCHEMA_FILES
    assert "CREATE FUNCTION interview_context_ids_valid" in schema[1].sql
    assert "interview_sessions_context_ids_check" in schema[1].sql
    assert "DROP COLUMN messages" not in schema[1].sql
    for item in schema[:8]:
        assert not re.search(r"^\s*(?:ALTER|INSERT|UPDATE|DELETE|DROP)\s", item.sql, re.MULTILINE | re.IGNORECASE)
        created_tables = re.findall(r"\bCREATE\s+TABLE\s+([a-z_]+)", item.sql, re.IGNORECASE)
        assert len(created_tables) == 1
        assert created_tables[0] in BUSINESS_TABLES


def test_transaction_wrapper_removal_preserves_quoted_and_nested_sql():
    source = """-- BEGIN; ignored comment
        /* outer /* nested ; COMMIT; */ comment */ BEGIN;
        DO $body$ BEGIN RAISE NOTICE 'COMMIT;'; END; $body$;
        SELECT 'it''s; done', 'COMMIT;', "COMMIT;";
        COMMIT; -- last comment
    """
    body = _transaction_body(source)
    assert "DO $body$ BEGIN RAISE NOTICE 'COMMIT;'; END; $body$;" in body
    assert "SELECT 'it''s; done'" in body
    assert _transaction_body("SELECT 1; -- COMMIT;\n") == "SELECT 1; -- COMMIT;\n"


@pytest.mark.parametrize("source", [
    "BEGIN; SELECT 1;", "SELECT 1; COMMIT;", "SELECT 1; COMMIT; SELECT 2;",
    "BEGIN; SELECT 1; COMMIT; SELECT 2;", "BEGIN; BEGIN; SELECT 1; COMMIT; COMMIT;",
    "SELECT 1; END;", "START TRANSACTION; SELECT 1; COMMIT;",
    "SELECT 'unterminated", "/* unterminated", "DO $$ unterminated", "BEGIN; COMMIT;",
])
def test_unmanaged_transaction_control_or_unterminated_sql_is_rejected(source):
    with pytest.raises(MigrationError):
        _transaction_body(source)


def test_missing_or_duplicate_schema_version_is_rejected_across_categories(schema_directory):
    first = schema_directory / SCHEMA_FILES[0]
    duplicate = schema_directory / "content/0001_duplicate.sql"
    duplicate.write_bytes(first.read_bytes())
    with pytest.raises(MigrationError, match="unique and consecutive"):
        load_migrations(schema_directory)
    duplicate.unlink()
    first.unlink()
    with pytest.raises(MigrationError, match="unique and consecutive"):
        load_migrations(schema_directory)


def test_cli_requires_only_current_database_variable_and_hides_connection_details(monkeypatch, capsys):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("MANJI_DATABASE_URL", "old-app-must-not-be-used")
    assert main([]) == 1
    assert capsys.readouterr().err == "DATABASE_URL is required\n"
    monkeypatch.setenv("DATABASE_URL", "private-database-password")

    def unavailable(*args, **kwargs):
        raise psycopg.OperationalError("private-database-password")

    monkeypatch.setattr("src.common.migrate.psycopg.connect", unavailable)
    for command in ("check", "plan"):
        assert main([command]) == 1
        assert "private-database-password" not in capsys.readouterr().err


def test_plan_is_read_only_for_empty_and_initialized_databases(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        with connection.transaction():
            connection.execute("SET TRANSACTION READ ONLY")
            assert plan_migrations(connection) == current_versions()
            assert connection.execute("SELECT to_regclass('src_schema_migrations')").fetchone() == (None,)
        apply_migrations(connection)
        ledger = connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall()
        with connection.transaction():
            connection.execute("SET TRANSACTION READ ONLY")
            assert plan_migrations(connection) == []
        assert connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall() == ledger


def test_fresh_schema_creates_empty_business_tables_and_repeat_does_not_write(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        with pytest.raises(MigrationError, match="not initialized"):
            check_schema(connection)
        assert apply_migrations(connection) == current_versions()
        ledger = connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall()
        assert len(ledger) == len(load_migrations())
        assert tuple(row[1] for row in ledger) == SCHEMA_FILES
        tables = connection.execute(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        ).fetchall()
        assert {row[0] for row in tables} == BUSINESS_TABLES | {"src_schema_migrations", "birth_decade_options"}
        assert connection.execute(
            "SELECT birth_decade FROM birth_decade_options ORDER BY birth_decade"
        ).fetchall() == [(50,), (60,), (70,)]
        assert connection.execute("SELECT to_regclass('interview_context_id_migration_backup')").fetchone() == (None,)
        for table in BUSINESS_TABLES:
            assert connection.execute(sql.SQL("SELECT COUNT(*) FROM {}").format(sql.Identifier(table))).fetchone() == (0,)
        foreign_keys = connection.execute(
            "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
            "WHERE conrelid = 'story'::regclass AND contype = 'f'",
        ).fetchall()
        assert (
            "FOREIGN KEY (life_event_id) REFERENCES life_events(id) ON DELETE RESTRICT",
        ) in foreign_keys

        user_id = connection.execute(
            "INSERT INTO users (username, password) VALUES ('synthetic', 'synthetic-hash') RETURNING id",
        ).fetchone()[0]
        connection.execute(
            "INSERT INTO story (user_id, title, body) VALUES (%s, '已有标题', '已有正文')", (user_id,),
        )
        before = connection.execute("SELECT * FROM story").fetchall()
        assert apply_migrations(connection) == []
        assert connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall() == ledger
        assert connection.execute("SELECT * FROM story").fetchall() == before
        assert connection.execute("SELECT COUNT(*) FROM chapter").fetchone() == (0,)
        with connection.transaction():
            connection.execute("SET TRANSACTION READ ONLY")
            check_schema(connection)


def test_chapter_and_topic_defaults_and_required_description_and_relationship(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        for table, expected_columns in {
            "chapter": {"id", "title", "sort_order", "is_enabled", "birth_decade", "volume_title", "decade_title", "template_key"},
            "topic": {"id", "chapter_id", "title", "description", "sort_order", "is_enabled", "section_title", "owner_user_id", "template_key", "source"},
        }.items():
            columns = connection.execute(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_schema = 'public' AND table_name = %s", (table,),
            ).fetchall()
            assert {row[0] for row in columns} == expected_columns

        chapter_id, sort_order, is_enabled = connection.execute(
            "INSERT INTO chapter (title) VALUES ('童年') RETURNING id, sort_order, is_enabled",
        ).fetchone()
        assert chapter_id > 0
        assert (sort_order, is_enabled) == (0, True)
        topic_id, sort_order, is_enabled = connection.execute(
            "INSERT INTO topic (chapter_id, title, description) VALUES (%s, '童年的家', '讲讲小时候住过的家') "
            "RETURNING id, sort_order, is_enabled", (chapter_id,),
        ).fetchone()
        assert topic_id > 0
        assert (sort_order, is_enabled) == (0, True)

        with pytest.raises(psycopg.errors.NotNullViolation), connection.transaction():
            connection.execute(
                "INSERT INTO topic (chapter_id, title) VALUES (%s, '缺少介绍')", (chapter_id,),
            )
        for description, error in [
            (None, psycopg.errors.NotNullViolation),
            ("", psycopg.errors.CheckViolation),
            ("   ", psycopg.errors.CheckViolation),
        ]:
            with pytest.raises(error), connection.transaction():
                connection.execute(
                    "INSERT INTO topic (chapter_id, title, description) VALUES (%s, '无效介绍', %s)",
                    (chapter_id, description),
                )
        with pytest.raises(psycopg.errors.ForeignKeyViolation), connection.transaction():
            connection.execute(
                "INSERT INTO topic (chapter_id, title, description) VALUES (%s, '无效章节', '卡片介绍')",
                (chapter_id + 1,),
            )
        with pytest.raises((psycopg.errors.ForeignKeyViolation, psycopg.errors.RestrictViolation)), connection.transaction():
            connection.execute("DELETE FROM chapter WHERE id = %s", (chapter_id,))
        assert connection.execute(
            "SELECT chapter_id FROM topic WHERE id = %s", (topic_id,),
        ).fetchone() == (chapter_id,)
        assert set(connection.execute(
            "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
            "WHERE conrelid = 'topic'::regclass AND contype = 'f'",
        ).fetchall()) == {
            ("FOREIGN KEY (chapter_id) REFERENCES chapter(id) ON DELETE RESTRICT",),
            ("FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT",),
        }
        assert connection.execute(
            "SELECT owner_user_id, source FROM topic WHERE id = %s", (topic_id,)
        ).fetchone() == (None, "template")


def test_context_constraint_accepts_integer_ids_and_preserves_metadata(database_url):
    valid_contexts = [
        [], [context_message(1)],
        [context_message(1), context_message(2, source=1)],
        [context_message(9223372036854775807)],
    ]
    valid_contexts[2][0]["data"]["additional_kwargs"]["media_ids"] = [17]
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        user_id = connection.execute(
            "INSERT INTO users (username, password) VALUES ('synthetic', 'synthetic-hash') RETURNING id",
        ).fetchone()[0]
        for context in valid_contexts:
            assert connection.execute(
                "INSERT INTO interview_sessions (user_id, context) VALUES (%s, %s) RETURNING context",
                (user_id, Jsonb(context)),
            ).fetchone() == (context,)


def test_context_constraint_rejects_invalid_ids_and_dangling_references(database_url):
    invalid_contexts = [
        {}, [context_message("uuid-original")], [context_message("1")],
        [context_message(True)], [context_message(None)],
        [context_message(0)], [context_message(-1)], [context_message(1.5)],
        [context_message(9223372036854775808)],
        [context_message(1), context_message(1)],
        [context_message(1), context_message(2, source="1")],
        [context_message(1, source=2)],
        [{"type": "ai", "data": "broken"}],
    ]
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        user_id = connection.execute(
            "INSERT INTO users (username, password) VALUES ('synthetic', 'synthetic-hash') RETURNING id",
        ).fetchone()[0]
        original = [context_message(1)]
        session_id = connection.execute(
            "INSERT INTO interview_sessions (user_id, context) VALUES (%s, %s) RETURNING id",
            (user_id, Jsonb(original)),
        ).fetchone()[0]
        for invalid in invalid_contexts:
            with pytest.raises(psycopg.errors.CheckViolation), connection.transaction():
                connection.execute(
                    "UPDATE interview_sessions SET context = %s WHERE id = %s", (Jsonb(invalid), session_id),
                )
            assert connection.execute(
                "SELECT context FROM interview_sessions WHERE id = %s", (session_id,),
            ).fetchone() == (original,)


def test_nonempty_database_is_rejected_even_when_objects_are_in_another_schema(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute("CREATE SCHEMA old_app")
        connection.execute("CREATE TABLE old_app.users (id TEXT PRIMARY KEY)")
        connection.execute("INSERT INTO old_app.users VALUES ('existing-user')")
        with pytest.raises(MigrationError, match="non-empty database"):
            apply_migrations(connection)
        with connection.transaction():
            connection.execute("SET TRANSACTION READ ONLY")
            with pytest.raises(MigrationError, match="non-empty database"):
                plan_migrations(connection)
        assert connection.execute("SELECT * FROM old_app.users").fetchall() == [("existing-user",)]
        assert connection.execute("SELECT to_regclass('src_schema_migrations')").fetchone() == (None,)


def test_changed_schema_file_is_rejected_for_an_initialized_database(database_url, schema_directory):
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        ledger = connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall()
        first = schema_directory / SCHEMA_FILES[0]
        first.write_bytes(first.read_bytes() + b"\n-- changed schema file\n")
        with pytest.raises(MigrationError, match="checksum"):
            apply_migrations(connection, directory=schema_directory)
        with pytest.raises(MigrationError, match="checksum"):
            check_schema(connection, directory=schema_directory)
        with pytest.raises(MigrationError, match="checksum"):
            plan_migrations(connection, directory=schema_directory)
        assert connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall() == ledger


def test_failure_rolls_back_all_tables_function_and_ledger(database_url, schema_directory):
    final_file = schema_directory / SCHEMA_FILES[-1]
    final_file.write_text(final_file.read_text(encoding="utf-8") + "\nSELECT missing_column;\n", encoding="utf-8")
    with psycopg.connect(database_url, autocommit=True) as connection:
        with pytest.raises(psycopg.errors.UndefinedColumn):
            apply_migrations(connection, directory=schema_directory)
        assert connection.execute(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        ).fetchall() == []
        assert connection.execute("SELECT to_regprocedure('interview_context_ids_valid(jsonb)')").fetchone() == (None,)
        assert apply_migrations(connection) == current_versions()


@pytest.mark.parametrize("table", ["user_profiles", "life_events", "topic", "birth_decade_options", "story_memory_chunk"])
def test_schema_check_requires_application_tables(database_url, table):
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        connection.execute(sql.SQL("DROP TABLE {} CASCADE").format(sql.Identifier(table)))
        with pytest.raises(MigrationError, match="incomplete"):
            check_schema(connection)
        with pytest.raises(MigrationError, match="incomplete"):
            plan_migrations(connection)


@pytest.mark.parametrize("table,column", [
    ("story", "summary"), ("user_profiles", "profile_data"), ("life_events", "summary"),
    ("chapter", "is_enabled"), ("chapter", "decade_title"), ("topic", "description"),
    ("topic", "source"), ("user_basic_info", "real_name"), ("interview_sessions", "archived_without_story"),
    ("story_memory_chunk", "embedding"),
])
def test_schema_check_detects_missing_application_column(database_url, table, column):
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        connection.execute(sql.SQL("ALTER TABLE {} DROP COLUMN {} CASCADE").format(sql.Identifier(table), sql.Identifier(column)))
        with pytest.raises(MigrationError, match="incomplete"):
            check_schema(connection)


def test_concurrent_initializations_serialize_and_leave_business_tables_empty(database_url):
    def initialize():
        with psycopg.connect(database_url, autocommit=True) as connection:
            return apply_migrations(connection)

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: initialize(), range(2)))
    assert sorted(map(len, results)) == [0, len(load_migrations())]
    with psycopg.connect(database_url) as connection:
        assert connection.execute("SELECT COUNT(*) FROM chapter").fetchone() == (0,)


def test_cli_initialize_and_check_succeed(database_url, monkeypatch, capsys):
    monkeypatch.setenv("DATABASE_URL", database_url)
    assert main(["plan"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["pending_versions"] == current_versions()
    with psycopg.connect(database_url, autocommit=True) as connection:
        database, address, port = connection.execute(
            "SELECT current_database(), inet_server_addr()::text, inet_server_port()",
        ).fetchone()
        assert report == {"pending_versions": current_versions(), "topic_sync": True, "database": database,
                          "server_address": address, "server_port": port}
        assert connection.execute("SELECT to_regclass('src_schema_migrations')").fetchone() == (None,)
    assert main([]) == 0
    assert f'"{current_versions()[-1]}"' in capsys.readouterr().out
    for command in ("init", "migrate"):
        assert main([command]) == 0
        assert capsys.readouterr().out.strip() == '{"applied_versions": []}'
    assert main(["check"]) == 0
    assert capsys.readouterr().out.strip() == '{"schema_valid": true}'
    assert main(["plan"]) == 0
    assert json.loads(capsys.readouterr().out)["pending_versions"] == []


def test_incremental_revision_upgrade_preserves_existing_stories_and_history(database_url):
    from src.common.migrate import LEDGER_TABLE
    old_schema = load_migrations()[:8]
    with psycopg.connect(database_url, autocommit=True) as connection:
        with connection.transaction():
            connection.execute('CREATE TABLE src_schema_migrations (version TEXT PRIMARY KEY, filename TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)')
            for migration in old_schema:
                connection.execute(migration.sql, prepare=False)
                connection.execute('INSERT INTO src_schema_migrations(version,filename,checksum) VALUES (%s,%s,%s)',
                                   (migration.version, migration.filename, migration.checksum))
            user_id = connection.execute("INSERT INTO users(username,password) VALUES('upgrade-test','hash') RETURNING id").fetchone()[0]
            context = [context_message(1)]
            session_id = connection.execute('INSERT INTO interview_sessions(user_id,context) VALUES(%s,%s) RETURNING id',
                                            (user_id, Jsonb(context))).fetchone()[0]
            story_id = connection.execute("INSERT INTO story(user_id,title,body,source_session_id) VALUES(%s,'旧标题','旧正文',%s) RETURNING id",
                                          (user_id,str(session_id))).fetchone()[0]
        before = connection.execute('SELECT title,body,source_session_id,create_time FROM story WHERE id=%s',(story_id,)).fetchone()
        old_ledger = connection.execute('SELECT * FROM src_schema_migrations ORDER BY version').fetchall()
        assert apply_migrations(connection) == current_versions()[8:]
        assert connection.execute(
            "SELECT username, password, phone_e164 FROM users WHERE id = %s", (user_id,),
        ).fetchone() == ("upgrade-test", "hash", None)
        assert connection.execute('SELECT title,body,source_session_id,create_time FROM story WHERE id=%s',(story_id,)).fetchone() == before
        assert connection.execute('SELECT version,updated_time=create_time FROM story WHERE id=%s',(story_id,)).fetchone() == (1,True)
        assert connection.execute('SELECT context FROM interview_sessions WHERE id=%s',(session_id,)).fetchone() == (context,)
        assert connection.execute('SELECT * FROM src_schema_migrations ORDER BY version LIMIT 8').fetchall() == old_ledger
        assert connection.execute('SELECT COUNT(*) FROM story_revisions').fetchone() == (0,)
        assert connection.execute('SELECT COUNT(*) FROM biography').fetchone() == (0,)
        assert apply_migrations(connection) == []
        check_schema(connection)


def test_biography_upgrade_keeps_supplemented_stories_unchanged(database_url):
    original = {'title': '初稿标题', 'body': '初稿正文', 'chapter_id': None, 'photo_layout': [], 'version': 1}
    with psycopg.connect(database_url, autocommit=True) as connection:
        with connection.transaction():
            connection.execute('CREATE TABLE src_schema_migrations (version TEXT PRIMARY KEY, filename TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)')
            for migration in load_migrations()[:9]:
                connection.execute(migration.sql, prepare=False)
                connection.execute('INSERT INTO src_schema_migrations(version,filename,checksum) VALUES (%s,%s,%s)',
                                   (migration.version, migration.filename, migration.checksum))
            owner = connection.execute("INSERT INTO users(username,password) VALUES('biography-upgrade','hash') RETURNING id").fetchone()[0]
            story_id = connection.execute("INSERT INTO story(user_id,title,body,version) VALUES(%s,'新版标题','补充后的正文',2) RETURNING id", (owner,)).fetchone()[0]
            connection.execute(
                "INSERT INTO story_revisions(user_id,story_id,source_session_id,base_version,base_story,original_story,title,body,applied_version,status) "
                "VALUES(%s,%s,'supplement',1,%s,%s,'新版标题','补充后的正文',2,'completed')",
                (owner, story_id, Jsonb(original), Jsonb(original)),
            )
        before = connection.execute('SELECT * FROM story WHERE id=%s', (story_id,)).fetchone()
        revision = connection.execute('SELECT * FROM story_revisions WHERE story_id=%s', (story_id,)).fetchone()
        assert apply_migrations(connection) == current_versions()[9:]
        assert connection.execute('SELECT * FROM story WHERE id=%s', (story_id,)).fetchone() == before
        assert connection.execute('SELECT * FROM story_revisions WHERE story_id=%s', (story_id,)).fetchone() == revision
        assert connection.execute('SELECT COUNT(*) FROM biography').fetchone() == (0,)
        assert apply_migrations(connection) == []


def test_rtc_metadata_upgrade_preserves_existing_interview_and_story(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        with connection.transaction():
            # 保留历史 0010 -> 0011 升级检查，不依赖已移除的 RTC 服务。
            connection.execute(
                "CREATE TABLE src_schema_migrations (version TEXT PRIMARY KEY, filename TEXT NOT NULL, "
                "checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)",
            )
            for migration in load_migrations()[:10]:
                connection.execute(migration.sql, prepare=False)
                connection.execute(
                    "INSERT INTO src_schema_migrations(version, filename, checksum) VALUES (%s, %s, %s)",
                    (migration.version, migration.filename, migration.checksum),
                )
            owner = connection.execute(
                "INSERT INTO users (username, password) VALUES ('rtc-upgrade', 'hash') RETURNING id",
            ).fetchone()[0]
            chapter = connection.execute(
                "INSERT INTO chapter (title) VALUES ('童年') RETURNING id",
            ).fetchone()[0]
            session = connection.execute(
                "INSERT INTO interview_sessions (user_id) VALUES (%s) RETURNING *", (owner,),
            ).fetchone()
            story = connection.execute(
                "INSERT INTO story (user_id, title, body, chapter_id) VALUES (%s, '旧标题', '旧正文', %s) RETURNING *",
                (owner, chapter),
            ).fetchone()
        assert apply_migrations(connection) == current_versions()[10:]
        assert connection.execute("SELECT * FROM interview_sessions").fetchall() == [(*session, False)]
        assert connection.execute("SELECT * FROM story").fetchall() == [story]
        assert connection.execute("SELECT COUNT(*) FROM rtc_calls").fetchone() == (0,)
        assert apply_migrations(connection) == []
        check_schema(connection)

        # 当前服务不使用 RTC 表；历史迁移仍保留，就绪检查不再依赖该表。
        connection.execute("DROP TABLE rtc_calls")
        check_schema(connection)


def test_phone_is_optional_unique_and_preserves_required_password(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        connection.execute(
            "INSERT INTO users (username, password, phone_e164) VALUES "
            "('legacy1', 'hash', NULL), ('legacy2', 'hash', NULL), ('mobile', 'hash', '+8613800000001')"
        )
        insert = "INSERT INTO users (username, password, phone_e164) VALUES ('another', %s, %s)"
        with pytest.raises(psycopg.errors.UniqueViolation):
            connection.execute(insert, ("hash", "+8613800000001"))
        with pytest.raises(psycopg.errors.CheckViolation):
            connection.execute(insert, ("hash", "invalid"))
        with pytest.raises(psycopg.errors.NotNullViolation):
            connection.execute(insert, (None, "+8613800000002"))


def test_catalog_upgrade_from_0013_preserves_existing_rows_and_plan_does_not_write(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        with connection.transaction():
            connection.execute(
                "CREATE TABLE src_schema_migrations (version TEXT PRIMARY KEY, filename TEXT NOT NULL, "
                "checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)",
            )
            for migration in load_migrations()[:13]:
                connection.execute(migration.sql, prepare=False)
                connection.execute(
                    "INSERT INTO src_schema_migrations(version, filename, checksum) VALUES (%s, %s, %s)",
                    (migration.version, migration.filename, migration.checksum),
                )
            owner = connection.execute(
                "INSERT INTO users(username,password) VALUES('catalog-upgrade','hash') RETURNING id",
            ).fetchone()[0]
            chapter = connection.execute(
                "INSERT INTO chapter(title,sort_order) VALUES('旧章节',7) RETURNING *",
            ).fetchone()
            topic = connection.execute(
                "INSERT INTO topic(chapter_id,title,description,sort_order) "
                "VALUES(%s,'旧话题','旧话题描述',9) RETURNING *", (chapter[0],),
            ).fetchone()
            story = connection.execute(
                "INSERT INTO story(user_id,title,body,chapter_id) VALUES(%s,'旧标题','旧正文',%s) RETURNING *",
                (owner, chapter[0]),
            ).fetchone()
        ledger = connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall()
        with connection.transaction():
            connection.execute("SET TRANSACTION READ ONLY")
            assert plan_migrations(connection) == current_versions()[13:]
        assert connection.execute("SELECT * FROM src_schema_migrations ORDER BY version").fetchall() == ledger
        assert connection.execute("SELECT * FROM chapter").fetchall() == [chapter]
        assert connection.execute("SELECT * FROM topic").fetchall() == [topic]
        assert apply_migrations(connection) == current_versions()[13:]
        assert connection.execute(
            "SELECT id,title,sort_order,is_enabled FROM chapter",
        ).fetchall() == [chapter]
        assert connection.execute(
            "SELECT id,chapter_id,title,description,sort_order,is_enabled FROM topic",
        ).fetchall() == [topic]
        assert connection.execute("SELECT * FROM story").fetchall() == [story]
        assert connection.execute("SELECT birth_decade,volume_title FROM chapter").fetchall() == [(None, None)]
        assert connection.execute("SELECT section_title,owner_user_id FROM topic").fetchall() == [(None, None)]
        assert connection.execute(
            "SELECT birth_decade,occupation,occupation_topic_keys FROM users WHERE id=%s", (owner,),
        ).fetchone() == (None, None, [])
        assert connection.execute("SELECT * FROM src_schema_migrations ORDER BY version LIMIT 13").fetchall() == ledger
        assert plan_migrations(connection) == []
        assert apply_migrations(connection) == []
        check_schema(connection)


def _install_previous_schema(connection, version):
    """安装旧结构和迁移记录，避免用当前版本的必需列校验旧结构。"""
    with connection.transaction():
        connection.execute(
            "CREATE TABLE src_schema_migrations (version TEXT PRIMARY KEY, filename TEXT NOT NULL, "
            "checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)",
        )
        for migration in load_migrations()[:version]:
            connection.execute(migration.sql, prepare=False)
            connection.execute(
                "INSERT INTO src_schema_migrations(version, filename, checksum) VALUES (%s, %s, %s)",
                (migration.version, migration.filename, migration.checksum),
            )


def test_gender_upgrade_preserves_existing_profiles_and_rejects_invalid_values(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        with connection.transaction():
            _install_previous_schema(connection, 16)
            owner = connection.execute(
                "INSERT INTO users(username,password,birth_decade,occupation,occupation_topic_keys) "
                "VALUES ('gender-upgrade','hash',60,'教师',ARRAY['60:教师']) RETURNING id",
            ).fetchone()[0]
        before = connection.execute("SELECT * FROM users WHERE id = %s", (owner,)).fetchone()
        assert plan_migrations(connection) == current_versions()[16:]
        assert apply_migrations(connection) == current_versions()[16:]
        assert connection.execute("SELECT * FROM users WHERE id = %s", (owner,)).fetchone() == (*before, None)
        for gender in ("male", "female", None):
            connection.execute("UPDATE users SET gender = %s WHERE id = %s", (gender, owner))
            assert connection.execute("SELECT gender FROM users WHERE id = %s", (owner,)).fetchone() == (gender,)
        for gender in ("", "unknown", "男"):
            with pytest.raises(psycopg.errors.CheckViolation):
                connection.execute("UPDATE users SET gender = %s WHERE id = %s", (gender, owner))
        assert apply_migrations(connection) == []
        assert connection.execute("SELECT * FROM users WHERE id = %s", (owner,)).fetchone() == (*before, None)
        check_schema(connection)


def test_stage_title_upgrade_renames_each_cohort_in_place(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 17)
        old_chapters = connection.execute(
            "INSERT INTO chapter (birth_decade, sort_order, title, volume_title) VALUES "
            "(50, 6, '零零年代卷', '知命沉淀'), (60, 5, '零零年代卷', '知命前后'), "
            "(70, 4, '零零年代卷', '中年进击'), (NULL, 4, '零零年代卷', NULL) "
            "RETURNING id, birth_decade, sort_order, volume_title"
        ).fetchall()
        chapter_id = old_chapters[0][0]
        topic = connection.execute(
            "INSERT INTO topic (chapter_id, title, description) VALUES (%s, '旧话题', '旧描述') RETURNING *",
            (chapter_id,),
        ).fetchone()
        owner = connection.execute(
            "INSERT INTO users (username, password) VALUES ('author', 'hash') RETURNING id"
        ).fetchone()[0]
        story = connection.execute(
            "INSERT INTO story (user_id, title, body, chapter_id) VALUES (%s, '故事', '正文', %s) RETURNING *",
            (owner, chapter_id),
        ).fetchone()

        assert apply_migrations(connection) == current_versions()[17:]
        titles = {50: "五十岁前后", 60: "四十岁前后", 70: "三十岁前后", None: "零零年代卷"}
        assert connection.execute(
            "SELECT id, birth_decade, sort_order, volume_title, title FROM chapter ORDER BY id"
        ).fetchall() == [(*row, titles[row[1]]) for row in sorted(old_chapters)]
        assert connection.execute("SELECT * FROM topic").fetchall() == [(*topic, None, "template")]
        assert connection.execute("SELECT * FROM story").fetchall() == [story]
        assert apply_migrations(connection) == []


def test_decade_labels_upgrade_preserves_ids_custom_labels_and_other_chapters(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 19)
        rows = connection.execute(
            "INSERT INTO chapter (birth_decade, title, volume_title, sort_order) VALUES "
            "(50, '晚年生活', '桑榆晚晴：一零年代后的晚年人生', 1), "
            "(60, '近些年', '二零年代卷', 2), "
            "(70, '童年', '稚岁初蒙：七十年代的童年底色', 30), "
            "(60, '童年', NULL, 15), (70, '少年', '我的校园', 5), "
            "(70, '特别回忆', NULL, 6), (NULL, '童年', '老家', 7) "
            "RETURNING id, title, sort_order"
        ).fetchall()
        assert plan_migrations(connection) == current_versions()[19:]
        query = "SELECT id, title, sort_order, volume_title FROM chapter ORDER BY id"
        with connection.transaction(force_rollback=True):
            connection.execute(load_migrations()[19].sql, prepare=False)
            labels = ["2010年至今", "2020年代", "1970年代", "1960年代", "我的校园", None, "老家"]
            assert connection.execute(query).fetchall() == [(*row, label) for row, label in zip(rows, labels)]

        assert apply_migrations(connection) == current_versions()[19:]
        restored = [
            "桑榆晚晴：一零年代后的晚年人生", "晚年回望：二零年代以后的人生",
            "稚岁初蒙：七十年代的童年底色", "童年初记：六十年代的社会启蒙", "我的校园", None, "老家",
        ]
        assert connection.execute(query).fetchall() == [(*row, label) for row, label in zip(rows, restored)]
        assert apply_migrations(connection) == []
        check_schema(connection)


def test_template_keys_bind_existing_public_rows_by_content(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 20)
        owner = connection.execute(
            "INSERT INTO users (username, password) VALUES ('author', 'hash') RETURNING id"
        ).fetchone()[0]
        chapters = connection.execute(
            "INSERT INTO chapter (birth_decade, title, sort_order) VALUES "
            "(NULL, '童年', 1), (70, '自建章节', 2), (70, '童年', 99) RETURNING id"
        ).fetchall()
        childhood = chapters[2][0]
        rows = connection.execute(
            "INSERT INTO topic (chapter_id, section_title, title, description, sort_order, owner_user_id) VALUES "
            "(%s, '第一节 出生与家庭起点', '姓名的由来与时代印记', '已有描述', 1, NULL), "
            "(%s, '第一节 出生与家庭起点', '出生的时代场景', '个性化描述', 2, %s), "
            "(%s, '第一节 出生与家庭起点', '我的自定义话题', '已有描述', 3, NULL), "
            "(%s, '第一节 出生与家庭起点', '出生的时代场景', '已有描述', 99, NULL) "
            "RETURNING id, chapter_id, title, description, sort_order, owner_user_id",
            (childhood, childhood, owner, childhood, childhood),
        ).fetchall()
        story = connection.execute(
            "INSERT INTO story (user_id, title, body, chapter_id) VALUES (%s, '故事', '正文', %s) RETURNING *",
            (owner, childhood),
        ).fetchone()
        assert apply_migrations(connection) == current_versions()[20:]
        assert connection.execute("SELECT id, template_key FROM chapter ORDER BY id").fetchall() == [
            (*chapters[0], None), (*chapters[1], None), (childhood, "c70_001"),
        ]
        assert connection.execute(
            "SELECT id, chapter_id, title, description, sort_order, owner_user_id, template_key FROM topic ORDER BY id"
        ).fetchall() == [(*row, key) for row, key in zip(rows, ["t70_002", None, None, "t70_001"])]
        assert connection.execute("SELECT * FROM story").fetchall() == [story]
        with pytest.raises(psycopg.errors.UniqueViolation):
            connection.execute("UPDATE chapter SET template_key = 'c70_001' WHERE id = %s", chapters[1])
        with pytest.raises(psycopg.errors.UniqueViolation):
            connection.execute("UPDATE topic SET template_key = 't70_001' WHERE id = %s", (rows[2][0],))
        assert apply_migrations(connection) == []


def test_birth_decade_options_apply_to_accounts_chapters_and_basic_info(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 22)
        owner = connection.execute(
            "INSERT INTO users (username, password, birth_decade) VALUES ('member', 'hash', 70) RETURNING id"
        ).fetchone()[0]
        connection.execute("INSERT INTO chapter (title, birth_decade) VALUES ('童年', 70)")
        connection.execute(
            "INSERT INTO user_basic_info (user_id, birth_decade, gender, occupation) VALUES (%s, 70, 'male', '教师')",
            (owner,),
        )
        assert apply_migrations(connection) == current_versions()[22:]
        tables = ["users", "chapter", "user_basic_info"]
        update = sql.SQL("UPDATE {} SET birth_decade = 80 RETURNING birth_decade")
        for table in tables:
            with pytest.raises(psycopg.errors.ForeignKeyViolation):
                connection.execute(update.format(sql.Identifier(table)))
        connection.execute("INSERT INTO birth_decade_options (birth_decade) VALUES (80)")
        for table in tables:
            assert connection.execute(update.format(sql.Identifier(table))).fetchall() == [(80,)]
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            connection.execute("DELETE FROM birth_decade_options WHERE birth_decade = 80")


def test_topic_source_backfill_legacy_writes_and_manual_ownership(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 23)
        owner = connection.execute(
            "INSERT INTO users (username, password) VALUES ('member', 'hash') RETURNING id"
        ).fetchone()[0]
        chapter = connection.execute("INSERT INTO chapter (title) VALUES ('童年') RETURNING id").fetchone()[0]
        legacy_insert = "INSERT INTO topic (chapter_id, title, description, owner_user_id) VALUES (%s, %s, '描述', %s)"
        connection.execute(legacy_insert, (chapter, "通用话题", None))
        connection.execute(legacy_insert, (chapter, "职业话题", owner))
        assert apply_migrations(connection) == current_versions()[23:]
        assert connection.execute("SELECT title, source, owner_user_id FROM topic ORDER BY id").fetchall() == [
            ("通用话题", "template", None), ("职业话题", "occupation", owner),
        ]
        assert connection.execute(
            legacy_insert + " RETURNING source", (chapter, "旧版职业补题", owner)
        ).fetchone() == ("occupation",)
        insert = (
            "INSERT INTO topic (chapter_id, title, description, source, owner_user_id, template_key) "
            "VALUES (%s, '新话题', '描述', %s, %s, %s) RETURNING source"
        )
        for source in ("occupation", "manual"):
            assert connection.execute(insert, (chapter, source, owner, None)).fetchone() == (source,)
        for values in [
            ("template", owner, None), ("occupation", None, None), ("manual", None, None),
            ("occupation", owner, "t70_001"), ("manual", owner, "t70_002"), ("unknown", owner, None),
        ]:
            with pytest.raises(psycopg.errors.CheckViolation):
                connection.execute(insert, (chapter, *values))


def test_basic_info_upgrade_preserves_users_without_creating_profiles(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 18)
        connection.execute(
            "INSERT INTO users (username, password, birth_decade, gender, occupation) VALUES "
            "('complete', 'hash', 70, 'female', '教师'), ('partial', 'hash', 60, NULL, NULL)"
        )
        before = connection.execute("SELECT * FROM users ORDER BY id").fetchall()
        assert plan_migrations(connection) == current_versions()[18:]
        assert apply_migrations(connection) == current_versions()[18:]
        assert connection.execute("SELECT * FROM users ORDER BY id").fetchall() == before
        assert connection.execute("SELECT * FROM user_basic_info").fetchall() == []
        assert apply_migrations(connection) == []
        check_schema(connection)


def test_basic_info_enforces_required_fields_and_one_row_per_user(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        apply_migrations(connection)
        owner = connection.execute(
            "INSERT INTO users (username, password) VALUES ('member', 'hash') RETURNING id"
        ).fetchone()[0]
        insert = "INSERT INTO user_basic_info (user_id, birth_decade, gender, occupation) VALUES (%s, %s, %s, %s)"
        for values in [(None, 'male', '教师'), (70, None, '教师'), (70, 'male', None)]:
            with pytest.raises(psycopg.errors.NotNullViolation):
                connection.execute(insert, (owner, *values))
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            connection.execute(insert, (owner, 80, 'male', '教师'))
        for values in [(70, 'unknown', '教师'), (70, 'male', ''), (70, 'male', '   ')]:
            with pytest.raises(psycopg.errors.CheckViolation):
                connection.execute(insert, (owner, *values))
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            connection.execute(insert, (owner + 1, 50, 'female', '教师'))
        row = connection.execute(
            insert + " RETURNING real_name, created_at, updated_at", (owner, 70, 'male', '教师'),
        ).fetchone()
        assert row[0] is None and row[1] is not None and row[1] == row[2]
        rename = "UPDATE user_basic_info SET real_name = %s WHERE user_id = %s RETURNING real_name"
        assert connection.execute(rename, ("张建国", owner)).fetchone() == ("张建国",)
        with pytest.raises(psycopg.errors.CheckViolation):
            connection.execute(rename, ("  ", owner))
        assert connection.execute(rename, (None, owner)).fetchone() == (None,)
        with pytest.raises(psycopg.errors.UniqueViolation):
            connection.execute(insert, (owner, 60, 'female', '工人'))
        connection.execute("DELETE FROM users WHERE id = %s", (owner,))
        assert connection.execute("SELECT * FROM user_basic_info").fetchall() == []


def test_story_memory_upgrade_preserves_stories_and_enforces_chunk_constraints(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 27)
        (owner,), (other,) = connection.execute(
            "INSERT INTO users (username, password) VALUES ('member', 'hash'), ('other', 'hash') RETURNING id"
        ).fetchall()
        story_id = connection.execute(
            "INSERT INTO story (user_id, title, body) VALUES (%s, '进厂学徒', '周师傅借车给我。') RETURNING id",
            (owner,),
        ).fetchone()[0]
        before = connection.execute("SELECT * FROM story").fetchall()
        assert plan_migrations(connection) == current_versions()[27:]
        assert apply_migrations(connection) == current_versions()[27:]
        check_schema(connection)
        assert connection.execute("SELECT * FROM story").fetchall() == before
        assert connection.execute("SELECT * FROM story_memory_chunk").fetchall() == []

        insert = (
            "INSERT INTO story_memory_chunk (user_id, story_id, story_version, chunk_index, chunk_text, "
            "embedding_model, embedding) "
            "VALUES (%s, %s, 1, 0, '周师傅借车给我。', 'test', array_fill(1::real, ARRAY[512])) "
            "RETURNING id, create_time"
        )
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            connection.execute(insert, (other, story_id))
        chunk_id, created = connection.execute(insert, (owner, story_id)).fetchone()
        assert chunk_id > 0 and created.tzinfo is not None
        with pytest.raises(psycopg.errors.UniqueViolation):
            connection.execute(insert, (owner, story_id))

        update = sql.SQL("UPDATE story_memory_chunk SET {} = %s")
        for column, value in [
            ("story_version", 0), ("chunk_index", -1),
            ("chunk_text", " \n"), ("embedding_model", "\t"),
        ]:
            with pytest.raises(psycopg.errors.CheckViolation):
                connection.execute(update.format(sql.Identifier(column)), (value,))
        invalid_vectors = [[], [1.0] * 511, [1.0] * 513, [[1.0] * 256 for _ in range(2)], [0.0] * 512]
        for element in (None, float("nan"), float("inf"), float("-inf")):
            invalid_vectors.append([1.0] * 511 + [element])
        for vector in invalid_vectors:
            with pytest.raises(psycopg.errors.CheckViolation):
                connection.execute("UPDATE story_memory_chunk SET embedding = %s::real[]", (vector,))

        assert apply_migrations(connection) == []
        connection.execute("UPDATE story SET body = '哥哥借车给我。', version = version + 1 WHERE id = %s", (story_id,))
        assert connection.execute(
            "SELECT c.id, c.story_version, s.version FROM story_memory_chunk c JOIN story s ON s.id = c.story_id"
        ).fetchall() == [(chunk_id, 1, 2)]
        connection.execute("DELETE FROM story WHERE id = %s", (story_id,))
        assert connection.execute("SELECT * FROM story_memory_chunk").fetchall() == []


def test_remove_chunking_version_preserves_existing_story_memory(database_url):
    with psycopg.connect(database_url, autocommit=True) as connection:
        _install_previous_schema(connection, 28)
        connection.execute(
            "WITH owner AS (INSERT INTO users (username, password) VALUES ('member', 'hash') RETURNING id), "
            "source AS (INSERT INTO story (user_id, title, body, version) "
            "SELECT id, '婚礼', '哥哥借车给我。', 3 FROM owner RETURNING user_id, id, version, body) "
            "INSERT INTO story_memory_chunk (user_id, story_id, story_version, chunk_index, chunk_text, "
            "embedding_model, chunking_version, embedding) "
            "SELECT user_id, id, version, 0, body, 'test', 1, array_fill(1::real, ARRAY[512]) FROM source"
        )
        before = connection.execute(
            "SELECT to_jsonb(c) - 'chunking_version' FROM story_memory_chunk c"
        ).fetchone()[0]
        assert apply_migrations(connection) == current_versions()[28:]
        assert connection.execute("SELECT to_jsonb(c) FROM story_memory_chunk c").fetchone()[0] == before
        assert before["story_version"] == 3
        assert apply_migrations(connection) == []
        check_schema(connection)


def test_session_upgrade_grants_one_window_to_existing_members(database_url, schema_directory):
    for filename in SCHEMA_FILES[12:]:
        (schema_directory / filename).unlink()
    with psycopg.connect(database_url, autocommit=True) as connection:
        # Install the previous version with a representative ledger and users.
        connection.execute("CREATE TABLE src_schema_migrations (version TEXT PRIMARY KEY, filename TEXT NOT NULL, "
                           "checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)")
        for migration in load_migrations(schema_directory):
            connection.execute(migration.sql, prepare=False)
            connection.execute("INSERT INTO src_schema_migrations(version,filename,checksum) VALUES (%s,%s,%s)",
                               (migration.version, migration.filename, migration.checksum))
        connection.execute("INSERT INTO users(username,password,token,is_guest) VALUES "
                           "('member','hash','member-token',false),('guest','hash','guest-token',true),"
                           "('unused','hash',NULL,false)")
        assert apply_migrations(connection) == current_versions()[12:]
        assert connection.execute(
            "SELECT username, token, token_expires_at IS NULL FROM users ORDER BY id"
        ).fetchall() == [("member", "member-token", False), ("guest", "guest-token", True), ("unused", None, True)]
        expires = connection.execute("SELECT token_expires_at FROM users WHERE username='member'").fetchone()
        assert connection.execute(
            "SELECT %s BETWEEN statement_timestamp() + interval '720 hours' - interval '5 seconds' "
            "AND statement_timestamp() + interval '720 hours'", expires,
        ).fetchone() == (True,)
        assert apply_migrations(connection) == []
        assert connection.execute("SELECT token_expires_at FROM users WHERE username='member'").fetchone() == expires
        # Upgrading a legacy guest with the old application also starts the member period.
        connection.execute("UPDATE users SET is_guest = false WHERE username = 'guest'")
        assert connection.execute("SELECT token_expires_at > now() FROM users WHERE token='guest-token'").fetchone() == (True,)
