"""编排故事记忆的入库和检索。"""

from math import hypot

from .chunking import split_story
from .embedding import MODEL, Embed, embed_texts
from .repository import MemoryRepository


class MemoryService:
    def __init__(self, database_url: str, embed: Embed) -> None:
        self._repository = MemoryRepository(database_url)
        self._embed = embed

    def index_story(self, user_id: int, story_id: int) -> int:
        """返回写入段数。不可读、空文、已索引或生成期间发生改稿时返回 0。"""
        story = self._repository.get_story(user_id, story_id, model=MODEL)
        if story is None:
            return 0
        chunks = split_story(story.body)
        if not chunks or chunks == story.indexed_chunks:
            return 0

        # 生成整篇向量时不持有数据库连接或行锁。标题只参与向量化。
        texts = [f"{story.title}\n{text}" for text in chunks]
        vectors = embed_texts(texts, self._embed)
        return self._repository.replace_chunks(
            user_id, story_id, version=story.version, model=MODEL, chunks=chunks, vectors=vectors,
        )

    def search_memory(self, user_id: int, query: str, min_score: float = 0.5) -> dict | None:
        """检索与当前讲述内容最相关的记忆。"""
        if not query.strip():
            return None

        chunks = self._repository.list_chunks(user_id, MODEL)
        if not chunks:
            return None

        query_vector = embed_texts([query], self._embed)[0]
        query_norm = hypot(*query_vector)

        for chunk in chunks:
            vector = chunk.pop("embedding")
            dot = sum(a * b for a, b in zip(query_vector, vector))
            chunk["score"] = dot / (query_norm * hypot(*vector))

        best = max(chunks, key=lambda item: item["score"])
        return best if best["score"] >= min_score else None
