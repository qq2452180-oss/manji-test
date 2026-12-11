"""当前章的 AI 编辑接口。"""

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field

from ...service.biography.editing import review_chapter, rewrite_chapter
from ..auth.dependencies import get_current_user_id

router = APIRouter(prefix="/ai", dependencies=[Depends(get_current_user_id)])


class ChapterReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    chapter_text: str = Field(min_length=1)


class ChapterRewriteRequest(ChapterReviewRequest):
    instruction: str = Field(min_length=1)
    advice: str | None = None


class ChapterReviewResponse(BaseModel):
    advice: str


class ChapterRewriteResponse(BaseModel):
    revised_text: str


@router.post("/review", summary="生成本章修改意见")
def review(body: ChapterReviewRequest) -> ChapterReviewResponse:
    return ChapterReviewResponse(advice=review_chapter(body.chapter_text))


@router.post("/rewrite", summary="生成本章改稿预览")
def rewrite(body: ChapterRewriteRequest) -> ChapterRewriteResponse:
    revised = rewrite_chapter(body.chapter_text, body.instruction, body.advice)
    return ChapterRewriteResponse(revised_text=revised)
