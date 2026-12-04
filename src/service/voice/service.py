"""浏览器 PCM 与 Seed-Realtime 的双向连接以及访谈轮次保存。"""

import asyncio
import base64
import json

from anyio import CancelScope
from starlette.concurrency import run_in_threadpool
from starlette.websockets import WebSocketDisconnect

from ...common.volcengine_seed import SeedError
from ..interview import InterviewError
from .turns import Turns

ASR = "conversation.item.input_audio_transcription."
STOP_TIMEOUT = 3.0  # 页面已先弹确认页；最多等 3 秒 final，超时用 ASR 草稿保存。


class SeedVoiceService:
    def __init__(self, provider, interview):
        self.provider = provider
        self.interview = interview

    async def run(self, ws, user_id, interview_id, start):
        with CancelScope(shield=True):
            context = await run_in_threadpool(self.interview.seed_voice_context, user_id, interview_id, start)
        claimed = True

        async def release():
            nonlocal claimed
            if claimed:
                claimed = False
                # ASGI may cancel the request as soon as the tab disconnects.
                with CancelScope(shield=True):
                    await run_in_threadpool(self.interview.release_seed_voice, user_id, interview_id)

        try:
            async with self.provider.session(context["instructions"], context["history"]) as seed:
                async def save(turn, **kwargs):
                    return await run_in_threadpool(
                        self.interview.save_seed_turn, user_id, interview_id,
                        turn.key, turn.transcript, **kwargs,
                    )

                call = _Call(ws, seed, save, context["opening_id"])
                await call.run(context["opening"])
                # stopped 之后页面可能马上续聊或整理，不要让它等待上游 TCP 关闭。
                await release()
                await call.send({"type": "stopped"})
                if call.attached:
                    await ws.close()
        except SeedError as exc:
            raise InterviewError(str(exc), exc.status_code) from exc
        finally:
            await release()


