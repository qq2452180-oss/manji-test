"""读写每个用户的传记全文。"""

from datetime import datetime

import psycopg
from psycopg.rows import dict_row

from ..story.scope import readable_story_sql
from .photos import marker_ids


class BiographyVersionConflict(ValueError):
    """所编辑的传记已被另一处更新。"""


def _chapter_context(story: dict) -> dict | None:
    if story["chapter_id"] is None:
        return None
    return {
        "id": story["chapter_id"], "title": story["chapter_title"],
        "sort_order": story["chapter_sort_order"],
    }


def _saved_photo_refs(connection, user_id: int, body: str) -> list[dict]:
    ids = marker_ids(body)
    if not ids:
        return []
    # A marker is only a reference. Verify both ownership and the human message
    # that actually attached the media before exposing its private read route.
    rows = connection.execute(
        "SELECT media.id, media.session_id FROM media JOIN interview_sessions AS session "
        "ON session.id::text = media.session_id AND session.user_id = media.user_id "
        "WHERE media.user_id = %s AND media.id = ANY(%s) AND session.context @> "
        "jsonb_build_array(jsonb_build_object('type', 'human', 'data', jsonb_build_object("
        "'additional_kwargs', jsonb_build_object('media_ids', jsonb_build_array(media.id))))) "
        "AND (EXISTS (SELECT 1 FROM story WHERE user_id = media.user_id AND source_session_id = media.session_id) "
        "OR EXISTS (SELECT 1 FROM story_revisions AS revision JOIN story ON story.id = revision.story_id "
        "AND story.user_id = revision.user_id WHERE revision.user_id = media.user_id "
        "AND revision.source_session_id = media.session_id AND revision.applied_version IS NOT NULL "
        "AND revision.status IN ('applied', 'completed')))",
        (user_id, [int(media_id) for media_id in ids]),
    ).fetchall()
    sessions = {str(row["id"]): row["session_id"] for row in rows}
    return [{"media_id": media_id, "session_id": sessions[media_id]} for media_id in ids if media_id in sessions]


def _with_photo_refs(connection, user_id: int, book: dict | None) -> dict | None:
    if book:
        photos = _saved_photo_refs(connection, user_id, book["body"])
        if photos:
            book["photos"] = photos
    return book


def _dialogue_photos(messages: list, media_ids: set[int], title: str) -> list[dict]:
    turns = []
    for message in messages:
        if message.get("type") not in {"human", "ai"}:
            continue
        data = message["data"]
        role = "user" if message["type"] == "human" else "assistant"
        metadata = data.get("additional_kwargs")
        attached = metadata.get("media_ids") if role == "user" and isinstance(metadata, dict) else None
        ids = []
        if isinstance(attached, list):
            ids = [media_id for media_id in attached if type(media_id) is int and media_id in media_ids]
        content = data.get("content")
        turns.append((role, content.strip() if isinstance(content, str) else "", ids))

    seen = set()
    photos = []
    for index, (_, _, ids) in enumerate(turns):
        if not ids:
            continue
        # A photo without a caption is often explained in the answer after
        # the interviewer's question. Stop before the next photo's discussion.
        start = max(0, index - 2)
        end = min(len(turns), index + 5)
        for prior in range(start, index):
            if turns[prior][2]:
                start = prior + 1
        for later in range(index + 1, end):
            if turns[later][2]:
                end = later
                break
        context = [
            {"role": role, "text": text[:1000], **({"attached_here": True} if position == index else {})}
            for position, (role, text, _) in enumerate(turns[start:end], start)
            if text or position == index
        ]
        for media_id in ids:
            if media_id not in seen:
                photos.append({"media_id": str(media_id), "story_title": title, "context": context})
                seen.add(media_id)
    return photos


def _source_photos(connection, user_id: int, sources: dict) -> list[dict]:
    if not sources:
        return []
    rows = connection.execute(
        "SELECT session.id::text AS session_id, session.context, array_agg(media.id) AS media_ids "
        "FROM interview_sessions AS session JOIN media ON media.session_id = session.id::text "
        "AND media.user_id = session.user_id WHERE session.user_id = %s AND media.session_id = ANY(%s) "
        "GROUP BY session.id ORDER BY session.id",
        (user_id, list(sources)),
    ).fetchall()
    return [
        photo for row in rows
        for photo in _dialogue_photos(row["context"], set(row["media_ids"]), sources[row["session_id"]])
    ]


