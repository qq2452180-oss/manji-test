"""后台整理的离线验收；线程只调用内存替身，不接模型或数据库。"""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Event, Lock
from time import monotonic, sleep
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.api.interview.router import interview_error, router
from src.service.auth import AuthError
from src.service.interview.finishing import BackgroundInterviewFinisher
from src.service.interview.session import InterviewError


TOPIC = {"id": 12, "chapter_id": 3, "title": "小时候", "description": "童年的往事"}
SNAPSHOT = {"session_id": "41", "status": "interview_replied", "selected_topic": TOPIC,
            "interview_scope": "chapter", "save_pending": False,
            "messages": [{"role": "assistant", "content": "讲讲小时候。"},
                         {"role": "user", "content": "我在乡下长大。"},
                         {"role": "assistant", "content": "村里是什么样的？"}]}
COMPLETED = {**SNAPSHOT, "status": "completed", "story_id": 81}
ARCHIVED = {**SNAPSHOT, "status": "archived_without_story", "target_story_id": 81}


class FakeInterview:
    def __init__(self):
        self.lock = Lock()
        self.started = Event()
        self.release = Event()
        self.release.set()
        self.snapshot = deepcopy(SNAPSHOT)
        self.outcomes = []
        self.get_session = Mock(side_effect=self._get)
        self.finish = Mock(side_effect=self._finish)

    @staticmethod
    def _owner(user_id, session_id):
        if user_id != 1 or session_id != "41":
            raise InterviewError("会话不存在，请先开始访谈", 404)

    def _get(self, user_id, session_id):
        self._owner(user_id, session_id)
        with self.lock:
            return deepcopy(self.snapshot)

    def _finish(self, user_id, session_id, **kwargs):
        self._owner(user_id, session_id)
        with self.lock:
            self.started.set()
            if not self.release.wait(3):
                raise AssertionError("测试未释放整理线程")
            outcome = self.outcomes.pop(0) if self.outcomes else deepcopy(COMPLETED)
            if isinstance(outcome, Exception):
                raise outcome
            self.snapshot = deepcopy(outcome)
            return deepcopy(outcome)


@pytest.fixture
def background(monkeypatch):
    forbidden = Mock(side_effect=AssertionError("后台整理测试不可连接数据库或模型"))
    monkeypatch.setattr("psycopg.connect", forbidden)
    interview = FakeInterview()
    service = BackgroundInterviewFinisher(interview)
    yield service, interview
    interview.release.set()
    service.close()
    forbidden.assert_not_called()


def wait_status(service, expected, *, user_id=1, session_id="41"):
    deadline = monotonic() + 2
    while monotonic() < deadline:
        state = service.get(user_id, session_id)
        if state["status"] == expected:
            return state
        sleep(.005)
    pytest.fail(f"整理状态未变为 {expected}: {state}")


def test_accepts_once_and_returns_status_without_waiting_on_running_session_lock(background):
    service, interview = background
    interview.release.clear()
    requests = ThreadPoolExecutor(max_workers=4)
    try:
        accepted = requests.submit(service.submit, 1, "41").result(timeout=.5)
        assert accepted["status"] == "running"
        assert interview.started.wait(.5)
        # Fake finish holds the same lock as get_session, like the production service.
        results = [requests.submit(service.submit, 1, "41"), requests.submit(service.get, 1, "41")]
        assert all(request.result(timeout=.5)["status"] == "running" for request in results)
        interview.get_session.assert_called_once_with(1, "41")
        interview.finish.assert_called_once_with(1, "41")
    finally:
        interview.release.set()
        requests.shutdown(wait=True)
    assert wait_status(service, "completed")["story_id"] == 81
    assert service.submit(1, "41")["status"] == "completed"
    interview.finish.assert_called_once()


def test_simultaneous_submissions_do_not_start_duplicate_jobs(background):
    service, interview = background
    interview.release.clear()
    requests = ThreadPoolExecutor(max_workers=4)
    try:
        tasks = [requests.submit(service.submit, 1, "41") for _ in range(4)]
        assert all(task.result(timeout=.5)["status"] == "running" for task in tasks)
        assert interview.started.wait(.5)
        interview.finish.assert_called_once_with(1, "41")
        interview.get_session.assert_called_once_with(1, "41")
    finally:
        interview.release.set()
        requests.shutdown(wait=True)


