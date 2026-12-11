"""将火山独立到达的识别和回复事件归入同一访谈轮次。"""

from collections import deque
from dataclasses import dataclass

from ..interview import InterviewError


@dataclass(eq=False)
class Turn:
    key: str
    greeting: bool = False
    photo_message_id: str | None = None
    input_started: bool = False
    response_started: bool = False
    draft: str = ""
    transcript: str | None = None
    text: str = ""
    answer: str | None = None
    audio_started: bool = False
    caption_sent: bool = False
    ended: bool = False
    canceled: bool = False
    input_saved: bool = False
    first_frame: int | None = None
    item_id: str | None = None
    response_id: str | None = None
    question_id: str | None = None


class Turns:
    def __init__(self, dialog_id, opening_id=None):
        self.dialog_id = dialog_id
        self.sequence = 0
        self.pending = deque()
        self.by_id = {}
        self.user = None
        self.opening = Turn(f"opening:{opening_id}", greeting=True) if opening_id is not None else None
        self.output = self.opening
        self.opening_ids = set()
        self.opening_audio_started = False

    def _new(self):
        self.sequence += 1
        turn = Turn(f"{self.dialog_id}:{self.sequence}")
        self.pending.append(turn)
        return turn

    def begin_photo(self, message_id):
        # 上传时已经保存过用户消息，首轮的识别和回复都属于这张照片。
        turn = self._new()
        turn.photo_message_id = message_id
        turn.input_saved = True

    def _match(self, event, fields):
        matches = {self.by_id[(field, event[field])] for field in fields
                   if event.get(field) and (field, event[field]) in self.by_id}
        if len(matches) > 1:
            raise InterviewError("语音轮次无法匹配，请重新连接", 502)
        return next(iter(matches), None)

    def _bind(self, turn, event, fields):
        for field in fields:
            if event.get(field):
                if getattr(turn, field) not in (None, event[field]):
                    raise InterviewError("语音轮次编号不一致，请重新连接", 502)
                setattr(turn, field, event[field])
                self.by_id[field, event[field]] = turn
        return turn

    @staticmethod
    def _fits(turn, event, fields):
        return all(not event.get(f) or getattr(turn, f) in (None, event[f]) for f in fields)

    def input(self, event):
        fields = ("item_id", "question_id")
        turn = self._match(event, fields) or self.by_id.get(("question_id", event.get("item_id")))
        if turn is None:
            # An ASR stream may introduce its item_id only after 'started'.
            current = self.user
            if current and current.transcript is None and self._fits(current, event, fields):
                turn = current
            else:
                turn = next((t for t in self.pending if not t.input_started
                             and self._fits(t, event, fields)), None) or self._new()
        turn.input_started = True
        if turn.transcript is None:
            self.user = turn
        return self._bind(turn, event, fields)

    def _opening_response(self, event, fields):
        opening = self.opening
        if opening is None:
            return None

        ids = {(field, event[field]) for field in fields if event.get(field)}
        kind = event["type"]
        audio_start = kind == "response.output_audio.started"
        if self.opening_ids.isdisjoint(ids):
            if self.output is not opening:
                return None
            if kind == "response.created":
                if opening.response_started or self.pending:
                    return None
            elif audio_start:
                if self.opening_audio_started or opening.ended:
                    return None
            elif ids:
                return None

        # 开场通知和首段 TTS 可以使用不同的 question_id。仅回复事件查询这些编号。
        self.opening_ids.update(ids)
        opening.response_started = True
        if audio_start:
            self.opening_audio_started = True
        return opening

    def response(self, event):
        fields = ("response_id", "question_id")
        if event["type"] == "response.canceled":
            return self._match(event, fields) or self._opening_response(event, fields)
        turn = self._match(event, fields) or self.by_id.get(("item_id", event.get("question_id")))
        if turn is None:
            opening = self._opening_response(event, fields)
            if opening is not None:
                return opening
            current = self.output if self.output is not self.opening else None
            waiting = next((t for t in self.pending if not t.response_started
                            and self._fits(t, event, fields)), None)
            new_response = event["type"] == "response.created"
            conflicts = current and not self._fits(current, event, fields)
            if waiting and (new_response or not current or current.ended or current.canceled or conflicts):
                turn = waiting
            elif current and not conflicts and not (new_response and (current.ended or current.canceled)):
                turn = current
            else:
                turn = self._new()
        if not turn.response_started:
            self.output = turn
        turn.response_started = True
        return self._bind(turn, event, fields)
