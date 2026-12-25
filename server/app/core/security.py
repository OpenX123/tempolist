import hashlib
import hmac
import secrets
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select

from ..models import Session, User, Workspace
from .util import digest, now_iso

_N, _R, _P = 2**14, 8, 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P)
    return f"scrypt${_N}${_R}${_P}${salt.hex()}${key.hex()}"


def verify_password(password: str, stored: str) -> bool:
    _, n, r, p, salt, key = stored.split("$")
    got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p))
    return hmac.compare_digest(got.hex(), key)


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


async def resolve_session(db, token: str) -> Identity | None:
    async with db.read() as s:
        row = (await s.execute(
            select(User, Session, Workspace)
            .join(Session, Session.user_id == User.id).join(Workspace, Workspace.user_id == User.id)
            .where(Session.token_hash == digest(token), Session.revoked_at.is_(None), Session.expires_at > now_iso())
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


async def admin(identity: Identity = Depends(current)) -> Identity:
    if identity.user.role != "admin":
        fail(403, "forbidden", "需要管理员权限")
    return identity
