"""静态资源：用户端在 /，管理后台在 /admin。必须最后注册，未命中的页面地址回退到各自的 index.html。"""
from fastapi import APIRouter, Request
from fastapi.responses import PlainTextResponse
from fastapi.staticfiles import StaticFiles
from starlette.convertors import StringConvertor, register_url_convertor
from starlette.exceptions import HTTPException


class PageConvertor(StringConvertor):
    """接口前缀不匹配本路由，照常得到 404 或 405，不会拿到网页。"""

    regex = r"(?!(?:api|mcp|\.well-known|oauth(?!/authorize$))(?:/|$)).*"


register_url_convertor("page", PageConvertor())
router = APIRouter()

# 个人清单可以切换 HTTPS 站点，管理后台只连接当前站点。
CSP = "; ".join([
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    "script-src-attr 'none'", "frame-src 'none'", "worker-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
])


@router.api_route("/{path:page}", methods=["GET", "HEAD"], include_in_schema=False)
async def page(path: str, request: Request):
    settings = request.app.state.settings
    top, _, rest = path.partition("/")
    dist, path = (settings.admin_dist, rest) if top == "admin" else (settings.web_dist, path)
    if not (dist / "index.html").is_file():
        return PlainTextResponse("前端尚未构建。在项目根目录运行 pnpm build，或用 WEB_DIST、ADMIN_DIST 指定构建目录。\n", 503)
    files = StaticFiles(directory=dist)
    try:
        response = await files.get_response(path, request.scope)
    except HTTPException:
        # 带扩展名的和 assets 下的是文件。缺失时给 404，避免旧脚本地址拿到网页。
        if path.startswith("assets/") or "." in path.rsplit("/", 1)[-1]:
            raise
        response = await files.get_response("index.html", request.scope)
    response.headers["Cache-Control"] = "public, max-age=31536000, immutable" if path.startswith("assets/") else "no-cache"
    connect = "'self'" if top == "admin" else "'self' https: http://localhost:* http://127.0.0.1:*"
    response.headers["Content-Security-Policy"] = f"{CSP}; connect-src {connect}"
    return response
