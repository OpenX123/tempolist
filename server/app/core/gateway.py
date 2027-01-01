"""ASGI 入口按连接来源和业务分类限流。在读取请求体、解析上传和查找凭据前执行。"""
from fastapi import Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import OperationalError
from starlette.types import ASGIApp, Receive, Scope, Send

from . import rate

DEFAULTS = {
    "auth": 120, "register": 20, "mail": 20, "pair": 30, "oauth": 180, "mcp": 3600,
    "image": 120, "import": 600, "sync": 1800, "events": 90, "api": 900,
}


def parse_limits(raw: str) -> dict[str, int]:
    limits = DEFAULTS.copy()
    for pair in raw.split(",") if raw.strip() else ():
        name, _, value = pair.strip().partition("=")
        if name not in limits or not value.isascii() or not value.isdecimal() or int(value) < 1:
            raise ValueError("GATEWAY_LIMITS 需要逗号分隔的 分类=每分钟正整数")
        limits[name] = int(value)
    return limits


def category(path: str, method: str) -> str | None:
    path = path.rstrip("/")
    if path == "/mcp":
        return "mcp"
    if path.startswith(("/oauth/", "/api/v2/oauth/", "/.well-known/oauth-")) and path != "/oauth/authorize":
        return "oauth"
    if not path.startswith("/api/v2/"):
        return None
    endpoint = path.removeprefix("/api/v2/")
    if endpoint in ("setup", "auth/register"):
        return "register"
    if endpoint in ("auth/verify-email", "auth/forgot"):
        return "mail"
    if endpoint in ("pair", "ai/pairing"):
        return "pair"
    if endpoint in ("auth/security-events", "auth/security-events/read"):
        return "api"  # 账号提醒的定期查询不占用同一出口的登录额度。
    if endpoint.startswith(("auth/", "admin/session")):
        return "auth"
    if endpoint == "images" and method == "POST":
        return "image"
    if endpoint == "imports" or endpoint.startswith(("imports/", "transfer/")):
        return "import"
    if endpoint in ("snapshot", "changes", "operations", "devices/ack"):
        return "sync"
    if endpoint == "events":
        return "events"
    return "api"


class Gateway:
    def __init__(self, app: ASGIApp, limits: dict[str, int]):
        self.app = app
        self.limits = limits

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] == "http" and scope["method"] != "OPTIONS":
            rejection = await self.check(Request(scope))
            if rejection is not None:
                return await rejection(scope, receive, send)
        await self.app(scope, receive, send)

    async def check(self, request: Request) -> JSONResponse | None:
        path, source = request.scope["path"], rate.source(request)
        group = category(path, request.method)
        # 容器在本机请求能力接口检查存活性。长连接只对建立连接的请求计一次。
        if not group or (path == "/api/v2/capabilities" and source in ("127.0.0.1", "::1")):
            return None
        rule = {rate.key("gateway", group, source): self.limits[group]}
        try:
            wait = await rate.hit(request.app.state.db, group, rule)
        except OperationalError as exc:
            if "locked" not in str(exc.orig).lower():
                raise
            return busy()
        if not wait:
            return None
        body = {"detail": {"code": "too_many", "message": "请求过于频繁，请稍后重试"}}
        if group == "mcp":
            body = {"jsonrpc": "2.0", "error": {"code": 429, "message": "请求过于频繁，请稍后重试"}}
        elif path.startswith("/oauth/"):
            body = {"error": "temporarily_unavailable"}
        return JSONResponse(body, 429, headers={"Retry-After": str(wait), "Cache-Control": "no-store"})


def busy():
    return JSONResponse({"detail": {"code": "busy", "message": "写入繁忙，请稍后重试"}}, 503, {"Retry-After": "1"})
