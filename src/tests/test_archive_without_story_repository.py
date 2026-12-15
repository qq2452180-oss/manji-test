"""无稿归档与故事提交在独立 PostgreSQL 连接间互斥。"""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from langchain_core.messages import AIMessage, HumanMessage
import psycopg
import pytest

from src.common.dialogue.message_ids import messages_to_context
from src.service.home import HomeService
from src.service.home.progress import TopicProgressRepository
from src.service.interview.repository import InterviewSessionRepository
from src.service.story import StoryRepository, StoryVersionConflict
from src.tests.test_biography_merge import add_user
from src.tests.test_guest_auth import guest_database  # noqa: F401


TOPIC = {"id": 1, "chapter_id": 1, "title": "住过的地方"}


def transcript(topic=TOPIC, text="今天先到这里。"):
    context = {"selected_topic": topic} if topic else {"interview_scope": "global"}
    return messages_to_context([
        AIMessage(id="1", content="想从哪里聊起？", additional_kwargs={"interview_context": context}),
        HumanMessage(id="2", content=text),
    ])


@pytest.mark.parametrize("topic", [TOPIC, None], ids=["chapter", "global"])
def test_archive_preserves_history_only_for_owner_and_cannot_be_overwritten(guest_database, topic):
    owner = add_user(guest_database, "owner")
    other = add_user(guest_database, "other")
    interviews = InterviewSessionRepository(guest_database)
    stories = StoryRepository(guest_database)
    session_id = interviews.create(owner)["id"]
    assert not stories.archive_without_story(owner, session_id)
    before = interviews.save(owner, session_id, transcript(topic), finished=True)
    assert not stories.archive_without_story(other, session_id)
    assert stories.archive_without_story(owner, session_id)
    saved = interviews.get(owner, session_id)
    assert saved["archived_without_story"]
    assert saved["context"] == before["context"] and saved["finish_time"] == before["finish_time"]
    assert interviews.save(owner, session_id, []) is None
    assert stories.archive_without_story(owner, session_id)
    assert interviews.get(owner, session_id) == saved
    with pytest.raises(ValueError, match="归档"):
        stories.create(owner, "迟到的标题", "迟到的正文", chapter_id=1, source_session_id=str(session_id))

    home = HomeService(interviews, stories, progress=TopicProgressRepository(guest_database))
    assert home.get_home(owner) == {
        "unfinished_interview": None, "stories": [], "topic_progress": [],
        "archived_interviews": [{
            "session_id": str(session_id), "selected_topic": topic,
            "status": "archived_without_story", "update_time": saved["update_time"],
        }],
    }
    assert "archived_interviews" not in home.get_home(other)


def pending_supplement(database):
    owner = add_user(database, "owner")
    interviews = InterviewSessionRepository(database)
    stories = StoryRepository(database)
    source = interviews.create(owner)["id"]
    interviews.save(owner, source, transcript(text="我在河边长大。"), finished=True)
    story_id = stories.create(owner, "河边", "我在河边长大。", chapter_id=1, source_session_id=str(source))
    with psycopg.connect(database) as connection:
        connection.execute(
            "UPDATE story SET profile_processed = TRUE, life_event_processed = TRUE, summary = '河边' "
            "WHERE id = %s", (story_id,),
        )
    assert not stories.archive_without_story(owner, source)
    revision, _ = stories.start_supplement(owner, story_id, TOPIC["id"])
    interviews.save(owner, int(revision["source_session_id"]), transcript(), finished=True)
    stories.mark_revision_pending(owner, revision["id"])
    return owner, interviews, stories, revision


def test_archived_supplement_releases_slot_and_leaves_original_untouched(guest_database):
    owner, interviews, stories, revision = pending_supplement(guest_database)
    story_id, session = revision["story_id"], revision["source_session_id"]
    original = stories.get_completed(owner, story_id)
    assert stories.archive_without_story(owner, int(session), revision_attempt=revision["attempt"])
    assert stories.get_revision(owner, revision["id"])["status"] == "archived_without_story"
    with pytest.raises(ValueError, match="归档"):
        stories.apply_revision(owner, revision["id"], revision["attempt"], "迟到", "迟到的候选")
    assert stories.get_completed(owner, story_id) == original
    home = HomeService(interviews, stories, progress=TopicProgressRepository(guest_database))
    detail = home.get_story(owner, story_id)
    assert detail["active_supplement"] is None and detail["pending_processing"] is None
    assert detail["source_sessions"] == [
        {"session_id": original["source_session_id"], "kind": "original", "status": "completed"},
    ]
    result = home.get_home(owner)
    assert result["archived_interviews"][0]["target_story_id"] == story_id
    assert result["unfinished_interview"] is None
    assert result["topic_progress"][0]["session_id"] is None
    following, _ = stories.start_supplement(owner, story_id, TOPIC["id"])
    assert following["id"] != revision["id"]


@pytest.mark.parametrize("conflict", [False, True])
def test_archive_rejects_applied_or_conflicting_supplement(guest_database, conflict):
    owner, interviews, stories, revision = pending_supplement(guest_database)
    session_id = int(revision["source_session_id"])
    change = (owner, revision["id"], revision["attempt"], "新标题", "新正文")
    if conflict:
        stories.update_completed(owner, revision["story_id"], "手改", "手改正文", [])
        with pytest.raises(StoryVersionConflict):
            stories.apply_revision(*change)
    else:
        stories.apply_revision(*change)
    before = stories.get_revision(owner, revision["id"])
    assert not stories.archive_without_story(owner, session_id)
    assert not interviews.get(owner, session_id)["archived_without_story"]
    assert stories.get_revision(owner, revision["id"]) == before
    if conflict:
        current = stories.rebase_revision(owner, revision["id"])
        assert not stories.archive_without_story(owner, session_id, revision_attempt=revision["attempt"])
        assert stories.get_revision(owner, revision["id"]) == current
        assert stories.archive_without_story(owner, session_id, revision_attempt=current["attempt"])


def test_archive_and_create_have_only_one_winner(guest_database):
    owner = add_user(guest_database, "owner")
    interviews = InterviewSessionRepository(guest_database)
    stories = StoryRepository(guest_database)
    session_id = interviews.create(owner)["id"]
    interviews.save(owner, session_id, transcript(), finished=True)
    ready = Barrier(2)

    def write():
        ready.wait(timeout=5)
        try:
            return stories.create(owner, "标题", "正文", chapter_id=1, source_session_id=str(session_id))
        except ValueError as exc:
            assert "归档" in str(exc)
            return None

    with ThreadPoolExecutor(max_workers=1) as executor:
        writing = executor.submit(write)
        ready.wait(timeout=5)
        archived = stories.archive_without_story(owner, session_id)
        created = writing.result(timeout=10)
    assert archived == (created is None)
    assert interviews.get(owner, session_id)["archived_without_story"] == archived
    assert (stories.get_by_session(owner, str(session_id)) is None) == archived
