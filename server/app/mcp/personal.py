"""个人 AI 权限、授权管理、个人令牌、配对码与操作记录。只处理本人数据。"""
import secrets
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import select, update

from ..auth.notifications import Alerts
from ..core.security import Identity, current, fail, lock_identity
from ..core.site import get_site
from ..core.util import digest, new_secret, now_iso
from ..models import Credential, McpCallLog, PairingCode, User
from .access import CEILING, choose, effective
from .oauth import resource_url, tool_options

router = APIRouter(prefix="/api/v2")

RANK = ("off", "read", "write")
PAIR_MINUTES = 5
ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"  # 去掉易混淆的 0 O 1 I L


def _settings(request: Request, user: User, site: dict) -> dict:
    return {"mcp_mode": user.mcp_mode, "ceiling": CEILING[user.role], "site_enabled": site["mcp_enabled"],
            "tools": tool_options(effective(site, user)), "url": resource_url(request.app.state.settings)}


@router.get("/ai/settings")
async def read_settings(request: Request, me: Identity = Depends(current)):
    async with request.app.state.db.read() as s:
        return _settings(request, me.user, await get_site(s))


class Mode(BaseModel):
    mcp_mode: Literal["off", "read", "write"]


@router.put("/ai/settings")
async def save_settings(body: Mode, request: Request, me: Identity = Depends(current)):
    async with request.app.state.db.write() as s:
        user = await lock_identity(s, me)
        if RANK.index(body.mcp_mode) > RANK.index(CEILING[user.role]):
            fail(403, "role_limit", "超出当前账号角色允许的 AI 权限")
        user.mcp_mode = body.mcp_mode
        return _settings(request, user, await get_site(s))


class Grant(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
    days: Literal[7, 30, 90] | None  # None 为长期
    tools: list[str]


def _personal_token(user_id: str, name: str, tools: list[str], days: int | None) -> tuple[str, Credential]:
    token = new_secret("sxp_")
    return token, Credential(id=str(uuid4()), user_id=user_id, kind="pat", name=name, tools=tools, token_hash=digest(token),
                             created_at=now_iso(), expires_at=now_iso(days=days) if days else None)


@router.post("/ai/tokens", status_code=201)
async def new_token(body: Grant, request: Request, notices: Alerts, me: Identity = Depends(current)):
    """明文仅在此返回一次，库里只存摘要。"""
    async with request.app.state.db.write() as s:
        user = await lock_identity(s, me)
        token, row = _personal_token(user.id, body.name, choose(await get_site(s), user, body.tools), body.days)
        s.add(row)
        notices.add(s, user, "ai_granted", "已创建 AI 个人令牌。请核对授权列表，如非本人操作，请立即撤销。")
    return {"id": row.id, "token": token, "name": row.name, "tools": row.tools, "expires_at": row.expires_at}


@router.post("/ai/pairing", status_code=201)
async def new_pairing(body: Grant, request: Request, me: Identity = Depends(current)):
    code = "-".join("".join(secrets.choice(ALPHABET) for _ in range(4)) for _ in range(3))
    async with request.app.state.db.write() as s:
        user = await lock_identity(s, me)
        row = PairingCode(id=str(uuid4()), user_id=user.id, code_hash=digest(code), name=body.name, days=body.days,
                          tools=choose(await get_site(s), user, body.tools), created_at=now_iso(), expires_at=now_iso(minutes=PAIR_MINUTES))
        s.add(row)
    return {"id": row.id, "code": code, "expires_at": row.expires_at}


class Pair(BaseModel):
    code: str = Field(max_length=40)


@router.post("/pair")
async def pair(body: Pair, request: Request, notices: Alerts):
    """免登录。核销与签发在同一事务，并发兑换只有一次成功。失败原因不区分，避免试探。"""
    mark = digest(body.code.strip().upper())
    async with request.app.state.db.write() as s:
        # 与整户撤销保持相同的加锁顺序。
        await s.execute(select(User.id).join(PairingCode, PairingCode.user_id == User.id)
                        .where(PairingCode.code_hash == mark).with_for_update(of=User))
        spent = await s.execute(update(PairingCode).where(
            PairingCode.code_hash == mark, PairingCode.used_at.is_(None), PairingCode.revoked_at.is_(None),
            PairingCode.expires_at > now_iso()).values(used_at=now_iso()))
        row = (await s.execute(select(PairingCode, User).join(User, User.id == PairingCode.user_id)
                               .where(PairingCode.code_hash == mark))).first() if spent.rowcount else None
        if not row or row[1].role == "disabled":
            fail(400, "pairing_invalid", "配对码无效、已使用或已过期，请重新生成")
        token, credential = _personal_token(row[1].id, row[0].name, row[0].tools, row[0].days)
        s.add(credential)
        notices.add(s, row[1], "ai_granted", "AI 客户端已通过配对码取得授权。如非本人操作，请立即撤销。")
    return {"token": token, "name": credential.name, "tools": credential.tools, "expires_at": credential.expires_at,
            "url": resource_url(request.app.state.settings)}


def _status(row) -> str:
    return "revoked" if row.revoked_at else "expired" if row.expires_at and row.expires_at <= now_iso() else "active"


@router.get("/ai/credentials")
async def credentials(request: Request, me: Identity = Depends(current)):
    """本人的 OAuth 授权、个人令牌，以及尚未兑换的配对码。不含任何凭据值。"""
    async with request.app.state.db.read() as s:
        site = await get_site(s)
        rows = (await s.execute(select(Credential).where(Credential.user_id == me.user.id))).scalars().all()
        codes = (await s.execute(select(PairingCode).where(PairingCode.user_id == me.user.id, PairingCode.used_at.is_(None)))).scalars().all()
    pending = [c for c in codes if _status(c) == "active"]
    return [{
        "id": r.id, "kind": getattr(r, "kind", "pair"), "name": r.name, "tools": r.tools, "status": _status(r),
        "effective_tools": effective(site, me.user, r.tools) if _status(r) == "active" else [], "created_at": r.created_at,
        "expires_at": r.expires_at, "last_used_at": getattr(r, "last_used_at", None), "revoked_at": r.revoked_at,
    } for r in sorted([*rows, *pending], key=lambda r: r.created_at, reverse=True)]


@router.delete("/ai/credentials/{id}", status_code=204)
async def revoke(id: str, request: Request, me: Identity = Depends(current)):
    """吊销后 OAuth 的访问与刷新同时失效。"""
    async with request.app.state.db.write() as s:
        row = await s.get(Credential, id) or await s.get(PairingCode, id)
        if not row or row.user_id != me.user.id:
            fail(404, "missing", "授权不存在")
        row.revoked_at = row.revoked_at or now_iso()


@router.get("/ai/calls")
async def calls(request: Request, before: int | None = None, result: Literal["ok", "denied", "error"] | None = None,
                limit: int = Query(50, ge=1, le=100), me: Identity = Depends(current)):
    where = [McpCallLog.user_id == me.user.id]
    if before is not None:
        where.append(McpCallLog.id < before)
    if result:
        where.append(McpCallLog.result == result)
    async with request.app.state.db.read() as s:
        rows = (await s.execute(select(McpCallLog).where(*where).order_by(McpCallLog.id.desc()).limit(limit + 1))).scalars().all()
    keys = ("id", "client_name", "tool", "result", "reason", "duration_ms", "created_at")
    return {"items": [{k: getattr(r, k) for k in keys} for r in rows[:limit]], "has_more": len(rows) > limit}
