"""个人信息接口。查询和修改都只使用当前登录的账号。"""

from typing import Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from ...service.basic_info import IncompleteBasicInfo
from ..auth.dependencies import get_current_user_id
from .errors import BasicInfoRoute


router = APIRouter(prefix="/api/me", tags=["个人信息"], route_class=BasicInfoRoute)


class BasicInfo(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    real_name: str | None = Field(default=None, max_length=50)
    birth_decade: StrictInt | None = None
    gender: Literal["male", "female"] | None = None
    occupation: str | None = None

    @field_validator("real_name", "occupation")
    @classmethod
    def clean_text(cls, value: str | None) -> str | None:
        if value and "\x00" in value:
            raise ValueError("文本不能包含空字符")
        return value or None


@router.get("/basic-info", response_model=BasicInfo)
def get_basic_info(request: Request, user_id: int = Depends(get_current_user_id)):
    """首次保存前显示原有的目录资料，未填写的字段为 null。"""
    return request.app.state.basic_info.get(user_id)


@router.post("/basic-info", response_model=BasicInfo)
@router.patch("/basic-info", response_model=BasicInfo)
def patch_basic_info(body: BasicInfo, request: Request, user_id: int = Depends(get_current_user_id)):
    """只修改提交的字段。姓名可传 null 清空，出生年代、性别和主要职业必填。"""
    changes = body.model_dump(exclude_unset=True)
    if not changes:
        raise IncompleteBasicInfo("请至少提供一项要修改的个人信息。")
    return request.app.state.basic_info.patch(user_id, changes)
