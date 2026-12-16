"""在独立 PostgreSQL 测试库中验证单篇故事索引，向量均由本地函数提供。"""

from unittest.mock import Mock

import psycopg
from psycopg.types.json import Jsonb
import pytest

from src.common.migrate import apply_migrations
from src.service.memory import MemoryService
from src.service.story import StoryRepository
from src.tests.test_migrate import database_url  # noqa: F401


BODY = "我结婚那天，周师傅把自行车借给了我。"


def embed(texts):
    return [[1.0] + [0.0] * 511 for _ in texts]


@pytest.fixture
def stories(database_url):
    with psycopg.connect(database_url, autocommit=True) as db:
        apply_migrations(db)
        db.execute("SET lock_timeout = '2s'")
        (owner,), (other,) = db.execute(
            "INSERT INTO users(username, password) VALUES ('owner', 'hash'), ('other', 'hash') RETURNING id"
        ).fetchall()
        chapter = db.execute("INSERT INTO chapter(title) VALUES ('青年') RETURNING id").fetchone()[0]
        story = StoryRepository(database_url).create(owner, "进厂学徒", BODY, chapter_id=chapter)
        yield db, owner, other, story


def chunks(db, owner, story):
    return db.execute(
        "SELECT story_version, chunk_index, chunk_text FROM story_memory_chunk "
        "WHERE user_id = %s AND story_id = %s ORDER BY chunk_index", (owner, story),
    ).fetchall()


def test_foreign_and_unreadable_stories_never_reach_embedder(stories, database_url):
    db, owner, other, story = stories
    model = Mock(side_effect=embed)
    memory = MemoryService(database_url, model)
    assert memory.index_story(other, story) == 0
    db.execute("UPDATE story SET chapter_id = NULL WHERE id = %s", (story,))
    assert memory.index_story(owner, story) == 0
    model.assert_not_called()
    assert db.execute("SELECT count(*) FROM story_memory_chunk").fetchone() == (0,)


def test_same_version_skips_embedding_but_model_change_rebuilds(stories, database_url):
    db, owner, _, story = stories
    model = Mock(side_effect=embed)
    memory = MemoryService(database_url, model)
    assert memory.index_story(owner, story) == 1
    assert memory.index_story(owner, story) == 0
    model.assert_called_once_with(["进厂学徒\n" + BODY])
    assert chunks(db, owner, story) == [(1, 0, BODY)]
    db.execute("UPDATE story_memory_chunk SET embedding_model = 'old' WHERE story_id = %s", (story,))
    assert memory.index_story(owner, story) == 1
    assert db.execute(
        "SELECT embedding_model, embedding FROM story_memory_chunk WHERE user_id = %s AND story_id = %s",
        (owner, story),
    ).fetchall() == [("text-embedding-v4", embed([BODY])[0])]


def test_same_version_repairs_missing_and_mismatched_chunks(stories, database_url):
    db, owner, _, story = stories
    db.execute("UPDATE story SET body = %s WHERE id = %s", ("河" * 401, story))
    memory = MemoryService(database_url, embed)
    assert memory.index_story(owner, story) == 3
    expected = chunks(db, owner, story)
    db.execute("DELETE FROM story_memory_chunk WHERE story_id = %s AND chunk_index = 1", (story,))
    assert memory.index_story(owner, story) == 3
    assert chunks(db, owner, story) == expected
    db.execute("UPDATE story_memory_chunk SET chunk_text = '旧切法' WHERE story_id = %s", (story,))
    assert memory.index_story(owner, story) == 3
    assert chunks(db, owner, story) == expected


def test_shortening_global_story_replaces_all_chunks(stories, database_url):
    db, owner, _, _ = stories
    context = [{"type": "ai", "data": {"id": 1, "content": "开场", "additional_kwargs": {
        "interview_context": {"interview_scope": "global"},
    }}}]
    session = db.execute(
        "INSERT INTO interview_sessions(user_id, context) VALUES (%s, %s) RETURNING id",
        (owner, Jsonb(context)),
    ).fetchone()[0]
    repository = StoryRepository(database_url)
    story = repository.create(owner, "婚礼", BODY * 30, chapter_id=None, source_session_id=str(session))
    memory = MemoryService(database_url, embed)
    assert memory.index_story(owner, story) > 1
    repository.update_completed(owner, story, "婚礼", "哥哥借了车。", [], expected_version=1)
    assert memory.index_story(owner, story) == 1
    assert chunks(db, owner, story) == [(2, 0, "哥哥借了车。")]


@pytest.mark.parametrize("edited", [False, True], ids=["same-version", "newer-version"])
def test_late_embedding_does_not_replace_an_index_written_in_the_meantime(stories, database_url, edited):
    db, owner, _, story = stories
    memory = MemoryService(database_url, embed)

    def delayed_embed(texts):
        # 等待模型期间，另一个任务完成同版或新版索引。
        if edited:
            db.execute("UPDATE story SET body = '哥哥借了车。', version = version + 1 WHERE id = %s", (story,))
        assert memory.index_story(owner, story) == 1
        return embed(texts)

    assert MemoryService(database_url, delayed_embed).index_story(owner, story) == 0
    assert chunks(db, owner, story) == ([(2, 0, "哥哥借了车。")] if edited else [(1, 0, BODY)])


def test_invalid_vectors_and_missing_responses_are_rejected(stories, database_url):
    db, owner, _, story = stories
    for output in ([], [[1.0] * 511], [[0.0] * 512], [[float("nan")] * 512], [[float("inf")] * 512]):
        memory = MemoryService(database_url, Mock(return_value=output))
        with pytest.raises(ValueError):
            memory.index_story(owner, story)
        assert chunks(db, owner, story) == []


def test_failed_second_batch_leaves_no_partial_index(stories, database_url):
    db, owner, _, story = stories
    db.execute("UPDATE story SET body = %s, version = version + 1 WHERE id = %s", ("河" * 2001, story))
    model = Mock(side_effect=[embed(["河"] * 10), TimeoutError()])
    memory = MemoryService(database_url, model)
    with pytest.raises(TimeoutError):
        memory.index_story(owner, story)
    assert [len(call.args[0]) for call in model.call_args_list] == [10, 1]
    assert model.call_args.args[0] == ["进厂学徒\n河"]
    assert chunks(db, owner, story) == []
    model.side_effect = embed
    assert memory.index_story(owner, story) == 11
    assert len(chunks(db, owner, story)) == 11


def test_insert_failure_rolls_back_replacement_and_allows_retry(stories, database_url):
    db, owner, _, story = stories
    memory = MemoryService(database_url, embed)
    assert memory.index_story(owner, story) == 1
    db.execute("UPDATE story SET body = %s, version = version + 1 WHERE id = %s", (BODY * 30, story))
    db.execute("ALTER TABLE story_memory_chunk ADD CONSTRAINT reject_second CHECK (chunk_index <> 1)")
    with pytest.raises(psycopg.errors.CheckViolation):
        memory.index_story(owner, story)
    assert chunks(db, owner, story) == [(1, 0, BODY)]
    db.execute("ALTER TABLE story_memory_chunk DROP CONSTRAINT reject_second")
    count = memory.index_story(owner, story)
    assert count > 1
    assert [row[:2] for row in chunks(db, owner, story)] == [(2, i) for i in range(count)]
