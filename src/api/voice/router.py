"""录音文件转写与实时访谈语音接口。"""

import asyncio
import re
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from openai import OpenAIError
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from ...service.auth import AuthError
from ...service.auth.service import public_session_id
from ...service.interview import InterviewError
from ...service.voice.transcription import transcribe_audio
from ..auth.dependencies import SESSION_COOKIE, get_current_user_id

router = APIRouter()
MINI_FRAME_IDLE_SECONDS = 30
MAX_ASR_BYTES = 10 * 1024 * 1024


@router.post("/api/speech/transcribe", dependencies=[Depends(get_current_user_id)], summary="录音转文字")
def transcribe_speech(audio: UploadFile) -> dict[str, str]:
    wav = audio.file.read(MAX_ASR_BYTES + 1)
    if not wav:
        raise HTTPException(422, "录音为空，请再说一次。")
    if len(wav) > MAX_ASR_BYTES:
        raise HTTPException(413, "录音超过 10 MB，请缩短后重试。")
    try:
        text = transcribe_audio(wav)
    except OpenAIError:
        raise HTTPException(502, "语音识别暂时不可用，请重试。") from None
    if not text:
        raise HTTPException(422, "没有听清，请再说一次。")
    return {"text": text}


class VoiceStart(BaseModel):
    type: Literal["start"]
    token: str | None = None
    session_id: str | None = None
    resume_kind: Literal["home_return", "pause_replay", "pause_continue"] | None = None
    resume_message_id: str | None = Field(default=None, min_length=1, max_length=128)
    resume_request_id: str | None = Field(default=None, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


def _secure_scheme(ws: WebSocket) -> str:
    # 使用 ASGI 服务器已解析的协议，不自行信任客户端提供的转发头。
    scheme = "https" if ws.url.scheme == "wss" else "http"
    if scheme == "http" and ws.url.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise AuthError("请通过 HTTPS 开始语音讲述", 403)
    return scheme


def _check_origin(ws: WebSocket) -> None:
    scheme = _secure_scheme(ws)
    origins = ws.headers.getlist("origin")
    fetch_site = ws.headers.getlist("sec-fetch-site")
    if origins != [f"{scheme}://{ws.url.netloc}"] or (fetch_site and fetch_site != ["same-origin"]):
        raise AuthError("请从当前站点开始语音讲述", 403)


async def _read_start(ws: WebSocket) -> VoiceStart:
    try:
        frame = await asyncio.wait_for(ws.receive(), timeout=5)
    except TimeoutError:
        raise InterviewError("语音连接未收到开始指令", 408) from None
    if frame["type"] == "websocket.disconnect":
        raise WebSocketDisconnect(frame["code"])
    raw = frame.get("text")
    if not raw or len(raw.encode("utf-8")) > 4096:
        raise InterviewError("无效的语音开始指令", 422)
    try:
        return VoiceStart.model_validate_json(raw)
    except ValidationError:
        raise InterviewError("无效的语音开始指令", 422) from None


def _login_token(ws: WebSocket, start: VoiceStart) -> str:
    cookie = ws.cookies.get(SESSION_COOKIE)
    if start.session_id is not None:
        if start.token is not None:
            raise AuthError("登录方式无效", 422)
        if not cookie:
            raise AuthError("请重新登录", 401)
        if public_session_id(cookie) != start.session_id:
            raise AuthError("登录状态已变化，请重新确认。", 409)
        return cookie
    if not start.token:
        raise AuthError("请重新登录", 401)
    if cookie and cookie != start.token:
        raise AuthError("登录状态已变化，请重新确认。", 409)
    return start.token


@router.websocket("/api/interviews/{interview_id}/voice/ws")
async def interview_voice(ws: WebSocket, interview_id: str):
    await _serve(ws, interview_id, mini_program=False)


@router.websocket("/api/interviews/{interview_id}/voice/mini-ws")
async def mini_program_voice(ws: WebSocket, interview_id: str):
    await _serve(ws, interview_id, mini_program=True)


def _mini_program_token(ws: WebSocket) -> str:
    _secure_scheme(ws)
    # 小程序可设置握手头。此入口只接受显式持有的客户端令牌，不接受环境 Cookie。
    authorization = ws.headers.getlist("authorization")
    credential = authorization[0] if len(authorization) == 1 else ""
    match = re.fullmatch(r"Bearer ([A-Za-z0-9_-]{43})", credential, re.IGNORECASE | re.ASCII)
    if not match or SESSION_COOKIE in ws.cookies:
        raise AuthError("请重新登录后开始语音讲述", 401)
    return match[1]


async def _serve(ws: WebSocket, interview_id: str, *, mini_program: bool):
    await ws.accept()
    try:
        if mini_program:
            token = _mini_program_token(ws)
            start = await _read_start(ws)
            if start.token is not None or start.session_id is not None:
                raise AuthError("登录方式无效", 422)
        else:
            _check_origin(ws)
            start = await _read_start(ws)
            token = _login_token(ws, start)
        user = await run_in_threadpool(ws.app.state.auth.get_user, token)
        if user["is_guest"]:
            raise AuthError("请先注册或登录账号", 403)
        voice = ws.app.state.seed_voice
        if voice is None:
            raise InterviewError("实时语音暂未启用，请稍后重试", 503)
        options = start.model_dump(exclude={"session_id", "token"}, exclude_none=True)
        if mini_program:
            # 微信可能冻结 JS 而继续维持底层 socket。即使人在思考，正常麦克风仍持续发送静音帧。
            await voice.run(ws, user["id"], interview_id, options, frame_idle_seconds=MINI_FRAME_IDLE_SECONDS)
        else:
            await voice.run(ws, user["id"], interview_id, options)
    except WebSocketDisconnect:
        return
    except (AuthError, InterviewError) as exc:
        try:
            error = {"type": "error", "message": str(exc), "status": exc.status_code}
            if isinstance(exc, InterviewError) and exc.code:
                error["code"] = exc.code
            await ws.send_json(error)
            await ws.close(code=1008 if exc.status_code < 500 else 1011)
        except WebSocketDisconnect:
            pass
