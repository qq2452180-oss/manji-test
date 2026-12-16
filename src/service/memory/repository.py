"""读取可索引的故事，核对版本并整篇替换记忆片段。"""

from dataclasses import dataclass

import psycopg
from psycopg.rows import dict_row

from ..story.scope import readable_story_sql


@dataclass(frozen=True)
class StoryForIndexing:
    title: str
    body: str
    version: int
    indexed_chunks: list[str]


def _indexed_chunks(conn, user_id: int, story_id: int, version: int, model: str) -> list[str]:
    """只返回版本和模型一致、段号连续的正文，避免读取向量。"""
    rows = conn.execute(
        """SELECT story_version, embedding_model, chunk_index, chunk_text
           FROM story_memory_chunk WHERE user_id = %s AND story_id = %s
           ORDER BY chunk_index""",
        (user_id, story_id),
    ).fetchall()
    chunks = []
    for i, (stored_version, stored_model, index, text) in enumerate(rows):
        if (stored_version, stored_model, index) != (version, model, i):
            return []
        chunks.append(text)
    return chunks


class MemoryRepository:
    def __init__(self, database_url: str) -> None:
        if not database_url:
            raise ValueError("缺少数据库连接配置")
        self._database_url = database_url

    def _connect(self):
        return psycopg.connect(self._database_url, connect_timeout=5)

    def get_story(self, user_id: int, story_id: int, *, model: str) -> StoryForIndexing | None:
        with self._connect() as conn:
            story = conn.execute(
                f"""SELECT s.title, s.body, s.version FROM story AS s
                    WHERE s.user_id = %s AND s.id = %s AND {readable_story_sql("s")}""",
                (user_id, story_id),
            ).fetchone()
            if not story:
                return None
            title, body, version = story
            indexed = _indexed_chunks(conn, user_id, story_id, version, model)
            return StoryForIndexing(title, body, version, indexed)

    def replace_chunks(
        self, user_id: int, story_id: int, *, version: int, model: str,
        chunks: list[str], vectors: list[list[float]],
    ) -> int:
        """写入前复核归属、可读性和故事版本，事务失败时保留旧索引。"""
        if not chunks or len(chunks) != len(vectors):
            raise ValueError("故事片段不能为空且必须与向量一一对应")
        with self._connect() as conn:
            conn.execute("SET LOCAL lock_timeout = '5s'")
            current = conn.execute(
                f"""SELECT s.id FROM story AS s
                    WHERE s.user_id = %s AND s.id = %s AND s.version = %s
                      AND {readable_story_sql("s")} FOR UPDATE OF s""",
                (user_id, story_id, version),
            ).fetchone()
            # 等待行锁期间，另一个任务可能已经写入了同一版。
            if not current or _indexed_chunks(conn, user_id, story_id, version, model) == chunks:
                return 0
            conn.execute(
                "DELETE FROM story_memory_chunk WHERE user_id = %s AND story_id = %s",
                (user_id, story_id),
            )
            with conn.cursor() as cur:
                cur.executemany(
                    """INSERT INTO story_memory_chunk
                           (user_id, story_id, story_version, chunk_index, chunk_text,
                            embedding_model, embedding)
                       VALUES (%s, %s, %s, %s, %s, %s, %s::real[])""",
                    [(user_id, story_id, version, i, text, model, vectors[i])
                     for i, text in enumerate(chunks)],
                )
        return len(chunks)

    def list_chunks(self, user_id: int, model: str) -> list[dict]:
        """查询用户当前有效的故事记忆片段。"""
        sql = f"""
            SELECT c.story_id, s.title, c.chunk_index, c.chunk_text, c.embedding
            FROM story_memory_chunk c
            JOIN story s ON c.story_id = s.id
            WHERE c.user_id = %s
              AND c.story_version = s.version
              AND c.embedding_model = %s
              AND {readable_story_sql("s")}
            ORDER BY c.story_id, c.chunk_index
        """
        with self._connect() as conn, conn.cursor(row_factory=dict_row) as cursor:
            return cursor.execute(sql, (user_id, model)).fetchall()
