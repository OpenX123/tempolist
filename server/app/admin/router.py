"""管理后台。每个请求都重新核对管理员身份，任何响应都不含任务正文和凭据。"""
import csv
import io
import re
from contextlib import asynccontextmanager
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints, field_validator
from sqlalchemy import case, func, or_, select, update
from sqlalchemy.orm import aliased

from ..auth import service as auth
from ..auth.notifications import Alerts, Notices
from ..auth.router import Name
from ..core.config import secure_origin
from ..core.security import Identity, admin, fail
from ..core.site import TOOLS_READ, TOOLS_WRITE, get_site, set_site
from ..core.util import now_iso
from ..mcp.access import CEILING
from ..models import AuditLog, Credential, Invite, McpCallLog, OAuthClient, Session, Task, User, Workspace
from ..sync.listener import announce

router = APIRouter(prefix="/api/v2/admin", tags=["admin"], dependencies=[Depends(admin)])

Role = Literal["admin", "standard", "readonly", "web", "disabled"]
ROLE_NAMES = {"admin": "超级管理员", "standard": "标准用户", "readonly": "只读用户", "web": "网页用户", "disabled": "停用用户"}
LIMIT_NAMES = {"write": "读写", "read": "只读", "off": "关闭"}
WRITERS = [r for r, limit in CEILING.items() if limit == "write"]
TOOLS = TOOLS_READ + TOOLS_WRITE
POLICY = ("login_origin", "site_name", "registration", "default_role", "mcp_enabled", "access_token_ttl", "rate_limit", "allowed_tools")


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


def require_confirmation(session: Session):
    if not session.admin_confirmed_until or session.admin_confirmed_until <= now_iso():
        fail(403, "admin_reauth", "请再次验证管理员密码")


@asynccontextmanager
async def change(request: Request, me: Identity):
    """管理变更的事务。先锁住全部管理员再复核操作者：两位管理员同时互相降级时只有先到的生效，
    加上不能改自己，站点因此总会剩下一位管理员。"""
    async with request.app.state.db.write() as s:
        admins = (await s.scalars(select(User.id).where(User.role == "admin").order_by(User.id).with_for_update())).all()
        if me.user.id not in admins:
            fail(403, "forbidden", "需要管理员权限")
        session = await s.get(Session, me.session.id, with_for_update=True)
        now = now_iso()
        if not session or session.revoked_at or session.expires_at <= now or not session.admin_verified_at:
            fail(403, "forbidden", "请重新登录管理后台")
        require_confirmation(session)
        yield s


def audit(s, me: Identity, action: str, target_id: str, label: str, before=None, after=None):
    s.add(AuditLog(actor_id=me.user.id, actor_email=me.user.email, action=action, target_id=target_id,
                   target_label=label, before=before, after=after, created_at=now_iso()))


class Paging(BaseModel):
    page: int = Field(1, ge=1)
    size: int = Field(10, ge=1, le=100)


Page = Annotated[Paging, Depends()]


async def paged(s, stmt, p: Paging, to_dict) -> dict:
    total = await s.scalar(select(func.count()).select_from(stmt.order_by(None).subquery()))
    rows = (await s.execute(stmt.limit(p.size).offset((p.page - 1) * p.size))).all()
    return {"items": [to_dict(*r) for r in rows], "total": total}


# —— 概览与角色 ——


@router.get("/overview")
async def overview(request: Request):
    async with request.app.state.db.read() as s:
        counts = dict((await s.execute(select(User.role, func.count()).group_by(User.role))).all())
        recent = (await s.scalars(select(AuditLog).order_by(AuditLog.id.desc()).limit(5))).all()
    return {"users": sum(counts.values()), "writers": sum(counts.get(r, 0) for r in WRITERS),
            "disabled": counts.get("disabled", 0), "tools": len(TOOLS), "recent": [audit_row(r) for r in recent]}


@router.get("/roles")
async def roles(request: Request):
    async with request.app.state.db.read() as s:
        counts = dict((await s.execute(select(User.role, func.count()).group_by(User.role))).all())
    return {"items": [{"role": r, "sync": r != "disabled", "mcp": limit, "admin": r == "admin", "count": counts.get(r, 0)}
                      for r, limit in CEILING.items()]}


# —— 用户 ——


class UserFilter(BaseModel):
    q: str = Field("", max_length=254)
    role: Role | Literal["writer", ""] = ""  # writer 对应概览里的可读写人数
    status: Literal["active", "disabled", ""] = ""
    sort: Literal["last_seen_at", "-last_seen_at"] = "-last_seen_at"


Users = Annotated[UserFilter, Depends()]


