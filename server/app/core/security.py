import asyncio
import hashlib
import hmac
import secrets
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

from fastapi import HTTPException, Request
from sqlalchemy import select

from ..models import Session, User, Workspace
from .config import secure_origin
from .util import digest, now_iso

# 每次约 32 MiB。单独限制并发，避免挤占邮件、图片和同步所需的工作线程。
_PASSWORD_WORKERS = ThreadPoolExecutor(max_workers=2, thread_name_prefix="password")
_CURRENT = (32768, 8, 3)
_LEGACY = (16384, 8, 1)
_PREFIX = "scrypt$" + "$".join(map(str, _CURRENT)) + "$"
# 邮箱不存在时按当前成本做同样的校验。
ABSENT_PASSWORD = _PREFIX + "00" * 16 + "$" + "00" * 64


async def run_password_work(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(_PASSWORD_WORKERS, fn, *args)


def _derive(password: str, salt: bytes, params: tuple[int, int, int]) -> bytes:
    n, r, p = params
    return hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, maxmem=64 * 1024 * 1024)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    return _PREFIX + salt.hex() + "$" + _derive(password, salt, _CURRENT).hex()


def needs_upgrade(stored: str) -> bool:
    return not stored.startswith(_PREFIX)


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, n, r, p, salt, key = stored.split("$")
        params = int(n), int(r), int(p)
        if scheme != "scrypt" or params not in (_LEGACY, _CURRENT) or len(salt) != 32 or len(key) != 128:
            return False
        got = _derive(password, bytes.fromhex(salt), params)
        matches = hmac.compare_digest(got, bytes.fromhex(key))
    except ValueError:
        return False
    if not matches and params == _LEGACY:
        # 填补旧账号失败时缺少的计算量，避免从响应快慢区分旧账号和不存在的邮箱。
        _derive(password, bytes.fromhex(salt), (16384, 8, 5))
    return matches


def fail(status: int, code: str, message: str):
    """所有接口错误统一为 {"detail": {"code", "message"}}。"""
    raise HTTPException(status, {"code": code, "message": message})


@dataclass(frozen=True)
class Identity:
    user: User
    session: Session
    workspace: Workspace


def bearer(request: Request) -> str:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


async def resolve_session(db, token: str, *, management: bool = False) -> Identity | None:
    async with db.read() as s:
        row = (await s.execute(
            select(User, Session, Workspace)
            .join(Session, Session.user_id == User.id).join(Workspace, Workspace.user_id == User.id)
            .where(Session.token_hash == digest(token), Session.revoked_at.is_(None), Session.expires_at > now_iso())
            .where(Session.admin_verified_at.is_not(None) if management else Session.admin_verified_at.is_(None))
        )).first()
    return Identity(*row) if row else None


async def current(request: Request) -> Identity:
    """登录会话。应用登录与 AI 授权分离，个人令牌和 OAuth 凭据在此不可用。"""
    token = bearer(request)
    identity = await resolve_session(request.app.state.db, token) if token else None
    if not identity:
        fail(401, "unauthenticated", "登录已失效，请重新登录")
    if identity.user.role == "disabled":
        fail(403, "disabled", "账号已停用")
    return identity


async def lock_identity(s, identity: Identity) -> User:
    """签发新授权前与找回、停用串行，不能用排队前的旧会话重新授权。"""
    user = await s.get(User, identity.user.id, with_for_update=True)
    session = await s.get(Session, identity.session.id, with_for_update=True)
    if not user or not session or session.revoked_at or session.expires_at <= now_iso():
        fail(401, "unauthenticated", "登录已失效，请重新登录")
    if user.role == "disabled":
        fail(403, "disabled", "账号已停用")
    return user


ADMIN_PATH = "/api/v2/admin"


def admin_cookie(request: Request) -> str:
    return "__Secure-tempolist_admin" if request.app.state.settings.public_url.startswith("https://") else "tempolist_admin_dev"


def check_admin_source(request: Request, session_id: str):
    """浏览器同源 GET 可不带 Origin。写入必须核对 Origin，每次请求还需绑定本页获取的会话编号。"""
    public = request.app.state.settings.public_url
    origin = request.headers.get("origin")
    host = request.headers.get("host", "").lower()
    if public.startswith("http://") and public != "http://" + host:
        # 本地开发代理与后端端口不同。只接受与当前 Host 完全一致的 HTTP 回环来源。
        try:
            public = secure_origin("http://" + host)
        except ValueError:
            fail(403, "admin_source", "请从管理后台所在站点操作")
    if (public.split("://", 1)[1] != host or ((request.method != "GET" or origin is not None) and origin != public)
            or request.headers.get("sec-fetch-site", "same-origin") != "same-origin"):
        fail(403, "admin_source", "请从管理后台所在站点操作")
    if request.headers.get("x-admin-session") != session_id:
        fail(403, "admin_changed", "管理会话已改变，请刷新页面")


async def admin(request: Request) -> Identity:
    if "authorization" in request.headers:
        fail(403, "forbidden", "请使用管理员账号和验证器登录后台")
    # 升级前曾交给脚本的 Bearer 不能搬进 Cookie 继续使用。
    token = request.cookies.get(admin_cookie(request), "")
    identity = await resolve_session(request.app.state.db, token, management=True) if token.startswith("ta_") else None
    if not identity:
        fail(401, "unauthenticated", "登录已失效，请重新登录")
    if identity.user.role != "admin":
        fail(403, "forbidden", "请使用管理员账号和验证器登录后台")
    restore = request.method == "GET" and request.url.path == ADMIN_PATH + "/session"
    check_admin_source(request, "restore" if restore else identity.session.id)
    return identity