class _Call:
    def __init__(self, ws, seed, save, opening_id):
        self.ws, self.seed, self.save = ws, seed, save
        self.turns = Turns(seed.dialog_id, opening_id)
        self.audio_turn = None
        self.attached = True
        self.stopping = False
        self.audio_frames = 0
        self.confirmed_frames = 0
        self.close_requested = False
        self.commit_ack = asyncio.Event()
        self.tail_final = asyncio.Event()
        self.recognized = asyncio.Event()
        self.recognized.set()

    async def send(self, event):
        if not self.attached:
            return
        try:
            if isinstance(event, bytes):
                await self.ws.send_bytes(event)
            else:
                await self.ws.send_json(event)
        except (WebSocketDisconnect, OSError):
            # A closed tab may still have a confirmed transcript in flight.
            self.attached = False

    async def run(self, opening):
        await self.send({"type": "ready"})
        if opening:
            if self.turns.opening is not None:
                self.turns.opening.text = opening
            await self.seed.greet(opening)
            await self.send({"type": "speaking"})

        browser = asyncio.create_task(self.read_browser())
        upstream = asyncio.create_task(self.read_seed())
        try:
            try:
                done, _ = await asyncio.wait((browser, upstream), return_when=asyncio.FIRST_COMPLETED)
                if browser in done:
                    await browser
                    self.stopping = True
                if upstream not in done:
                    await self.drain(upstream)
                await upstream
            finally:
                for task in (browser, upstream):
                    task.cancel()
                with CancelScope(shield=True):
                    await asyncio.gather(browser, upstream, return_exceptions=True)
            if (not self.recognized.is_set()
                    or not self.close_requested and self.audio_frames > self.confirmed_frames):
                raise InterviewError("最后一段讲述尚未识别完成，请刷新后核对", 502)
            await self.flush(stopped=True)
        except (SeedError, InterviewError, asyncio.CancelledError) as exc:
            # An unanswered turn may have held later, already final ASR in the queue.
            last = self.turns.pending[-1] if self.turns.pending else None
            with CancelScope(shield=True):
                await self.flush(stopped=True, confirmed_only=True)
            # 挂断超时但最后一轮已经从 final/草稿保存下来：按“已停止”返回，
            # 让页面直接进入整理确认，不再要求用户点第二次挂断。
            if (isinstance(exc, InterviewError) and exc.status_code == 503
                    and last is not None and last not in self.turns.pending
                    and last.transcript):
                return
            raise

    async def drain(self, upstream):
        silence = None

        async def keep_silence():
            # 服务端需要持续收到音频（即使静音）才会给出最终转写。
            while True:
                try:
                    await self.seed.send_silence()
                except SeedError:
                    return
                await asyncio.sleep(0.02)

        async def finish_input():
            nonlocal silence
            if self.audio_frames > self.confirmed_frames or not self.recognized.is_set():
                self.commit_ack.clear()
                self.tail_final.clear()
                await self.seed.commit_audio()
                silence = asyncio.create_task(keep_silence())
                try:
                    await self.commit_ack.wait()
                    # The receipt may arrive before ASR even starts. An empty final is
                    # valid for silence. A receipt on its own cannot confirm the tail.
                    await self.tail_final.wait()
                    await self.recognized.wait()
                finally:
                    silence.cancel()
                    await asyncio.gather(silence, return_exceptions=True)
                    silence = None
            self.close_requested = True
            await self.seed.finish()

        finish = asyncio.create_task(finish_input())
        try:
            async with asyncio.timeout(STOP_TIMEOUT):
                done, _ = await asyncio.wait((finish, upstream), return_when=asyncio.FIRST_COMPLETED)
                if finish in done:
                    await finish
                await asyncio.shield(upstream)
        except TimeoutError as exc:
            raise InterviewError("尚未确认最后一段讲述已保存，请刷新后核对", 503) from exc
        finally:
            finish.cancel()
            tasks = [finish]
            if silence is not None:
                silence.cancel()
                tasks.append(silence)
            await asyncio.gather(*tasks, return_exceptions=True)

    async def read_browser(self):
        while True:
            frame = await self.ws.receive()
            if frame["type"] == "websocket.disconnect":
                self.attached = False
                return
            pcm = frame.get("bytes")
            if pcm is not None:
                if len(pcm) != 640:
                    raise InterviewError("麦克风音频帧长度无效", 422)
                if pcm.strip(b"\0"):
                    self.audio_frames += 1
                await self.seed.send_audio(pcm)
                continue
            try:
                control = json.loads(frame["text"])
            except (KeyError, ValueError):
                raise InterviewError("语音控制消息格式无效", 422) from None
            if control == {"type": "stop"}:
                return
            raise InterviewError("通话中只接受音频或停止请求", 422)

    async def caption(self, turn, role, text):
        if text and not self.stopping:
            await self.send({"type": "caption", "turn_id": turn.key, "role": role, "text": text})

    async def read_seed(self):
        while True:
            event = await self.seed.recv()
            kind = event["type"]
            if kind == "session.closed":
                return
            if kind == "input_audio_buffer.committed":
                self.commit_ack.set()
            elif kind.startswith(ASR):
                await self.asr_event(event, kind.removeprefix(ASR))
            elif kind in {"response.created", "response.canceled",
                          "response.output_text.delta", "response.output_text.done",
                          "response.output_audio.started", "response.output_audio.delta",
                          "response.output_audio.done"}:
                await self.response_event(event)

    async def asr_event(self, event, kind):
        if kind not in {"started", "delta", "completed", "failed"}:
            return
        turn = self.turns.input(event)
        if turn.first_frame is None:
            turn.first_frame = self.audio_frames
        if turn.transcript is not None:
            return
        if kind == "failed":
            raise InterviewError("语音识别失败，请重新讲述", 502)
        self.recognized.clear()
        if kind == "delta":
            turn.draft = event.get("delta", "")
            await self.caption(turn, "user", turn.draft)
        elif kind == "completed":
            turn.transcript = (event.get("transcript") or event.get("text") or turn.draft).strip()
            # 以“完成时已发送的音频帧数”为准；否则正常一轮结束后停止，会被误判为还有未确认语音。
            self.confirmed_frames = max(self.confirmed_frames, self.audio_frames)
            self.tail_final.set()
            if not any(t.input_started and t.transcript is None for t in self.turns.pending):
                self.recognized.set()
            await self.caption(turn, "user", turn.transcript)
            await self.flush()

    async def response_event(self, event):
        kind = event["type"]
        audio_tail = kind in {"response.output_audio.delta", "response.output_audio.done"}
        if audio_tail and not (event.get("response_id") or event.get("question_id")):
            turn = self.audio_turn
        else:
            turn = self.turns.response(event)
        if turn is None or turn.canceled:
            return
        if kind == "response.canceled":
            turn.canceled = True
            if turn is self.turns.output or turn is self.audio_turn:
                await self.send({"type": "interrupt"})
            if turn is self.audio_turn:
                self.audio_turn = None
        elif kind in {"response.created", "response.output_audio.started"}:
            if turn is self.turns.output and not turn.ended:
                if kind == "response.output_audio.started":
                    turn.audio_started = True
                    self.audio_turn = turn
                if not self.stopping:
                    await self.send({"type": "speaking"})
        elif kind == "response.output_audio.delta":
            if turn is not self.turns.output or turn.ended or self.stopping:
                return
            try:
                pcm = base64.b64decode(event["delta"], validate=True)
                if not pcm or len(pcm) % 2:
                    raise ValueError
            except (KeyError, TypeError, ValueError):
                raise InterviewError("语音模型返回的音频无效", 502) from None
            await self.send(pcm)
            # 第一段音频真正发出后再发字幕，避免字幕早于语音。
            if turn.text and not turn.caption_sent:
                await self.caption(turn, "assistant", turn.text)
                turn.caption_sent = True
        elif kind.startswith("response.output_text.") and not turn.greeting and turn.answer is None:
            if kind.endswith(".delta"):
                turn.text += event.get("delta", "")
            else:
                turn.answer = (event.get("text") or turn.text).strip()
                turn.text = turn.answer
            if turn is self.turns.output and turn.caption_sent:
                await self.caption(turn, "assistant", turn.text)
                turn.caption_sent = True
        elif kind == "response.output_audio.done":
            turn.ended = True
            if turn is self.audio_turn:
                self.audio_turn = None
            if turn is self.turns.output and not self.stopping:
                await self.send({"type": "listening"})
        await self.flush()

    async def flush(self, *, stopped=False, confirmed_only=False):
        while self.turns.pending:
            turn = self.turns.pending[0]
            if turn.transcript is None and confirmed_only and turn.draft.strip():
                # 挂断时 final 可能还没到；先用已收到的 ASR 草稿保住这一轮，
                # 避免用户点第二次或整段讲述丢失。
                turn.transcript = turn.draft.strip()
            if turn.transcript is None:
                if confirmed_only:
                    self.turns.pending.popleft()
                    continue
                if stopped:
                    raise InterviewError("未收到最后一段讲述的最终转写", 502)
                return
            if turn.transcript:
                if turn.answer and not turn.canceled and (turn.ended or stopped):
                    await self.save(turn, reply=turn.answer)
                elif turn.canceled or stopped:
                    await self.save(turn, interrupted=True)
                else:
                    if not turn.input_saved:
                        await self.save(turn)
                        turn.input_saved = True
                    return
                if not confirmed_only:
                    await self.send({"type": "turn.saved", "turn_id": turn.key})
            self.turns.pending.popleft()
