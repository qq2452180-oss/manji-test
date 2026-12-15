"""慢记个人记忆接入示例。独立于业务代码，依赖由调用方注入，见同目录方案。"""

import asyncio
import json
import logging
from concurrent.futures import TimeoutError as SearchTimeout
from math import hypot

FC_EVENT = "response.function_call_arguments.done"
TOOL = {
    "type": "function",
    "name": "search_memory",
    "description": "查本人以前的故事。提到具体旧事、已有背景不足时可以主动查一次。",
    "parameters": {
        "type": "object",
        "properties": {"query": {"type": "string", "description": "讲述者提过的人物、地点或事件"}},
        "required": ["query"],
        "additionalProperties": False,
    },
}


def rank(query_vector, rows, min_score):
    """rows 只能来自已按本人、可读状态、版本、模型过滤的 SQL。"""
    qnorm = hypot(*query_vector)
    if not qnorm:
        return []
    candidates = []
    for row in rows:
        vector = row["embedding"]
        if len(vector) != len(query_vector):
            continue
        norm = hypot(*vector)
        if not norm:
            continue
        score = sum(x * y for x, y in zip(query_vector, vector)) / (qnorm * norm)
        if score >= min_score:
            candidates.append((score, row))
    hits, seen = [], set()
    for _, row in sorted(candidates, key=lambda pair: pair[0], reverse=True):
        text = row["excerpt"].strip()[:250]
        if not text or text in seen:
            continue
        seen.add(text)
        hits.append({"story_id": row["story_id"], "version": row["story_version"],
                     "title": row["title"][:60], "excerpt": text})
        if len(hits) == 2:
            break
    return hits


class StorySearch:
    """pool 是应用共用的有限线程池。embed 和 load_rows 均为同步函数。"""

    def __init__(self, pool, embed, load_rows, min_score, timeout=0.8):
        self.pool, self.embed, self.load_rows = pool, embed, load_rows
        self.min_score, self.timeout = min_score, timeout

    def _lookup(self, user_id, query):
        return rank(self.embed(query), self.load_rows(user_id), self.min_score)

    def search(self, user_id, query):
        """同步首问用。连接、SQL 和向量接口还要分别设置超时，禁用自动重试。"""
        try:
            job = self.pool.submit(self._lookup, user_id, query)
            return job.result(timeout=self.timeout)
        except SearchTimeout:
            job.cancel()
        except Exception:
            logging.warning("开场检索失败")
        return []

    async def search_async(self, user_id, query):
        """Seed 工具用。超时或取消不会阻塞 WebSocket 的读取循环。"""
        try:
            job = asyncio.get_running_loop().run_in_executor(self.pool, self._lookup, user_id, query)
            return await asyncio.wait_for(job, timeout=self.timeout)
        except Exception:
            logging.warning("语音检索超时或失败")
            return []


def build_opening(user_id, topic, *, search, load_global):
    """仅在新建普通访谈或照片访谈时调用。topic 由后端目录服务校验。"""
    if topic is not None:
        query = " ".join(topic.get(k) or "" for k in ("chapter_title", "title", "description"))
        hits = search.search(user_id, query.strip()[:500]) if search else []
        return {"selected_topic": dict(topic), "opening_matches": hits}

    # load_global 复用本次 get_opening_history 的结果，过滤失效的 previous_story。
    profile, events, previous = load_global(user_id)
    recent = previous if previous and (previous.get("summary") or "").strip() else None
    return {
        "interview_scope": "global", "selected_topic": None,
        "user_profile": profile or {},
        "previous_story_id": recent["story_id"] if recent else None,
        "life_event_context": {"events": events, "stories": [recent] if recent else []},
    }


class SeedRecall:
    """每条已鉴权连接单独创建。send_if_live(items, valid) 必须在写锁内检查 valid()。"""

    def __init__(self, user_id, search, send_if_live):
        self.user_id, self.search, self.send_if_live = user_id, search, send_if_live
        self.seen, self.tasks = set(), set()
        self.generation, self.remaining, self.closed = 0, 5000, False
        self.slots = asyncio.Semaphore(2)

    def dispatch(self, event, *, allow=True):
        """由唯一 reader 同步登记。跨轮归属有歧义时传 allow=False。"""
        if self.closed or event.get("type") != FC_EVENT:
            return
        batch = []
        items = event.get("items")
        if not isinstance(items, list):
            return
        for item in items:
            cid = item.get("call_id") if isinstance(item, dict) else None
            if isinstance(cid, str) and cid and cid not in self.seen:
                self.seen.add(cid)
                batch.append(item)
        if batch:
            task = asyncio.create_task(self._reply(batch, self.generation, allow))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    async def _one(self, item):
        try:
            args = json.loads(item.get("arguments", ""))
        except (ValueError, TypeError):
            return []
        if item.get("name") != TOOL["name"] or not isinstance(args, dict) or set(args) != {"query"}:
            return []
        query = args["query"]
        if not isinstance(query, str) or not 1 <= len(query.strip()) <= 100:
            return []
        if self.slots.locked() or not self.remaining:
            return []
        async with self.slots:
            return await self.search.search_async(self.user_id, query.strip())

    async def _reply(self, batch, generation, allow):
        def valid():
            return not self.closed and generation == self.generation

        if not valid():
            return
        if allow:
            results = await asyncio.gather(*(self._one(item) for item in batch), return_exceptions=True)
        else:
            results = [[] for _ in batch]
        if not valid():
            return
        items = []
        for item, hits in zip(batch, results):
            matches = []
            if not isinstance(hits, list):
                hits = []
            for hit in hits:
                size = len(hit["excerpt"])
                if size <= self.remaining:
                    self.remaining -= size
                    matches.append(hit)
            text = json.dumps({"matches": matches}, ensure_ascii=False)
            items.append({"type": "message", "role": "tool", "call_id": item["call_id"],
                          "content": [{"type": "input_text", "text": text}]})
        try:
            await self.send_if_live(items, valid)
        except Exception:
            logging.warning("Seed 工具结果发送失败")

    def invalidate(self):
        """只在打断或确定用户已开启下一轮时调用，不能把工具后的续答当新轮。"""
        self.generation += 1

    def stop(self):
        """用户挂断时立即禁发，保留现有语音尾帧处理。"""
        self.closed = True

    async def close(self):
        self.stop()
        pending = list(self.tasks)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
