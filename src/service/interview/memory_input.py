"""读取访谈记忆与数据库话题，不生成规划或修改用户资料。"""

from ..catalog import CatalogError, CatalogService
from ..life_event.repository import LifeEventRepository
from ..profile.repository import ProfileRepository
from ..story import StoryRepository


def load_selected_topic(topic_id: int | None, *, catalog: CatalogService | None = None, user_id: int | None = None) -> dict:
    """选择启用的话题及章节，只保留本场使用的目录快照。"""
    if topic_id is None:
        raise ValueError("请先选择章节下的话题，再开始访谈")
    if type(topic_id) is not int or not 0 < topic_id <= 9223372036854775807:
        raise ValueError("话题编号无效")
    if catalog is None:
        raise CatalogError("话题目录暂时无法读取，请稍后重试", 503)
    topic = catalog.get_enabled_topic(topic_id, user_id=user_id)
    if topic is None:
        raise ValueError("所选话题不存在或已停用，请重新选择")
    return {key: topic[key] for key in ("id", "chapter_id", "chapter_title", "title", "description")}


class InterviewMemoryService:
    def __init__(
        self, profiles: ProfileRepository, events: LifeEventRepository,
        stories: StoryRepository,
    ) -> None:
        self._profiles = profiles
        self._events = events
        self._stories = stories

    def build(self, user_id: int, *, global_interview: bool, history: dict | None = None) -> dict:
        """两种访谈都加载画像，仅全局访谈补充经历索引和最近一篇故事摘要。"""
        memory = {"user_profile": self._profiles.get_profile(user_id) or {}}
        if not global_interview:
            return memory

        if history is None:
            history = self._stories.get_opening_history(user_id)
        previous = history["previous_story"]
        if previous and not (previous["summary"] or "").strip():
            previous = None
        memory["previous_story_id"] = previous["story_id"] if previous else None
        memory["life_event_context"] = {
            "events": self._events.get_life_events(user_id),
            "stories": [previous] if previous else [],
        }
        return memory
