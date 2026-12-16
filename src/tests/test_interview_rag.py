"""用本地 HTTP 替身检查千问工具调用和访谈历史。"""

from functools import partial
import json
from unittest.mock import Mock

import httpx
from langchain_core.messages import HumanMessage
import pytest

from src.langgraph.graph import build_graph
from src.langgraph.llm import qwen


@pytest.fixture
def interview(monkeypatch):
    requests = []
    replies = [{"content": "咱们先聊聊结婚那天吧。"}]

    def respond(request):
        requests.append(json.loads(request.content))
        message = {"role": "assistant", **replies.pop(0)}
        return httpx.Response(200, json={"choices": [{"index": 0, "message": message}]})

    monkeypatch.setenv("API_KEY", "offline")
    monkeypatch.setenv("BASE_URL", "https://offline.invalid/v1")
    memory = Mock()
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        monkeypatch.setattr(qwen, "ChatOpenAI", partial(qwen.ChatOpenAI, http_client=client))
        graph = build_graph(memory_service=memory)
        config = {"configurable": {"thread_id": "text-rag"}}
        graph.invoke({"user_id": 17, "interview_context": {"interview_scope": "global"}}, config)
        assert "tools" not in requests.pop()

        def ask(text, *responses):
            replies.extend(responses)
            return graph.invoke({"messages": [HumanMessage(id="2", content=text)]}, config)

        yield ask, requests, memory.search_memory


def tool_call(identifier, **args):
    return {"type": "function", "id": identifier, "function": {
        "name": "search_memory", "arguments": json.dumps(args, ensure_ascii=False),
    }}


def test_interview_without_tool_call_sends_only_one_request(interview):
    ask, requests, search = interview
    state = ask("那天一大早就出门了。", {"content": "出门后先去了哪儿？"})
    request, = requests
    assert "search_memory" in request["messages"][0]["content"]
    tool, = request["tools"]
    assert tool["function"]["name"] == "search_memory"
    assert list(tool["function"]["parameters"]["properties"]) == ["query"]
    assert state["assistant_text"] == "出门后先去了哪儿？"
    search.assert_not_called()


def test_interview_uses_one_memory_and_only_persists_the_reply(interview):
    ask, requests, search = interview
    search.return_value = {"title": "婚礼", "chunk_text": "周师傅把自行车借给了我。", "score": 0.88}
    state = ask("还记得谁借给我车吗？", {"tool_calls": [
        tool_call("a", query="婚礼 借车"), tool_call("b", query="自行车"),
    ]}, {"content": "您说过是周师傅。那天您骑车去了哪儿？"})
    search.assert_called_once_with(17, "婚礼 借车")
    first, second = requests
    assert "tools" not in second
    assert second["messages"][:-3] == first["messages"]
    results = second["messages"][-2:]
    assert [m["tool_call_id"] for m in results] == ["a", "b"]
    assert [json.loads(m["content"]) for m in results] == [
        {"matches": [{"title": "婚礼", "content": "周师傅把自行车借给了我。"}]}, {"matches": []},
    ]
    assert [m.content for m in state["messages"]] == [
        "咱们先聊聊结婚那天吧。", "还记得谁借给我车吗？", state["assistant_text"],
    ]
    assert not state["messages"][-1].tool_calls


@pytest.mark.parametrize("case", ["miss", "error", "other_user"])
def test_interview_continues_without_a_memory(interview, case):
    ask, requests, search = interview
    search.return_value = None
    if case == "error":
        search.side_effect = RuntimeError("向量服务异常")
    args = {"query": "婚礼 借车"}
    if case == "other_user":
        args["user_id"] = 23
    state = ask("谁借给我车？", {"tool_calls": [tool_call("a", **args)]}, {"content": "您还记得谁在场吗？"})
    assert state["assistant_text"] == "您还记得谁在场吗？"
    assert json.loads(requests[-1]["messages"][-1]["content"]) == {"matches": []}
    assert search.call_count == (0 if case == "other_user" else 1)
