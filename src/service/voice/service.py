"""浏览器 PCM 与 Seed-Realtime 的双向连接以及访谈轮次保存。"""

import asyncio
import base64
import json
import os

from anyio import CancelScope
from starlette.concurrency import run_in_threadpool
from starlette.websockets import WebSocketDisconnect

from ...common.volcengine_seed import SeedDisconnected, SeedError
from ..interview import InterviewError
from ..memory.tool import MEMORY_TOOL, MemoryTool
from .turns import Turns

ASR = "conversation.item.input_audio_transcription."
STOP_TIMEOUT = 3.0  # 页面已先弹确认页；最多等 3 秒 final，超时用 ASR 草稿保存。
MEMORY_TIMEOUT = 0.8


class SeedVoiceService:
    def __init__(self, provider, interview, *, memory_service=None):
        self.memory_service = memory_service
        self.provider = provider
        self.interview = interview

    async def run(self, ws, user_id, interview_id, start, *, frame_idle_seconds=None):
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
            info = await run_in_threadpool(ws.app.state.basic_info.get, user_id)
            voice_key = (
                "VOLC_REALTIME_VOICE_MALE"
                if info["gender"] == "female"
                else "VOLC_REALTIME_VOICE_FEMALE"
            )
            voice = os.environ[voice_key].strip()

            photo = context.get("photo")
            tool = MemoryTool(self.memory_service, user_id) if self.memory_service else None
            async with self.provider.session(
                context["instructions"], context["history"], voice=voice, with_image=photo is not None,
                tools=[{"type": "function", **MEMORY_TOOL}] if tool else [],
            ) as seed:
                async def save(turn, *, reply=None, interrupted=False):
                    if turn.photo_message_id:
                        return await run_in_threadpool(
                            self.interview.finish_voice_photo, user_id, interview_id,
                            turn.photo_message_id, reply,
                        )
                    return await run_in_threadpool(
                        self.interview.save_seed_turn, user_id, interview_id,
                        turn.key, turn.transcript, reply=reply, interrupted=interrupted,
                    )

                call = _Call(ws, seed, save, context["opening_id"], memory_tool=tool,
                             frame_idle_seconds=frame_idle_seconds)
                await call.run(context["opening"], photo)
                # stopped 之后页面可能马上续聊或整理，不要让它等待上游 TCP 关闭。
                await release()
                stopped = {"type": "stopped"}
                if call.frame_idle:
                    stopped["reason"] = "frame_idle"
                await call.send(stopped)
                if call.attached:
                    await ws.close()
        except SeedError as exc:
            raise InterviewError(str(exc), exc.status_code) from exc
        finally:
            await release()


