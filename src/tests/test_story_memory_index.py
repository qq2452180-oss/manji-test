"""分片边界、百炼兼容接口和命令行入口，均不访问外部服务。"""

import json
from unittest.mock import Mock

import httpx
from openai import OpenAI
import pytest

from src.service.memory import bailian_embedder, split_story
from src.tools import index_story_memory as cli


def test_split_normalizes_paragraphs_and_keeps_short_stories_whole():
    assert split_story(" \r\n  \t") == []
    assert split_story("  出门。\r\n\r\n  回家了。\r ") == ["出门。\n回家了。"]
    assert split_story("家" * 200) == ["家" * 200]


def test_split_prefers_a_complete_paragraph_then_a_complete_sentence():
    first = "河" * 150
    second = "雨停了。路边的水刚退，" + "山" * 100
    assert split_story(first + "\n" + second) == [first, second]
    first += "他说：“等等我！”"
    second = "一转眼，" + "山" * 100
    assert split_story(first + second) == [first, second]


def test_split_uses_a_pause_for_long_sentences_and_hard_limit_for_unbroken_text():
    first = "好。" + "甲" * 175 + "，"
    assert split_story(first + "乙" * 60) == [first, "乙" * 60]
    assert split_story("河" * 401) == ["河" * 200, "河" * 200, "河"]
    assert split_story("河" * 200 + "\n下雨了。") == ["河" * 200, "下雨了。"]


def test_split_keeps_closing_quotes_with_the_last_word_at_limit():
    text = "“" + "河" * 198 + "。”"
    chunks = split_story(text)
    assert "".join(chunks) == text
    assert chunks[-1].endswith("河。”")
    assert all(0 < len(chunk) <= 200 for chunk in chunks)


@pytest.mark.parametrize("indices", [[1, 0], [0, 0], [1], [0, 2]])
def test_embedding_request_and_response_order(indices):
    texts = ["放学\n我走回了家。", "放学\n妈妈在做饭。"]

    def respond(request):
        assert request.url.path == "/v1/embeddings"
        assert json.loads(request.content) == {
            "input": texts, "model": "text-embedding-v4", "dimensions": 512, "encoding_format": "float",
        }
        return httpx.Response(200, json={
            "object": "list", "model": "text-embedding-v4",
            "data": [{"object": "embedding", "index": i, "embedding": [float(i + 1)] * 512}
                     for i in indices],
            "usage": {"prompt_tokens": 15, "total_tokens": 15},
        })

    with OpenAI(api_key="offline", base_url="https://offline.invalid/v1", max_retries=0,
                http_client=httpx.Client(transport=httpx.MockTransport(respond))) as client:
        embed = bailian_embedder(client)
        if indices == [1, 0]:
            assert embed(texts) == [[1.0] * 512, [2.0] * 512]
        else:
            with pytest.raises(ValueError, match="编号"):
                embed(texts)


def test_preview_does_not_call_model_write_or_print_story(monkeypatch, capsys):
    monkeypatch.setattr(cli, "load_dotenv", Mock())
    monkeypatch.setenv("DATABASE_URL", "offline")
    monkeypatch.delenv("API_KEY", raising=False)
    repo = Mock()
    repo.get_completed.return_value = {"body": "河" * 201, "version": 3}
    monkeypatch.setattr(cli, "StoryRepository", Mock(return_value=repo))
    monkeypatch.setattr(cli, "OpenAI", Mock(side_effect=AssertionError))
    monkeypatch.setattr(cli, "MemoryService", Mock(side_effect=AssertionError))
    assert cli.main(["--user-id", "1", "--story-id", "2"]) == 0
    repo.get_completed.assert_called_once_with(1, 2)
    output = capsys.readouterr().out
    assert "第 3 版" in output and "[200, 1]" in output and "河" not in output


def test_cli_failure_does_not_print_database_row(monkeypatch, capsys):
    monkeypatch.setattr(cli, "load_dotenv", Mock())
    for key in ("DATABASE_URL", "API_KEY", "BASE_URL"):
        monkeypatch.setenv(key, "offline")
    monkeypatch.setattr(cli, "OpenAI", Mock(side_effect=ValueError("敏感信息")))
    assert cli.main(["--user-id", "1", "--story-id", "2", "--apply"]) == 1
    output = capsys.readouterr()
    assert "ValueError" in output.err and "敏感信息" not in output.err + output.out
