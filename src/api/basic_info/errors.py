"""只在个人信息接口上隐藏校验错误中的用户输入和数据库错误详情。"""

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
import psycopg

from ...service.auth import AuthError
from ...service.basic_info import IncompleteBasicInfo


class BasicInfoRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request: Request):
            try:
                return await handler(request)
            except RequestValidationError:
                response = JSONResponse({"detail": "请检查姓名、出生年代、性别和主要职业。"}, status_code=422)
            except IncompleteBasicInfo as exc:
                response = JSONResponse({"detail": str(exc)}, status_code=422)
            except AuthError as exc:
                response = JSONResponse({"detail": str(exc)}, status_code=exc.status_code)
                response.headers["WWW-Authenticate"] = "Bearer"
            except psycopg.Error:
                response = JSONResponse({"detail": "个人信息暂时不可用，请稍后重试。"}, status_code=503)
            response.headers["Cache-Control"] = "private, no-store"
            return response

        return handle
