"""读取与编辑当前登录用户的传记和封面。"""

from typing import Literal

from fastapi import APIRouter, Depends, File, Form, Request, Response, UploadFile
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from ...service.home import HomeError
from ..auth.dependencies import get_current_user_id
from .ai import router as ai_router

router = APIRouter(prefix="/api/biography", tags=["传记"])
router.include_router(ai_router)


class BiographyUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    body: str = Field(min_length=1)
    expected_updated_time: AwareDatetime


@router.get("")
def get_biography(request: Request, user_id: int = Depends(get_current_user_id)):
    book = request.app.state.home.get_biography(user_id)
    book["cover"] = request.app.state.covers.get(user_id) if book["body"] else None
    return book


@router.post("")
@router.patch("")
def update_biography(body: BiographyUpdate, request: Request, user_id: int = Depends(get_current_user_id)):
    return request.app.state.home.update_biography(user_id, body.body, body.expected_updated_time)


@router.post("/cover")
@router.put("/cover")
def save_cover(
    request: Request,
    title: str = Form(..., max_length=100),
    color: Literal["pine", "sand", "wine", "blue", "clay"] = Form(...),
    subtitle: str = Form("", max_length=200),
    author_name: str = Form("", max_length=50),
    photo: UploadFile | None = File(None),
    remove_photo: bool = Form(False),
    user_id: int = Depends(get_current_user_id),
):
    """保存整套封面文字与配色。照片默认保留，传新图替换，remove_photo 为真时移除。"""
    if not title.strip():
        raise HomeError("请填写书名", 422)
    if photo and remove_photo:
        raise HomeError("更换照片和移除照片只能选择一项", 422)
    return request.app.state.covers.save(
        user_id, title=title.strip(), color=color,
        subtitle=subtitle.strip() or None, author_name=author_name.strip() or None,
        photo=photo.file if photo else None, remove_photo=remove_photo,
    )


@router.get("/cover/photo")
def read_cover_photo(request: Request, user_id: int = Depends(get_current_user_id)):
    data, mime_type = request.app.state.covers.read_photo(user_id)
    return Response(data, media_type=mime_type, headers={
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    })
