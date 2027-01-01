"""请求体上限和访问日志。未使用官方反代的部署同样有效。"""
import logging

from fastapi import HTTPException
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .gateway import category


def redact_access(record: logging.LogRecord) -> bool:
    # Uvicorn 的 h11 和 httptools 均将请求目标作为第三个参数传入。格式未知时不记录。
    args = record.args
    if not isinstance(args, tuple) or len(args) != 5 or not isinstance(args[2], str):
        return False
    record.args = (*args[:2], args[2].partition("?")[0], *args[3:])
    return True


def budget(group: str | None) -> int:
    if group in {"auth", "register", "mail", "pair", "oauth"}:
        return 65536
    if group in {"sync", "import"}:
        return 32_000_000
    return 1_048_576


class BodyLimit:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http" or scope["method"] not in ("POST", "PUT", "PATCH", "DELETE"):
            return await self.app(scope, receive, send)
        group = category(scope["path"], scope["method"])
        # 图片已有按块读入、超时和格式校验，保留其专用错误响应。
        if group == "image":
            return await self.app(scope, receive, send)
        remaining = budget(group)
        detail = {"code": "body_too_large", "message": "请求内容过大"}
        size = dict(scope["headers"]).get(b"content-length")
        if size and (not size.isdigit() or len(size) > 16 or int(size) > remaining):
            return await JSONResponse({"detail": detail}, 413)(scope, receive, send)

        async def limited() -> Message:
            nonlocal remaining
            message = await receive()
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                raise HTTPException(413, detail)
            return message

        await self.app(scope, limited, send)