class BiographyRepository:
    def __init__(self, database_url: str) -> None:
        self._database_url = database_url

    def _connect(self):
        if not self._database_url:
            raise psycopg.OperationalError("DATABASE_URL is not configured")
        return psycopg.connect(self._database_url, row_factory=dict_row, connect_timeout=5)

    def get(self, user_id: int) -> dict | None:
        with self._connect() as connection:
            book = connection.execute(
                "SELECT body, updated_time FROM biography WHERE user_id = %s", (user_id,),
            ).fetchone()
            return _with_photo_refs(connection, user_id, book)

    def prepare(self, user_id: int, story_id: int, *, revision_id=None) -> dict:
        """读取旧稿、最新经历索引和故事归属，供本次融合使用。"""
        with self._connect() as connection:
            owned = connection.execute(
                "SELECT story.life_event_id, story.version, story.title, story.source_session_id, chapter.id AS chapter_id, "
                "chapter.title AS chapter_title, chapter.sort_order AS chapter_sort_order "
                "FROM story LEFT JOIN chapter ON chapter.id = story.chapter_id "
                "WHERE story.user_id = %s AND story.id = %s",
                (user_id, story_id),
            ).fetchone()
            if owned is None:
                raise ValueError("未找到该用户的故事")
            story_life_event_id = owned["life_event_id"]
            revision = None
            if revision_id is not None:
                revision = connection.execute(
                    "SELECT life_event_id, applied_version, status, source_session_id, title FROM story_revisions "
                    "WHERE id = %s AND user_id = %s AND story_id = %s",
                    (revision_id, user_id, story_id),
                ).fetchone()
                if (revision is None or revision["applied_version"] is None
                        or revision["status"] not in {"applied", "completed"}):
                    raise ValueError("未找到已保存的故事补充")
                story_life_event_id = revision["life_event_id"]
                if story_life_event_id is None and owned["version"] == revision["applied_version"]:
                    story_life_event_id = owned["life_event_id"]
            saved = connection.execute(
                "SELECT body, updated_time FROM biography WHERE user_id = %s", (user_id,),
            ).fetchone()
            life_events = connection.execute(
                "SELECT id, title, summary, life_stage, time_text FROM life_events "
                "WHERE user_id = %s ORDER BY id", (user_id,),
            ).fetchall()
            # 已有传记时只补充历史故事的目录，不重复传入所有故事全文。
            historical_body = ", story.body, story.source_session_id" if saved is None else ""
            stories = connection.execute(
                "SELECT story.id AS story_id, story.title, story.summary, story.life_event_id, "
                "chapter.id AS chapter_id, chapter.title AS chapter_title, "
                "chapter.sort_order AS chapter_sort_order"
                + historical_body + " FROM story "
                "LEFT JOIN chapter ON chapter.id = story.chapter_id "
                f"WHERE story.user_id = %s AND story.id <> %s AND {readable_story_sql()} "
                "ORDER BY chapter.sort_order NULLS LAST, chapter.id NULLS LAST, story.create_time, story.id",
                (user_id, story_id),
            ).fetchall()
            source = revision or owned
            sources = {source["source_session_id"]: source["title"]}
            if saved is None:
                # These stories form the initial book text. Include the interviews
                # that contributed to those exact story versions on a cold start.
                sources.update({row["source_session_id"]: row["title"] for row in stories})
                sources[owned["source_session_id"]] = owned["title"]
                revisions = connection.execute(
                    "SELECT source_session_id, title FROM story_revisions WHERE user_id = %s "
                    "AND status IN ('applied', 'completed') AND applied_version IS NOT NULL "
                    "AND (story_id = ANY(%s) OR (story_id = %s AND applied_version <= %s)) "
                    "ORDER BY applied_version, id",
                    (user_id, [row["story_id"] for row in stories], story_id,
                     revision["applied_version"] if revision else 0),
                ).fetchall()
                sources.update({row["source_session_id"]: row["title"] for row in revisions})
            sources.pop(None, None)
            photos = _source_photos(connection, user_id, sources)
            old_photos = _saved_photo_refs(connection, user_id, saved["body"]) if saved else []
        current = saved if saved is not None else {
            "body": "\n\n".join(f"{story['title']}\n\n{story['body']}" for story in stories),
        }
        event_ids = {event["id"] for event in life_events}
        return {
            **current,
            "photos": photos,
            "existing_photo_ids": [item["media_id"] for item in old_photos],
            "story_life_event_id": story_life_event_id if story_life_event_id in event_ids else None,
            "story_chapter": _chapter_context(owned),
            "life_events": life_events,
            "story_index": [{
                "story_id": story["story_id"], "title": story["title"], "summary": story["summary"],
                "life_event_id": story["life_event_id"] if story["life_event_id"] in event_ids else None,
                "chapter": _chapter_context(story),
            } for story in stories],
        }

    def save(self, user_id: int, body: str, expected_updated_time: datetime | None) -> dict:
        if not isinstance(body, str) or not body.strip():
            raise ValueError("传记正文不能为空")
        with self._connect() as connection:
            if expected_updated_time is None:
                saved = connection.execute(
                    "INSERT INTO biography (user_id, body) VALUES (%s, %s) "
                    "ON CONFLICT (user_id) DO NOTHING RETURNING body, updated_time",
                    (user_id, body.strip()),
                ).fetchone()
            else:
                saved = connection.execute(
                    "UPDATE biography SET body = %s, "
                    "updated_time = GREATEST(clock_timestamp(), updated_time + INTERVAL '1 microsecond') "
                    "WHERE user_id = %s AND updated_time = %s RETURNING body, updated_time",
                    (body.strip(), user_id, expected_updated_time),
                ).fetchone()
            if saved is None:
                raise BiographyVersionConflict("传记已更新，请查看最新内容后再保存。")
            return _with_photo_refs(connection, user_id, saved)
