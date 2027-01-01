import logging
from contextlib import asynccontextmanager
from importlib import import_module

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy.exc import OperationalError

from .core import gateway
from .core.config import Settings
from .core.db import Database
from .core.events import Hub
from .core.requests import BodyLimit, redact_access

# 各业务模块的路由。模块可选提供 lifespan(app) 异步上下文，用于后台任务。
MODULES = ["app.auth.router", "app.sync.router", "app.admin.router", "app.mcp.router", "app.transfer.router", "app.images", "app.web"]


def create_app(settings: Settings | None = None) -> FastAPI:
    logging.getLogger("uvicorn.access").addFilter(redact_access)
    settings = settings or Settings.from_env()
    modules = [import_module(m) for m in MODULES]

    @asynccontextmanager
    async def lifespan(app):
        contexts = [m.lifespan(app) for m in modules if hasattr(m, "lifespan")]
        for c in contexts:
            await c.__aenter__()
        try:
            yield
        finally:
            for c in reversed(contexts):
                await c.__aexit__(None, None, None)
            await app.state.db.dispose()

    app = FastAPI(title="时序清单", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url="/api/openapi.json")
    app.state.settings, app.state.db, app.state.hub = settings, Database(settings.database_url), Hub()
    app.add_middleware(BodyLimit)
    app.add_middleware(gateway.Gateway, limits=gateway.parse_limits(settings.gateway_limits))

    # 跨站清单和迁移只用显式授权头。禁止跨域读取带 Cookie 的后台请求。
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"],
                       expose_headers=["Retry-After", "WWW-Authenticate", "Mcp-Session-Id"])

    @app.middleware("http")
    async def headers(request: Request, call_next):
        response = await call_next(request)
        if response.status_code == 413 or response.status_code >= 500:
            logging.getLogger("uvicorn.error").warning(
                "request_rejected category=%s status=%d",
                gateway.category(request.url.path, request.method) or "web", response.status_code,
            )
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(_, exc: RequestValidationError):
        # 不回显提交的值，避免密码或令牌进入错误日志。
        fields = [".".join(str(p) for p in e["loc"][1:]) for e in exc.errors()]
        return JSONResponse({"detail": {"code": "invalid", "message": "提交内容无效", "fields": fields}}, 422)

    @app.exception_handler(OperationalError)
    async def busy(_, exc: OperationalError):
        if "locked" in str(exc.orig).lower():
            return gateway.busy()
        raise exc

    for m in modules:
        app.include_router(m.router)
    return app