def user_query(f: UserFilter):
    stmt = select(User)
    if q := f.q.strip():
        stmt = stmt.where(or_(User.email.icontains(q, autoescape=True), User.name.icontains(q, autoescape=True), User.id == q))
    if f.role:
        stmt = stmt.where(User.role.in_(WRITERS if f.role == "writer" else [f.role]))
    if f.status:
        stmt = stmt.where((User.role == "disabled") if f.status == "disabled" else (User.role != "disabled"))
    seen = func.coalesce(User.last_seen_at, "")
    return stmt.order_by(seen.desc() if f.sort.startswith("-") else seen, User.id)


def user_row(u: User) -> dict:
    return {"id": u.id, "email": u.email, "name": u.name, "role": u.role, "mcp_limit": CEILING[u.role],
            "created_at": u.created_at, "last_seen_at": u.last_seen_at}


@router.get("/users")
async def users(request: Request, f: Users, page: Page):
    async with request.app.state.db.read() as s:
        return await paged(s, user_query(f), page, user_row)


@router.get("/users/export")
async def export_users(request: Request, f: Users, me: Identity = Depends(admin)):
    require_confirmation(me.session)
    async with request.app.state.db.read() as s:
        rows = (await s.scalars(user_query(f))).all()
    out = io.StringIO()
    sheet = csv.writer(out, quoting=csv.QUOTE_ALL)
    sheet.writerow(["用户编号", "用户账号", "名称", "角色", "MCP 权限上限", "状态", "注册时间", "最近访问"])
    for u in rows:
        cells = [u.id, u.email, u.name, ROLE_NAMES[u.role], LIMIT_NAMES[CEILING[u.role]],
                 "停用" if u.role == "disabled" else "正常", u.created_at, u.last_seen_at or ""]
        # 表格软件会把这些开头的单元格当公式执行，全角写法在部分语言环境同样生效。
        sheet.writerow([re.sub(r"^(?=[\s=+\-@＝＋－＠])", "'", c) for c in cells])
    return Response("\ufeff" + out.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="tempolist-users.csv"'})


class RoleChange(Body):
    role: Role


class RolesChange(RoleChange):
    ids: list[str] = Field(min_length=1, max_length=500)


async def change_roles(request: Request, me: Identity, ids: set[str], role: str, notices: Notices) -> list[User]:
    """返回实际改变的用户。含本人或含不存在的账号时整批拒绝。"""
    if me.user.id in ids:
        fail(409, "self_forbidden", "不能修改自己的角色，请由另一位管理员操作")
    async with change(request, me) as s:
        found = (await s.scalars(select(User).where(User.id.in_(ids)).order_by(User.id).with_for_update())).all()
        if len(found) != len(ids):
            fail(404, "not_found", "用户不存在，未做任何修改")
        changed = [u for u in found if u.role != role]
        affected = [u for u in changed if role == "admin" or u.role == "admin"]
        for u in changed:
            audit(s, me, "user.role", u.id, u.email, {"role": u.role}, {"role": role})
            if u.role == "admin":
                u.admin_factor_id, u.admin_otp_counter = None, None
                await s.execute(update(Session).where(Session.user_id == u.id, Session.admin_verified_at.is_not(None),
                                                       Session.revoked_at.is_(None)).values(revoked_at=now_iso()))
            u.role = role
        await notices.admin_change(s, affected, "admin_granted" if role == "admin" else "admin_revoked")
        woken = []
        if role == "disabled":
            targets = [u.id for u in changed]
            await auth.revoke_access(s, targets)
            woken = (await s.scalars(select(Workspace.id).where(Workspace.user_id.in_(targets)))).all()
    for workspace_id in woken:
        await announce(request.app.state.db, request.app.state.hub, workspace_id)
    return changed


@router.post("/users/roles")
async def set_roles(body: RolesChange, request: Request, notices: Alerts, me: Identity = Depends(admin)):
    return {"changed": len(await change_roles(request, me, set(body.ids), body.role, notices))}


@router.get("/users/{id}")
async def user_detail(id: str, request: Request):
    now = now_iso()
    async with request.app.state.db.read() as s:
        user = await s.get(User, id)
        if not user:
            fail(404, "not_found", "用户不存在")

        async def count(model, *where):
            return await s.scalar(select(func.count()).select_from(model).where(*where))

        return user_row(user) | {
            "mcp_mode": user.mcp_mode,
            "sessions": await count(Session, Session.user_id == id, Session.revoked_at.is_(None), Session.expires_at > now),
            "credentials": await count(Credential, Credential.user_id == id, credential_status(now) == "active"),
            "tasks": await count(Task, Task.deleted_at.is_(None),
                                 Task.workspace_id.in_(select(Workspace.id).where(Workspace.user_id == id))),
        }


@router.patch("/users/{id}")
async def set_role(id: str, body: RoleChange, request: Request, notices: Alerts, me: Identity = Depends(admin)):
    await change_roles(request, me, {id}, body.role, notices)
    async with request.app.state.db.read() as s:
        return user_row(await s.get(User, id))


@router.post("/users/{id}/reset")
async def reset_password(id: str, request: Request, me: Identity = Depends(admin)):
    async with change(request, me) as s:
        user = await s.get(User, id, with_for_update=True)
        if not user:
            fail(404, "not_found", "用户不存在")
        code = await auth.create_reset(s, user, "admin")
        audit(s, me, "user.reset", user.id, user.email)
    return {"code": code, "hours": auth.RESET_HOURS["admin"], "site_url": request.app.state.settings.public_url}


# —— 邀请 ——


class NewInvite(Body):
    note: Annotated[str, StringConstraints(strip_whitespace=True, max_length=80)] = ""
    days: int = Field(7, ge=1, le=365)


HINTS = {
    "invite": "站点地址本身不授予任何权限，对方注册时还需填写邀请码。",
    "open": "站点当前允许自由注册，不填邀请码也能注册。站点地址本身不授予已有数据的权限。",
    "closed": "站点当前已关闭注册，邀请码要等注册方式改为邀请码后才能使用。站点地址本身不授予任何权限。",
}


def invite_status(now: str):
    return case((Invite.used_at.is_not(None), "used"), (Invite.expires_at <= now, "expired"), else_="active")


@router.get("/invites")
async def invites(request: Request, page: Page, q: str = "", status: Literal["active", "used", "expired", ""] = ""):
    maker, taker, state = aliased(User), aliased(User), invite_status(now_iso())
    stmt = (select(Invite, maker.email, taker.email, state.label("status"))
            .join(maker, maker.id == Invite.created_by).outerjoin(taker, taker.id == Invite.used_by))
    if q := q.strip():
        stmt = stmt.where(or_(Invite.note.icontains(q, autoescape=True), taker.email.icontains(q, autoescape=True)))
    if status:
        stmt = stmt.where(state == status)
    async with request.app.state.db.read() as s:
        return await paged(s, stmt.order_by(Invite.created_at.desc(), Invite.id), page, lambda i, made, used, st: {
            "id": i.id, "note": i.note, "status": st, "created_by": made, "used_by": used,
            "created_at": i.created_at, "expires_at": i.expires_at, "used_at": i.used_at})


@router.post("/invites")
async def new_invite(body: NewInvite, request: Request, me: Identity = Depends(admin)):
    async with change(request, me) as s:
        row, code = await auth.create_invite(s, me.user, body.note, body.days)
        audit(s, me, "invite.create", row.id, body.note, None, {"expires_at": row.expires_at})
        site = await get_site(s)
    return {"id": row.id, "code": code, "expires_at": row.expires_at, "registration": site["registration"],
            "site_url": request.app.state.settings.public_url, "hint": HINTS[site["registration"]]}


@router.post("/invites/{id}/revoke", status_code=204)
async def revoke_invite(id: str, request: Request, me: Identity = Depends(admin)):
    now = now_iso()
    async with change(request, me) as s:
        # 条件更新：与同时进行的注册相遇时，只有一方成功。
        row = (await s.execute(update(Invite).where(Invite.id == id, Invite.used_at.is_(None), Invite.expires_at > now)
                               .values(expires_at=now).returning(Invite.note))).first()
        if not row:
            fail(409, "not_active", "邀请码不存在、已使用或已失效")
        audit(s, me, "invite.revoke", id, row.note, {"status": "active"}, {"status": "expired"})


# —— 参数与策略 ——


class SettingsChange(Body):
    login_origin: str = Field(None, max_length=512)

    @field_validator("login_origin")
    @classmethod
    def validate_login_origin(cls, value: str) -> str:
        # 空值恢复客户端原始站点。只允许站点根地址，不允许凭据、路径或跳转参数。
        return secure_origin(value) if value else ""

    site_name: Name = None
    registration: Literal["closed", "invite", "open"] = None
    default_role: Literal["standard", "readonly", "web", "disabled"] = None
    mcp_enabled: StrictBool = None
    access_token_ttl: Literal[900, 3600, 86400] = None
    rate_limit: int = Field(None, strict=True, ge=1, le=3000)
    allowed_tools: list[Literal[tuple(TOOLS)]] = None


async def settings_view(s, request: Request) -> dict:
    site, url = await get_site(s), request.app.state.settings.public_url
    return {k: site[k] for k in POLICY} | {
        "site_url": url, "mcp_url": url + "/mcp",
        "tools": [{"name": t, "write": t in TOOLS_WRITE} for t in TOOLS]}


@router.get("/settings")
async def read_settings(request: Request):
    async with request.app.state.db.read() as s:
        return await settings_view(s, request)


@router.patch("/settings")
async def change_settings(body: SettingsChange, request: Request, me: Identity = Depends(admin)):
    values = body.model_dump(exclude_unset=True)
    if "allowed_tools" in values:
        values["allowed_tools"] = [t for t in TOOLS if t in values["allowed_tools"]]
    async with change(request, me) as s:
        site = await get_site(s)
        values = {k: v for k, v in values.items() if site[k] != v}
        await set_site(s, **values)
        for k, v in values.items():
            audit(s, me, "settings.update", k, k, {k: site[k]}, {k: v})
        return await settings_view(s, request)


# —— AI 授权与日志 ——


def credential_status(now: str):
    return case((Credential.revoked_at.is_not(None), "revoked"), (Credential.expires_at <= now, "expired"), else_="active")


@router.get("/credentials")
async def credentials(request: Request, page: Page, q: str = "", kind: Literal["oauth", "pat", ""] = "",
                      status: Literal["active", "expired", "revoked", ""] = ""):
    state = credential_status(now_iso())
    stmt = (select(Credential, User.email, OAuthClient.name, state.label("status"))
            .join(User, User.id == Credential.user_id).outerjoin(OAuthClient, OAuthClient.id == Credential.client_id))
    if q := q.strip():
        stmt = stmt.where(or_(*(c.icontains(q, autoescape=True) for c in (User.email, Credential.name, OAuthClient.name))))
    if kind:
        stmt = stmt.where(Credential.kind == kind)
    if status:
        stmt = stmt.where(state == status)
    async with request.app.state.db.read() as s:
        return await paged(s, stmt.order_by(Credential.created_at.desc(), Credential.id), page, lambda c, email, client, st: {
            "id": c.id, "user_email": email, "kind": c.kind, "name": c.name, "client": client or "", "tools": c.tools,
            "created_at": c.created_at, "last_used_at": c.last_used_at, "expires_at": c.expires_at,
            "revoked_at": c.revoked_at, "status": st})


@router.post("/credentials/{id}/revoke", status_code=204)
async def revoke_credential(id: str, request: Request, me: Identity = Depends(admin)):
    """OAuth 的访问和刷新凭据都挂在 Credential 下，置位 revoked_at 即一并失效。"""
    async with change(request, me) as s:
        row = await s.get(Credential, id, with_for_update=True)
        if not row:
            fail(404, "not_found", "授权不存在")
        if row.revoked_at:
            fail(409, "revoked", "授权已被吊销")
        row.revoked_at = now_iso()
        owner = await s.get(User, row.user_id)
        audit(s, me, "credential.revoke", row.id, f"{owner.email} · {row.name}"[:254], {"status": "active"}, {"status": "revoked"})


@router.get("/calls")
async def calls(request: Request, page: Page, q: str = "", tool: str = "", result: Literal["ok", "denied", "error", ""] = ""):
    stmt = select(McpCallLog, User.email).join(User, User.id == McpCallLog.user_id)
    if q := q.strip():
        stmt = stmt.where(or_(User.email.icontains(q, autoescape=True), McpCallLog.client_name.icontains(q, autoescape=True)))
    if tool:
        stmt = stmt.where(McpCallLog.tool == tool)
    if result:
        stmt = stmt.where(McpCallLog.result == result)
    async with request.app.state.db.read() as s:
        return await paged(s, stmt.order_by(McpCallLog.id.desc()), page, lambda c, email: {
            "id": c.id, "created_at": c.created_at, "user_email": email, "client_name": c.client_name,
            "tool": c.tool, "result": c.result, "reason": c.reason, "duration_ms": c.duration_ms})


def audit_row(a: AuditLog) -> dict:
    return {"id": a.id, "created_at": a.created_at, "actor_email": a.actor_email, "action": a.action,
            "target_id": a.target_id, "target_label": a.target_label, "before": a.before, "after": a.after}


@router.get("/audit")
async def audit_logs(request: Request, page: Page, q: str = "", action: str = "", result: Role | Literal[""] = ""):
    """result 为变更后的角色，含新用户默认权限的变更。"""
    stmt = select(AuditLog)
    if q := q.strip():
        stmt = stmt.where(AuditLog.target_label.icontains(q, autoescape=True))
    if action:
        stmt = stmt.where(AuditLog.action == action)
    if result:
        stmt = stmt.where(or_(*(AuditLog.after[k].as_string() == result for k in ("role", "default_role"))))
    async with request.app.state.db.read() as s:
        return await paged(s, stmt.order_by(AuditLog.id.desc()), page, audit_row)
