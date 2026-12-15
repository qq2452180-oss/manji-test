"""离线演示与断言。所有故事、向量和 Seed 事件均为模拟数据。"""

import asyncio
import json
import logging
import unittest
from concurrent.futures import ThreadPoolExecutor
from time import sleep

from seed_memory import FC_EVENT, SeedRecall, StorySearch, build_opening


def global_data(user_id):
    assert user_id == 7
    return {"职业": "纺织工"}, [{"title": "进厂学徒"}], {"story_id": 9, "summary": "孩子入学"}


def rows(user_id):
    assert user_id == 7
    for index, (title, text, vector) in enumerate([
        ("上学路上", "上小学时，我每天跟哥哥走三里路。", [1, 0]),
        ("进厂学徒", "我结婚那天，厂里的老周把自行车借给了我。", [0, 1]),
    ]):
        yield dict(story_id=index, story_version=1, title=title, excerpt=text, embedding=vector)


def call(cid, query, **extra):
    return {"name": "search_memory", "call_id": cid,
            "arguments": json.dumps(dict(query=query, **extra), ensure_ascii=False)}


async def demo(pool):
    queries, sent = [], []

    def embed(query):
        queries.append(query)
        if query == "慢":
            sleep(0.15)
        if query == "故障":
            raise RuntimeError("模拟外部服务失败")
        return [1, 0] if "小学" in query else [0, 1] if "老周" in query else [-1, 0]

    async def send_if_live(items, valid):
        await asyncio.sleep(0)
        if valid():
            for item in items:
                assert item["role"] == "tool" and item["content"][0]["type"] == "input_text"
                hits = json.loads(item["content"][0]["text"])["matches"]
                sent.append((item["call_id"], [hit["title"] for hit in hits]))

    search = StorySearch(pool, embed, rows, min_score=0.9, timeout=0.05)
    ctx = build_opening(7, None, search=search, load_global=global_data)
    assert not queries and len(ctx["life_event_context"]["stories"]) == 1
    assert ctx["previous_story_id"] == 9 and ctx["user_profile"] and ctx["life_event_context"]["events"]
    empty = build_opening(7, None, search=search, load_global=lambda uid: ({}, [], None))
    assert empty["life_event_context"]["stories"] == [] and empty["previous_story_id"] is None
    print("全局首问 · 读取画像、经历、最近一篇摘要，检索 0 次")

    topic = dict(id=6, chapter_id=1, chapter_title="童年", title="我的小学", description="上学路上")
    chapter = build_opening(7, topic, search=search, load_global=None)
    assert set(chapter) == {"selected_topic", "opening_matches"}
    assert queries == ["童年 我的小学 上学路上"]
    assert chapter["opening_matches"][0]["title"] == "上学路上"
    print("章节首问 · 只带话题和一次检索结果《上学路上》")

    bridge = SeedRecall(7, search, send_if_live)
    bridge.dispatch({"type": "response.created"})
    assert len(queries) == 1
    event = {"type": FC_EVENT, "items": [call("a", "厂里 老周 结婚"), call("b", "无关")]}
    bridge.dispatch(event)
    bridge.dispatch(event)
    await asyncio.gather(*bridge.tasks)
    assert sent == [("a", ["进厂学徒"]), ("b", [])] and len(queries) == 3
    print("通话中 · 模拟 Seed 主动查老周，跨章节找到《进厂学徒》")

    bridge.dispatch({"type": FC_EVENT, "items": [call("c", "老周", user_id=9), call("d", "慢")]})
    await asyncio.gather(*bridge.tasks)
    assert sent[-2:] == [("c", []), ("d", [])] and len(queries) == 4
    bridge.dispatch({"type": FC_EVENT, "items": [call("e", "老周")]}, allow=False)
    await asyncio.gather(*bridge.tasks)
    assert sent[-1] == ("e", []) and len(queries) == 4
    bridge.dispatch({"type": FC_EVENT, "items": [call("f", "慢")]})
    await asyncio.sleep(0.005)
    bridge.invalidate()
    await asyncio.gather(*bridge.tasks)
    bridge.dispatch({"type": FC_EVENT, "items": [call("g", "老周")]})
    await bridge.close()
    assert len(sent) == 5
    assert search.search(7, "故障") == []
    fallback = build_opening(7, dict(topic, title="另一段回忆", description=""), search=search, load_global=None)
    assert fallback["opening_matches"] == []
    assert queries.count("童年 另一段回忆") == 1
    disabled = build_opening(7, topic, search=None, load_global=None)
    assert disabled["opening_matches"] == [] and queries.count("童年 我的小学 上学路上") == 1
    print("异常流程 · 重复事件、越权参数、超时、归属不明、打断、挂断和故障均通过")


if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=4) as worker_pool:
        with unittest.TestCase().assertLogs(level=logging.WARNING) as warnings:
            asyncio.run(demo(worker_pool))
        assert all("老周" not in entry for entry in warnings.output)
