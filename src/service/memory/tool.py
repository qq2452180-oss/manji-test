"""文字和语音访谈共用的故事检索工具。"""

from dataclasses import dataclass
import json
import logging

from .service import MemoryService

logger = logging.getLogger(__name__)

MEMORY_TOOL = {
    "name": "search_memory",
    "description": "从讲述者本人已保存的故事中查找一段相关往事。",
    "parameters": {
        "type": "object",
        "properties": {"query": {"type": "string", "description": "讲述者提到的人物、地点或事件"}},
        "required": ["query"],
        "additionalProperties": False,
    },
}


@dataclass(frozen=True)
class MemoryTool:
    service: MemoryService
    user_id: int

    @staticmethod
    def _query(name, arguments) -> str | None:
        # 千问返回已解析的参数，Seed 返回 JSON 字符串。
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except json.JSONDecodeError:
                return None
        if name == MEMORY_TOOL["name"] and isinstance(arguments, dict) and set(arguments) == {"query"}:
            query = arguments["query"]
            if isinstance(query, str):
                return query.strip() or None
        return None

    def run(self, calls: dict[str, tuple[str, dict | str]]) -> dict:
        """每个调用编号都要回复，同一批只检索第一个有效查询。"""
        results = {cid: {"matches": []} for cid in calls}
        for cid, (name, arguments) in calls.items():
            query = self._query(name, arguments)
            if not query:
                continue
            try:
                hit = self.service.search_memory(self.user_id, query)
            except Exception as exc:
                logger.warning("故事检索失败 error=%s", type(exc).__name__)
                break
            if hit:
                results[cid]["matches"].append({"title": hit["title"], "content": hit["chunk_text"]})
            break
        return results
