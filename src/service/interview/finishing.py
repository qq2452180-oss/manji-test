"""单进程后台整理：复用既有成文流程，状态查询不等待访谈会话锁。"""

from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass
from threading import Lock

from .session import InterviewError, MAX_SESSION_ID


@dataclass
class _FinishJob:
    snapshot: dict
    future: Future | None = None


class BackgroundInterviewFinisher:
    def __init__(self, interview, *, max_workers: int = 2) -> None:
        self._interview = interview
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="interview-finish")
        self._lock = Lock()
        self._jobs: dict[tuple[int, str], _FinishJob] = {}
        self._submission_locks: dict[tuple[int, str], Lock] = {}
        self._running_users: set[int] = set()
        self._queued: dict[int, deque] = {}
        self._closed = False

    @staticmethod
    def _key(user_id: int, session_id: str) -> tuple[int, str]:
        if (not session_id.isascii() or not session_id.isdecimal() or len(session_id) > 19
                or not 0 < int(session_id) <= MAX_SESSION_ID or str(int(session_id)) != session_id):
            raise InterviewError("会话不存在，请先开始访谈", 404)
        return user_id, session_id

    def _submission_lock(self, key):
        with self._lock:
            return self._submission_locks.setdefault(key, Lock())

    def _cached(self, key):
        with self._lock:
            job = self._jobs.get(key)
            return deepcopy(job.snapshot) if job is not None else None

    @staticmethod
    def _metadata(session_id, session):
        data = {"session_id": session_id, "selected_topic": deepcopy(session.get("selected_topic"))}
        for field in ("story_id", "target_story_id", "interview_scope"):
            if session.get(field) is not None:
                data[field] = session[field]
        return data

    @classmethod
    def _restored(cls, session_id, session):
        data = cls._metadata(session_id, session)
        if session.get("status") == "archived_without_story":
            return {**data, "status": "archived_without_story"}
        if session.get("status") == "completed" and session.get("story_id"):
            return {**data, "status": "completed"}
        if session.get("status") == "revision_conflict":
            return {**data, "status": "conflict", "code": "STORY_VERSION_CONFLICT",
                    "error": "原故事已有更新，补充内容仍然保留。请按最新故事重新整理。"}
        return {**data, "status": "idle"}

    @staticmethod
    def _validate(session_id, session):
        if session.get("voice_active"):
            raise InterviewError("请先暂停语音讲述，保存后再整理。", 409, session_id)
        if session.get("save_pending"):
            raise InterviewError("讲述尚未保存，请返回讲述页重试后再整理。", 409, session_id,
                                 code="INTERVIEW_SAVE_PENDING")
        if session.get("status") == "reply_pending":
            raise InterviewError("本轮回复还未完成，请返回讲述页重试后再整理。", 409, session_id,
                                 code="INTERVIEW_REPLY_PENDING")
        if (not session.get("selected_topic") and session.get("interview_scope") != "global"
                and session.get("status") != "completed"
                and not (session.get("status") == "writing_pending"
                         and session.get("next_node") in {"memory_update", "summary"})):
            raise InterviewError("这段旧讲述没有所属话题，原内容仍然保留。", 409, session_id,
                                 code="INTERVIEW_TOPIC_REQUIRED")
        # 仅上传照片也有 user 消息，但没有讲述内容时无法成文。
        if not any(message.get("role") == "user" and (message.get("content") or "").strip()
                   for message in session.get("messages", [])):
            raise InterviewError("还没有保存的讲述，请先讲述后再整理。", 409, session_id,
                                 code="INTERVIEW_NARRATION_REQUIRED")

    def get(self, user_id: int, session_id: str) -> dict:
        key = self._key(user_id, session_id)
        cached = self._cached(key)
        if cached is not None:
            return cached
        # Serializes initial snapshot reads with submission only for this session.
        # Once a job exists, GET never touches the graph's long-held session lock.
        with self._submission_lock(key):
            cached = self._cached(key)
            if cached is not None:
                return cached
            session = self._interview.get_session(user_id, session_id)
            return self._restored(session_id, session)

    def submit(self, user_id: int, session_id: str, *, rebase: bool = False) -> dict:
        key = self._key(user_id, session_id)
        with self._submission_lock(key):
            with self._lock:
                if self._closed:
                    raise InterviewError("服务正在重启，请稍后继续整理。", 503, session_id,
                                         code="FINISH_SERVICE_CLOSED")
            previous = self._cached(key)
            if previous and (previous["status"] in {"running", "completed", "archived_without_story"}
                             or (previous["status"] == "conflict" and not rebase)):
                return previous
            # Confirms ownership and validates saved input before accepting work.
            session = self._interview.get_session(user_id, session_id)
            restored = self._restored(session_id, session)
            if restored["status"] == "archived_without_story":
                return restored
            if restored["status"] == "conflict" and not rebase:
                return restored
            # A failed merge can leave the graph completed. Explicit retries must
            # still call finish to retry its biography merge, not report success.
            if restored["status"] == "completed" and previous is None:
                return restored
            self._validate(session_id, session)
            job = _FinishJob({**self._metadata(session_id, session), "status": "running"})
            with self._lock:
                if self._closed:
                    raise InterviewError("服务正在重启，请稍后继续整理。", 503, session_id,
                                         code="FINISH_SERVICE_CLOSED")
                self._jobs[key] = job
                # A user's sessions share one biography. Queue their jobs before
                # the executor so waiting jobs do not occupy other users' workers.
                if user_id in self._running_users:
                    self._queued.setdefault(user_id, deque()).append((key, job, rebase))
                else:
                    self._running_users.add(user_id)
                    job.future = self._executor.submit(self._run, key, job, rebase)
                return deepcopy(job.snapshot)

    def _run(self, key, job, rebase):
        user_id, session_id = key
        try:
            result = self._interview.finish(user_id, session_id, **({"rebase": True} if rebase else {}))
            snapshot = self._restored(session_id, result)
            if snapshot["status"] not in {"completed", "archived_without_story"}:
                raise InterviewError("整理尚未完成，讲述已保留，请继续整理。", 502, session_id,
                                     code="INTERVIEW_FINISH_INCOMPLETE")
        except InterviewError as exc:
            snapshot = {**job.snapshot, "status": "conflict" if exc.code == "STORY_VERSION_CONFLICT" else "failed",
                        "error": str(exc), "code": exc.code or "INTERVIEW_FINISH_FAILED"}
        except Exception:
            snapshot = {**job.snapshot, "status": "failed", "code": "INTERVIEW_FINISH_FAILED",
                        "error": "故事暂时未能整理，讲述已保留，请继续整理。"}
        with self._lock:
            job.snapshot = snapshot
            queue = self._queued.get(user_id)
            if not self._closed and queue:
                next_key, next_job, next_rebase = queue.popleft()
                if not queue:
                    self._queued.pop(user_id)
                next_job.future = self._executor.submit(self._run, next_key, next_job, next_rebase)
            else:
                self._running_users.discard(user_id)

    def close(self) -> None:
        with self._lock:
            self._closed = True
            for queue in self._queued.values():
                for _, job, _ in queue:
                    job.snapshot = {**job.snapshot, "status": "failed", "code": "FINISH_SERVICE_CLOSED",
                                    "error": "服务正在重启，讲述已保留，请稍后继续整理。"}
            self._queued.clear()
        self._executor.shutdown(wait=False, cancel_futures=True)
        with self._lock:
            for job in self._jobs.values():
                if job.future is not None and job.future.cancelled():
                    job.snapshot = {**job.snapshot, "status": "failed", "code": "FINISH_SERVICE_CLOSED",
                                    "error": "服务正在重启，讲述已保留，请稍后继续整理。"}
