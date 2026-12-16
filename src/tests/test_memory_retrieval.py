"""在隔离 PostgreSQL 中验证记忆检索，使用固定向量控制候选分数。"""

from psycopg.types.json import Jsonb
import pytest

from src.service.memory import MemoryService
from src.service.story import StoryRepository
from src.tests.test_migrate import database_url  # noqa: F401
from src.tests.test_story_memory import BODY, chunks, stories  # noqa: F401


QUERY = "办喜事那天谁把车借给我了？"


def embed(texts):
    # 与查询的余弦相似度分别为 0.8、0.6 和 1。练车片段有更大的点积。
    def vector(text):
        if "周师傅" in text:
            return [4.0, 3.0]
        if "练车" in text:
            return [9.0, 12.0]
        return [1.0, 0.0]

    return [vector(text) + [0.0] * 510 for text in texts]


def test_higher_scoring_story_with_same_title_cannot_cross_accounts(stories, database_url):
    db, owner, other, story = stories
    chapter = db.execute("SELECT chapter_id FROM story WHERE id = %s", (story,)).fetchone()[0]
    foreign = StoryRepository(database_url).create(other, "进厂学徒", "王师傅借的车。", chapter_id=chapter)
    memory = MemoryService(database_url, embed)
    assert memory.index_story(other, foreign) == 1
    assert memory.search_memory(owner, QUERY) is None
    assert memory.index_story(owner, story) == 1
    assert chunks(db, owner, story) == [(1, 0, BODY)]
    assert memory.search_memory(owner, QUERY) == {
        "story_id": story, "chunk_index": 0,
        "title": "进厂学徒", "chunk_text": BODY, "score": pytest.approx(0.8),
    }
    assert memory.search_memory(other, QUERY)["story_id"] == foreign
    assert memory.search_memory(owner, QUERY, min_score=0.8)["story_id"] == story
    assert memory.search_memory(owner, QUERY, min_score=0.9) is None


def test_ranking_uses_cosine_then_story_and_chunk_order(stories, database_url):
    db, owner, _, story = stories
    chapter = db.execute("INSERT INTO chapter(title) VALUES ('婚礼') RETURNING id").fetchone()[0]
    repo = StoryRepository(database_url)
    body = "练车" * 90 + "\n" + "甲" * 180 + "\n" + "乙" * 180
    earlier = repo.create(owner, "借车", body, chapter_id=chapter)
    later = repo.create(owner, "婚宴", "哥哥借的车。", chapter_id=chapter)
    memory = MemoryService(database_url, embed)
    # 倒序入库以排除按自增主键决定平分顺序的实现。
    assert memory.index_story(owner, later) == 1
    assert memory.index_story(owner, earlier) == 3
    assert memory.index_story(owner, story) == 1
    hit = memory.search_memory(owner, QUERY)
    assert (hit["story_id"], hit["chunk_index"], hit["chunk_text"]) == (earlier, 1, "甲" * 180)

    # 排名前排除不可读及旧模型的高分片段，仍能命中其他章节的有效片段。
    db.execute("UPDATE story SET chapter_id = NULL WHERE id = %s", (earlier,))
    assert memory.search_memory(owner, QUERY)["story_id"] == later
    db.execute("UPDATE story_memory_chunk SET embedding_model = 'old' WHERE story_id = %s", (later,))
    assert memory.search_memory(owner, QUERY)["story_id"] == story


def test_global_story_edit_hides_old_index_until_rebuilt(stories, database_url):
    db, owner, _, _ = stories
    context = [{"type": "ai", "data": {"id": 1, "content": "开场", "additional_kwargs": {
        "interview_context": {"interview_scope": "global"},
    }}}]
    session = db.execute(
        "INSERT INTO interview_sessions(user_id, context) VALUES (%s, %s) RETURNING id",
        (owner, Jsonb(context)),
    ).fetchone()[0]
    repo = StoryRepository(database_url)
    story = repo.create(owner, "婚礼", BODY, chapter_id=None, source_session_id=str(session))
    memory = MemoryService(database_url, embed)
    assert memory.index_story(owner, story) == 1
    assert memory.search_memory(owner, QUERY)["chunk_text"] == BODY
    repo.update_completed(owner, story, "婚礼改稿", "哥哥借的车。", [], expected_version=1)
    assert memory.search_memory(owner, QUERY) is None
    assert memory.index_story(owner, story) == 1
    assert chunks(db, owner, story) == [(2, 0, "哥哥借的车。")]
    hit = memory.search_memory(owner, QUERY)
    assert (hit["story_id"], hit["title"], hit["chunk_text"]) == (story, "婚礼改稿", "哥哥借的车。")


def test_edit_during_search_invalidates_old_chunks_for_subsequent_queries(stories, database_url):
    db, owner, _, story = stories
    memory = MemoryService(database_url, embed)
    assert memory.index_story(owner, story) == 1

    def edit_during_query_embedding(texts):
        # 候选片段已经读出，在生成查询向量期间通过另一条连接提交改稿。
        assert texts == [QUERY]
        StoryRepository(database_url).update_completed(
            owner, story, "婚礼改稿", "哥哥借的车。", [], expected_version=1,
        )
        return embed(texts)

    in_flight = MemoryService(database_url, edit_during_query_embedding).search_memory(owner, QUERY)
    assert db.execute("SELECT version FROM story WHERE id = %s", (story,)).fetchone() == (2,)
    # 当前请求可能返回改稿前的快照，标题和正文必须属于同一版。
    if in_flight is not None:
        assert (in_flight["story_id"], in_flight["title"], in_flight["chunk_text"]) == (story, "进厂学徒", BODY)
    assert memory.search_memory(owner, QUERY) is None
    assert memory.index_story(owner, story) == 1
    hit = memory.search_memory(owner, QUERY)
    assert (hit["story_id"], hit["title"], hit["chunk_text"]) == (story, "婚礼改稿", "哥哥借的车。")