class ParallelInterview:
    """Independent session locks with a shared read/modify/write biography."""

    def __init__(self):
        keys = [(1, "41"), (1, "42"), (2, "43")]
        self.locks = {key: Lock() for key in keys}
        self.started = {key: Event() for key in keys}
        self.release = {key: Event() for key in keys}
        self.biographies = {1: [], 2: []}
        self.snapshots = {key: {**deepcopy(SNAPSHOT), "session_id": key[1]} for key in keys}

    def get_session(self, user_id, session_id):
        key = user_id, session_id
        with self.locks[key]:
            return deepcopy(self.snapshots[key])

    def finish(self, user_id, session_id, **kwargs):
        key = user_id, session_id
        with self.locks[key]:
            previous = list(self.biographies[user_id])
            self.started[key].set()
            if not self.release[key].wait(3):
                raise AssertionError("测试未释放整理线程")
            self.biographies[user_id] = [*previous, session_id]
            self.snapshots[key] = {**self.snapshots[key], "status": "completed", "story_id": int(session_id) + 40}
            return deepcopy(self.snapshots[key])


@pytest.fixture
def parallel_background(monkeypatch):
    forbidden = Mock(side_effect=AssertionError("后台整理测试不可连接数据库或模型"))
    monkeypatch.setattr("psycopg.connect", forbidden)
    interview = ParallelInterview()
    service = BackgroundInterviewFinisher(interview, max_workers=2)
    yield service, interview
    for release in interview.release.values():
        release.set()
    service.close()
    forbidden.assert_not_called()


def test_same_user_sessions_finish_serially_without_blocking_submission_or_status(parallel_background):
    service, interview = parallel_background
    requests = ThreadPoolExecutor(max_workers=2)
    try:
        assert requests.submit(service.submit, 1, "41").result(timeout=.5)["status"] == "running"
        assert interview.started[(1, "41")].wait(.5)
        assert requests.submit(service.submit, 1, "42").result(timeout=.5)["status"] == "running"
        assert requests.submit(service.get, 1, "42").result(timeout=.5)["status"] == "running"
        assert not interview.started[(1, "42")].wait(.05)

        interview.release[(1, "41")].set()
        wait_status(service, "completed")
        assert interview.started[(1, "42")].wait(.5)
        interview.release[(1, "42")].set()
        wait_status(service, "completed", session_id="42")
        assert interview.biographies[1] == ["41", "42"]
    finally:
        for release in interview.release.values():
            release.set()
        requests.shutdown(wait=True)


def test_queued_same_user_session_does_not_occupy_another_users_worker(parallel_background):
    service, interview = parallel_background
    service.submit(1, "41")
    assert interview.started[(1, "41")].wait(.5)
    service.submit(1, "42")
    service.submit(2, "43")
    assert interview.started[(2, "43")].wait(.5)
    assert not interview.started[(1, "42")].is_set()
    interview.release[(2, "43")].set()
    wait_status(service, "completed", user_id=2, session_id="43")
    assert service.get(1, "41")["status"] == "running"
    assert service.get(1, "42")["status"] == "running"
    assert interview.biographies[2] == ["43"]


def test_close_marks_waiting_same_user_jobs_failed_without_starting_them(parallel_background):
    service, interview = parallel_background
    service.submit(1, "41")
    assert interview.started[(1, "41")].wait(.5)
    service.submit(1, "42")
    service.close()
    queued = service.get(1, "42")
    assert queued["status"] == "failed"
    assert queued["code"] == "FINISH_SERVICE_CLOSED"
    interview.release[(1, "41")].set()
    wait_status(service, "completed")
    assert not interview.started[(1, "42")].is_set()
    assert interview.biographies[1] == ["41"]


def test_failure_requires_explicit_retry_even_if_graph_already_completed(background):
    service, interview = background
    interview.outcomes = [InterviewError("故事已保存，传记更新尚未完成", 502, "41")]
    service.submit(1, "41")
    failed = wait_status(service, "failed")
    assert "传记更新尚未完成" in failed["error"]
    interview.snapshot = deepcopy(COMPLETED)
    assert service.get(1, "41")["status"] == "failed"
    interview.finish.assert_called_once()
    service.submit(1, "41")
    assert wait_status(service, "completed")["story_id"] == 81
    assert interview.finish.call_count == 2


def test_conflict_is_not_retried_without_explicit_rebase(background):
    service, interview = background
    interview.outcomes = [InterviewError("原故事已有更新", 409, "41", code="STORY_VERSION_CONFLICT")]
    service.submit(1, "41")
    assert wait_status(service, "conflict")["code"] == "STORY_VERSION_CONFLICT"
    assert service.submit(1, "41")["status"] == "conflict"
    assert service.get(1, "41")["status"] == "conflict"
    interview.finish.assert_called_once_with(1, "41")
    interview.snapshot.update(status="revision_conflict", target_story_id=81)
    service.submit(1, "41", rebase=True)
    wait_status(service, "completed")
    interview.finish.assert_called_with(1, "41", rebase=True)