class _Call:
    def __init__(self, ws, seed, save, opening_id, *, memory_tool=None, frame_idle_seconds=None):
        self.memory_tool = memory_tool
        self.searched_turn = None
        self.call_ids = set()
        self.tool_tasks = set()
        self.ws, self.seed, self.save = ws, seed, save
        self.turns = Turns(seed.dialog_id, opening_id)
        self.audio_turn = None
        self.attached = True
        self.stopping = False
        self.audio_frames = 0
        self.frame_idle_seconds = frame_idle_seconds
        self.frame_idle = False
        self.tail_final = asyncio.Event()
        self.tail_final.set()
        self.processing_event = asyncio.Lock()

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

    async def run(self, opening, photo):
        self.starting_photo = photo is not None
        if photo:
            await self.seed.send_image(photo["jpeg"])
            self.turns.begin_photo(photo["message_id"])
        else:
            # 页面在 ready 里知道接下来要播已保存的开场，先不上行麦克风，
            # 否则外放的首问回声会被上游判停当成用户插话。
            ready = {"type": "ready"}
            if opening:
                ready["opening"] = True
            await self.send(ready)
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
                if upstream not in done:
                    await self.drain(upstream)
                else:
                    await upstream
            finally:
                tasks = (browser, upstream, *self.tool_tasks)
                for task in tasks:
                    task.cancel()
                with CancelScope(shield=True):
                    await asyncio.gather(*tasks, return_exceptions=True)
            await self.flush(stopped=True)
        except (SeedError, InterviewError, asyncio.CancelledError) as exc:
            retrying_save = (self.stopping and bool(self.turns.pending) and isinstance(exc, InterviewError)
                             and exc.code == "INTERVIEW_SAVE_PENDING")
            with CancelScope(shield=True):
                await self.flush(stopped=True, notify=False)
            if retrying_save:
                return
            raise

    async def drain(self, upstream):
        async def finish_input():
            try:
                if not self.tail_final.is_set():
                    await self.seed.commit_audio()
                while not self.tail_final.is_set():
                    # 挂断后继续送静音，让服务端判断最后一句已结束。
                    await self.seed.send_silence()
                    await asyncio.sleep(0.02)
                await self.seed.finish()
            except SeedDisconnected:
                # Input may already be closed. Keep reading queued transcriptions.
                return

        finish = asyncio.create_task(finish_input())
        try:
            async with asyncio.timeout(STOP_TIMEOUT):
                done, _ = await asyncio.wait((finish, upstream), return_when=asyncio.FIRST_COMPLETED)
                if finish in done:
                    await finish
                await asyncio.shield(upstream)
        except TimeoutError:
            # Let an in-flight database write finish before canceling the reader.
            async with self.processing_event:
                if upstream.done():
                    await upstream
                else:
                    upstream.cancel()
        finally:
            finish.cancel()
            await asyncio.gather(finish, return_exceptions=True)

    async def read_browser(self):
        if self.starting_photo:
            # 浏览器收到 ready 后才会上行麦克风，先用静音让 Seed 判定触发语结束。
            await self.seed.send_photo_trigger()
            try:
                async with asyncio.timeout(8):
                    while self.starting_photo:
                        await self.seed.send_silence()
                        await asyncio.sleep(0.02)
            except TimeoutError:
                raise InterviewError("照片回复超时，请继续讲述", 504) from None
        while True:
            if self.frame_idle_seconds is None:
                frame = await self.ws.receive()
            else:
                try:
                    async with asyncio.timeout(self.frame_idle_seconds):
                        frame = await self.ws.receive()
                except TimeoutError:
                    # An idle native client may never send stop or disconnect. Follow
                    # the normal stop path to commit pending ASR and release the claim.
                    self.frame_idle = True
                    break
            if frame["type"] == "websocket.disconnect":
                self.attached = False
                break
            pcm = frame.get("bytes")
            if pcm is not None:
                if len(pcm) != 640:
                    raise InterviewError("麦克风音频帧长度无效", 422)
                if pcm.strip(b"\0"):
                    self.audio_frames += 1
                    self.tail_final.clear()
                await self.seed.send_audio(pcm)
                continue
            try:
                control = json.loads(frame["text"])
            except (KeyError, ValueError):
                raise InterviewError("语音控制消息格式无效", 422) from None
            if control == {"type": "stop"}:
                break
            raise InterviewError("通话中只接受音频或停止请求", 422)
        self.stopping = True

    async def caption(self, turn, role, text):
        if text and not self.stopping:
            await self.send({"type": "caption", "turn_id": turn.key, "role": role, "text": text})

    async def read_seed(self):
        while True:
            try:
                event = await self.seed.recv()
            except SeedDisconnected:
                if self.stopping:
                    return
                raise
            kind = event["type"]
            if kind == "session.closed":
                if not self.stopping:
                    raise SeedError("语音服务连接已中断。")
                return
            if kind == "response.function_call_arguments.done" and self.memory_tool and not self.stopping:
                # 检索期间继续接收语音和打断事件。
                turn = self.memory_turn(event)
                task = asyncio.create_task(self.reply_memory(event, turn))
                self.tool_tasks.add(task)
                task.add_done_callback(self.tool_tasks.discard)
                continue
            async with self.processing_event:
                if kind.startswith(ASR):
                    await self.asr_event(event, kind.removeprefix(ASR))
                elif kind in {"response.created", "response.canceled",
                              "response.output_text.delta", "response.output_text.done",
                              "response.output_audio.started", "response.output_audio.delta",
                              "response.output_audio.done"}:
                    await self.response_event(event)

    def memory_turn(self, event):
        # 工具事件不创建新轮次。能确定属于当前轮时才允许查本人故事。
        if not self.turns.pending:
            return None
        turn = self.turns.pending[-1]
        qid, rid = event.get("question_id"), event.get("response_id")
        if qid and qid not in (turn.question_id, turn.item_id):
            return None
        # response.created 有时只带 question_id，工具事件才第一次出现 response_id。
        if rid and self.turns.by_id.get(("response_id", rid), turn) is not turn:
            return None
        if not qid and len(self.turns.pending) > 1 and (not rid or rid != turn.response_id):
            return None
        return turn

    async def reply_memory(self, event, turn):
        def current():
            return (self.attached and not self.stopping and turn is not None
                    and not turn.canceled and not turn.ended and self.turns.pending
                    and self.turns.pending[-1] is turn)

        calls = {
            item["call_id"]: (item.get("name"), item.get("arguments"))
            for item in event.get("items", []) if item.get("call_id") and item["call_id"] not in self.call_ids
        }
        if not calls:
            return
        self.call_ids.update(calls)
        results = None
        if current() and not turn.photo_message_id and turn is not self.searched_turn:
            self.searched_turn = turn
            try:
                results = await asyncio.wait_for(asyncio.to_thread(self.memory_tool.run, calls), MEMORY_TIMEOUT)
            except TimeoutError:
                pass  # 超时就用空结果继续访谈。

        if current() or (turn is None and self.attached and not self.stopping):
            try:
                await self.seed.send_tool_results(results or {cid: {"matches": []} for cid in calls})
            except SeedError:
                # 连接状态仍由 read_seed 统一处理。
                return

    async def asr_event(self, event, kind):
        if kind not in {"started", "delta", "completed", "failed"}:
            return
        turn = self.turns.input(event)
        if turn.photo_message_id:
            # 按轮次过滤触发语，用户自己说出同一句话仍然正常记录。
            if kind in {"completed", "failed"}:
                turn.transcript = ""
            return
        if turn.first_frame is None:
            turn.first_frame = self.audio_frames
        if turn.transcript is not None:
            return
        if kind == "failed" and not self.stopping:
            raise InterviewError("语音识别失败，请重新讲述", 502)
        self.tail_final.clear()
        if kind == "delta":
            draft = (event.get("delta") or "").strip()
            if draft:
                turn.draft = draft
                await self.caption(turn, "user", draft)
        elif kind == "completed":
            turn.transcript = ((event.get("transcript") or "").strip()
                               or (event.get("text") or "").strip() or turn.draft)
            # An older turn's final can arrive after audio for a new utterance.
            # The provider gives no end-frame offset. Do not acknowledge these
            # later frames just because the older result was delivered late.
            if turn.first_frame == self.audio_frames and not any(
                t.input_started and t.transcript is None and not t.photo_message_id for t in self.turns.pending
            ):
                self.tail_final.set()
            await self.caption(turn, "user", turn.transcript)
            if not self.stopping:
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
        # Some replies identify their user turn before the first ASR event.
        if not turn.greeting and turn.first_frame is None:
            turn.first_frame = self.audio_frames
        if self.starting_photo and turn.photo_message_id:
            self.starting_photo = False
            # 照片开场同样是页面接通后的第一段播报，先不上行麦克风。
            await self.send({"type": "ready", "photo": True, "opening": True})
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
        if not self.stopping:
            await self.flush()

    async def flush(self, *, stopped=False, notify=True):
        while self.turns.pending:
            turn = self.turns.pending[0]
            if stopped and turn.transcript is None:
                turn.transcript = turn.draft
            if turn.transcript is None and not turn.photo_message_id:
                return
            if turn.transcript or turn.photo_message_id:
                if turn.answer and not turn.canceled and (turn.ended or stopped):
                    await self.save(turn, reply=turn.answer)
                elif turn.canceled or stopped:
                    await self.save(turn, interrupted=True)
                else:
                    if not turn.input_saved:
                        await self.save(turn)
                        turn.input_saved = True
                    return
                if notify:
                    await self.send({"type": "turn.saved", "turn_id": turn.key})
            self.turns.pending.popleft()