def test_archiving_completes_once_without_a_story_or_retry(background):
    service, interview = background
    interview.outcomes = [ARCHIVED]
    service.submit(1, "41")
    done = wait_status(service, "archived_without_story")
    assert done["target_story_id"] == 81 and "story_id" not in done and "error" not in done
    assert service.submit(1, "41") == done
    interview.finish.assert_called_once_with(1, "41")


@pytest.mark.parametrize("snapshot, expected", [
    (SNAPSHOT, "idle"), (COMPLETED, "completed"),
    (ARCHIVED, "archived_without_story"),
    ({**SNAPSHOT, "status": "writing_pending", "next_node": "summary"}, "idle"),
    ({**SNAPSHOT, "status": "revision_conflict"}, "conflict"),
])
def test_restores_status_without_starting_a_job(background, snapshot, expected):
    service, interview = background
    interview.snapshot = deepcopy(snapshot)
    assert service.get(1, "41")["status"] == expected
    interview.finish.assert_not_called()
    if expected in {"completed", "conflict", "archived_without_story"}:
        assert service.submit(1, "41")["status"] == expected
        interview.finish.assert_not_called()


@pytest.mark.parametrize("changes, code", [
    ({"save_pending": True}, "INTERVIEW_SAVE_PENDING"),
    ({"status": "reply_pending"}, "INTERVIEW_REPLY_PENDING"),
    ({"selected_topic": None, "interview_scope": None}, "INTERVIEW_TOPIC_REQUIRED"),
    ({"messages": [{"role": "assistant", "content": "您好"}]}, "INTERVIEW_NARRATION_REQUIRED"),
    ({"status": "voice_photo_saved", "messages": [{"role": "user", "content": "", "image_ids": [17]}]},
     "INTERVIEW_NARRATION_REQUIRED"),
])
def test_rejects_unready_material_before_acceptance(background, changes, code):
    service, interview = background
    interview.snapshot.update(changes)
    with pytest.raises(InterviewError) as error:
        service.submit(1, "41")
    assert error.value.status_code == 409
    assert error.value.code == code
    interview.finish.assert_not_called()


@pytest.mark.parametrize("scope, status, next_node", [
    ("global", "interview_replied", None),
    (None, "writing_pending", "memory_update"),
    (None, "writing_pending", "summary"),
])
def test_accepts_global_and_postprocessing_only_legacy_sessions(background, scope, status, next_node):
    service, interview = background
    interview.snapshot.update(selected_topic=None, interview_scope=scope, status=status, next_node=next_node)
    interview.outcomes = [{**COMPLETED, "selected_topic": None, "interview_scope": scope}]
    service.submit(1, "41")
    result = wait_status(service, "completed")
    assert result.get("interview_scope") == scope
    assert result["story_id"] == 81


def test_close_rejects_new_submissions(background):
    service, interview = background
    service.close()
    with pytest.raises(InterviewError) as error:
        service.submit(1, "41")
    assert error.value.status_code == 503
    assert error.value.code == "FINISH_SERVICE_CLOSED"
    interview.finish.assert_not_called()


class FakeAuth:
    def get_user(self, token):
        users = {"owner": {"id": 1, "is_guest": False}, "other": {"id": 2, "is_guest": False},
                 "guest": {"id": 3, "is_guest": True}}
        if token not in users:
            raise AuthError("请重新登录", 401)
        return users[token]


def test_routes_keep_owner_isolation_and_synchronous_finish_compatibility(background):
    service, interview = background
    app = FastAPI()
    app.state.auth = FakeAuth()
    app.state.interview = interview
    app.state.interview_finisher = service
    app.include_router(router)
    app.add_exception_handler(InterviewError, interview_error)
    path = "/api/interviews/41/finish-background"
    owner = {"Authorization": "Bearer owner"}
    with TestClient(app) as client:
        for method in ("GET", "POST"):
            assert client.request(method, path).status_code == 401
            assert client.request(method, path, headers={"Authorization": "Bearer guest"}).status_code == 403
        response = client.post(path, headers=owner)
        assert response.status_code == 202
        assert response.headers["cache-control"] == "private, no-store"
        wait_status(service, "completed")
        assert client.get(path, headers=owner).json()["story_id"] == 81
        for method in ("GET", "POST"):
            foreign = client.request(method, path, headers={"Authorization": "Bearer other"})
            assert foreign.status_code == 404
            assert "story_id" not in foreign.json()
        assert client.get("/api/interviews/041/finish-background", headers=owner).status_code == 404
        sync = client.post("/api/interviews/41/finish", headers=owner)
        assert sync.status_code == 200
        assert sync.json()["status"] == "completed"
        assert interview.finish.call_count == 2
