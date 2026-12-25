import asyncio
import logging
import time
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from pydantic import AfterValidator, BaseModel, Field, StringConstraints
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from ..core.security import Identity, bearer, current, fail, resolve_session, verify_password
from ..core.site import get_site, set_site
from ..core.util import now_iso
from ..models import Session, User, Workspace
from ..sync.listener import announce
from ..sync.schema import ZONES
from .mail import send_mail
from .service import (
    code_digest, create_reset, create_user, lock_site, open_session, prepare_site, set_password, use_invite, use_reset,
    workspace_of,
)

router = APIRouter(prefix="/api/v2", tags=["auth"])
log = logging.getLogger("uvicorn.error")


@asynccontextmanager
async def lifespan(app):
    app.state.throttle = Throttle()
    # shortcut: 多进程各自换发，以最后打印的一条为准。初始化完成后不再出现。
    code = await prepare_site(app.state.db)
    if code:
        print(f"\n时序清单尚未初始化\n初始化码（仅本次启动有效）：{code}\n"
              f"打开 {app.state.settings.public_url}/#/setup 完成设置\n", flush=True)
    yield


# —— 限速 ——

WINDOW = 900
PER_ACCOUNT, PER_ACCOUNT_ALL, PER_SOURCE = 10, 50, 100


class Throttle:
    """滑动窗口计数。

    shortcut: 只在进程内计数，多进程各算各的，重启清零。对公网开放的大站点应在反向代理再加一层。
    来源取连接地址，放在反向代理后面需给 uvicorn 配 FORWARDED_ALLOW_IPS，否则所有人算同一来源。
    """

    def __init__(self):
        self._hits: dict[tuple, list[float]] = {}

    def hit(self, key: tuple, limit: int):
        now = time.monotonic()
        if len(self._hits) > 10_000:
            self._hits = {k: v for k, v in self._hits.items() if v[-1] > now - WINDOW}
        recent = [t for t in self._hits.get(key, ()) if t > now - WINDOW]
        if len(recent) >= limit:
            raise HTTPException(429, {"code": "too_many", "message": "尝试次数过多，请稍后再试"},
                                {"Retry-After": str(int(recent[0] + WINDOW - now) + 1)})
        self._hits[key] = [*recent, now]

    def clear(self, *keys: tuple):
        for key in keys:
            self._hits.pop(key, None)


def limit(request: Request, action: str, who: str = ""):
    """先计数再校验，并发猜测也算在内。返回成功后清除本账号计数的函数。"""
    throttle, source = request.app.state.throttle, request.client.host if request.client else ""
    throttle.hit((action, source), PER_SOURCE)
    if who:
        throttle.hit((action, who, source), PER_ACCOUNT)
        throttle.hit((action, who, "*"), PER_ACCOUNT_ALL)
    return lambda: throttle.clear((action, who, source), (action, who, "*"))


# —— 请求体 ——


def _zone(value: str) -> str:
    if value not in ZONES:
        raise ValueError("时区无效")
    return value


Text = StringConstraints(strip_whitespace=True, min_length=1, max_length=80, pattern=r"^[^\x00-\x1f]+$")
Name = Annotated[str, Text]
Email = Annotated[str, StringConstraints(strip_whitespace=True, to_lower=True, max_length=254, pattern=r"^[^@\s\x00-\x1f]+@[^@\s\x00-\x1f]+$")]
NewPassword = Annotated[str, Field(min_length=8, max_length=256)]
Secret = Annotated[str, Field(max_length=256)]
Zone = Annotated[str, AfterValidator(_zone)]


class Device(BaseModel):
    device_id: str = Field(min_length=1, max_length=36, pattern=r"^[\w-]+$")
    device_name: str = Field("", max_length=200, pattern=r"^[^\x00-\x1f]*$")


class Setup(Device):
    code: Secret
    site_name: Name
    name: Name
    email: Email
    password: NewPassword
    registration: Literal["closed", "invite", "open"] = "invite"
    timezone: Zone = "Asia/Shanghai"


class Register(Device):
    email: Email
    name: Name
    password: NewPassword
    invite: Secret = ""
    timezone: Zone = "Asia/Shanghai"


class Login(Device):
    email: Email
    password: Secret


class Profile(BaseModel):
    name: Name | None = None
    timezone: Zone | None = None


class ChangePassword(BaseModel):
    old: Secret
    new: NewPassword


class Forgot(BaseModel):
    email: Email


class Reset(BaseModel):
    email: Email
    code: Secret
    password: NewPassword


class VerifyEmail(BaseModel):
    code: Secret = ""


async def _describe(s, user: User, workspace: Workspace) -> dict:
    site = await get_site(s)
    return {"user": {k: getattr(user, k) for k in ("id", "email", "name", "role")},
            "workspace": {"id": workspace.id, "timezone": workspace.timezone},
            "instance_id": site["instance_id"], "site_name": site["site_name"]}


async def _sign_in(s, user: User, workspace: Workspace, device: Device) -> dict:
    return {"token": await open_session(s, user, device.device_id, device.device_name)} | await _describe(s, user, workspace)


# —— 初始化、注册、登录 ——


@router.post("/setup")
async def setup(body: Setup, request: Request):
    limit(request, "setup")
    async with request.app.state.db.write() as s:
        await lock_site(s)
        site = await get_site(s)
        if site["setup_done"]:
            fail(409, "setup_done", "站点已完成初始化，请直接登录")
        if code_digest(body.code) != site["setup_code_hash"]:
            fail(403, "setup_code_invalid", "初始化码不正确，请查看服务器终端最近一次启动的输出")
        await set_site(s, setup_done=True, setup_code_hash=None, site_name=body.site_name, registration=body.registration)
        user, workspace = await create_user(s, email=body.email, name=body.name, password=body.password, role="admin",
                                            timezone=body.timezone)
        return await _sign_in(s, user, workspace, body)


@router.post("/auth/register")
async def register(body: Register, request: Request):
    limit(request, "register")
    try:
        async with request.app.state.db.write() as s:
            site = await get_site(s)
            if site["registration"] == "closed":
                fail(403, "registration_closed", "本站已关闭注册")
            invite = await use_invite(s, body.invite) if site["registration"] == "invite" else None
            if site["registration"] == "invite" and not invite:
                fail(403, "invite_invalid", "邀请码无效、已使用或已过期")
            user, workspace = await create_user(s, email=body.email, name=body.name, password=body.password,
                                                role=site["default_role"], timezone=body.timezone)
            if invite:
                invite.used_by = user.id
            return await _sign_in(s, user, workspace, body)
    except IntegrityError:
        fail(409, "email_taken", "这个邮箱已经注册，请直接登录")


# 邮箱不存在时也照样算一次散列，响应时间不透露账号是否存在。
_ABSENT = f"scrypt${2**14}$8$1${'00' * 16}${'00' * 64}"


@router.post("/auth/login")
async def login(body: Login, request: Request):
    passed = limit(request, "login", body.email)
    db = request.app.state.db
    async with db.read() as s:
        user = (await s.execute(select(User).where(User.email == body.email))).scalar_one_or_none()
    stored = user.password_hash if user else _ABSENT
    if not await asyncio.to_thread(verify_password, body.password, stored) or not user:
        fail(401, "bad_credentials", "邮箱或密码不正确")
    async with db.write() as s:
        user = await s.get(User, user.id)
        if user.password_hash != stored:  # 校验期间密码刚被重置
            fail(401, "bad_credentials", "邮箱或密码不正确")
        if user.role == "disabled":
            fail(403, "disabled", "账号已停用，请联系管理员")
        result = await _sign_in(s, user, await workspace_of(s, user.id), body)
    passed()
    return result


@router.post("/auth/logout", status_code=204)
async def logout(request: Request):
    """已失效或已停用的会话也能退出，重复调用不报错。"""
    state = request.app.state
    who = await resolve_session(state.db, bearer(request))
    if who:
        await _revoke(state.db, who.user.id, who.session.id)
        await announce(state.db, state.hub, who.workspace.id)


# —— 本人资料与会话 ——


@router.get("/auth/me")
async def me(request: Request, who: Identity = Depends(current)):
    async with request.app.state.db.read() as s:
        return await _describe(s, who.user, who.workspace) | {"email_verified": who.user.email_verified}


@router.patch("/auth/me")
async def update_me(body: Profile, request: Request, who: Identity = Depends(current)):
    async with request.app.state.db.write() as s:
        user, workspace = await s.get(User, who.user.id), await s.get(Workspace, who.workspace.id)
        user.name, workspace.timezone = body.name or user.name, body.timezone or workspace.timezone
        return await _describe(s, user, workspace) | {"email_verified": user.email_verified}


@router.post("/auth/password", status_code=204)
async def change_password(body: ChangePassword, request: Request, who: Identity = Depends(current)):
    passed = limit(request, "password", who.user.id)
    if not await asyncio.to_thread(verify_password, body.old, who.user.password_hash):
        fail(400, "bad_password", "原密码不正确")
    state = request.app.state
    async with state.db.write() as s:
        await set_password(s, await s.get(User, who.user.id), body.new, keep_session=who.session.id)
    passed()
    await announce(state.db, state.hub, who.workspace.id)


@router.get("/auth/sessions")
async def sessions(request: Request, who: Identity = Depends(current)):
    async with request.app.state.db.read() as s:
        rows = (await s.execute(
            select(Session).where(Session.user_id == who.user.id, Session.revoked_at.is_(None), Session.expires_at > now_iso())
            .order_by(Session.created_at.desc())
        )).scalars().all()
    return {"items": [{k: getattr(r, k) for k in ("id", "device_name", "created_at", "expires_at")}
                      | {"current": r.id == who.session.id} for r in rows]}


async def _revoke(db, user_id: str, session_id: str) -> bool:
    async with db.write() as s:
        done = await s.execute(update(Session).where(Session.id == session_id, Session.user_id == user_id,
                                                     Session.revoked_at.is_(None)).values(revoked_at=now_iso()))
    return done.rowcount == 1


@router.delete("/auth/sessions/{id}", status_code=204)
async def revoke_session(id: str, request: Request, who: Identity = Depends(current)):
    state = request.app.state
    if not await _revoke(state.db, who.user.id, id):
        fail(404, "not_found", "会话不存在或已退出")
    await announce(state.db, state.hub, who.workspace.id)


# —— 找回密码与邮箱确认 ——


def _need_mail(request: Request):
    if not request.app.state.settings.smtp_url:
        fail(409, "mail_disabled", "本站未配置邮件，请向管理员索取一次性重置码")


@router.post("/auth/reset", status_code=204)
async def reset(body: Reset, request: Request):
    limit(request, "reset", body.email)
    state = request.app.state
    async with state.db.write() as s:
        user = (await s.execute(select(User).where(User.email == body.email))).scalar_one_or_none()
        if not user or not await use_reset(s, user.id, body.code, "admin", "email"):
            fail(400, "code_invalid", "重置码无效、已使用或已过期")
        await set_password(s, user, body.password)
        workspace_id = (await workspace_of(s, user.id)).id
    await announce(state.db, state.hub, workspace_id)


async def _mail_reset(db, settings, email: str):
    async with db.write() as s:
        user = (await s.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if not user or not user.email_verified or user.role == "disabled":
            return
        code = await create_reset(s, user, "email")
    link = f"{settings.public_url}/#/reset?{urlencode({'email': email, 'code': code})}"
    try:
        await asyncio.to_thread(send_mail, settings, email, "重置密码",
                                f"打开下面的链接设置新密码，一小时内有效，只能用一次。\n\n{link}\n\n不是你本人操作就忽略这封邮件。\n")
    except OSError as e:  # smtplib 的异常也属于 OSError。正文可能带邮箱，只记类型
        log.warning("重置邮件发送失败：%s", type(e).__name__)


@router.post("/auth/forgot", status_code=204)
async def forgot(body: Forgot, request: Request, later: BackgroundTasks):
    """查账号和发信都在响应之后做，内容与耗时都不透露邮箱是否存在。"""
    limit(request, "forgot", body.email)
    _need_mail(request)
    later.add_task(_mail_reset, request.app.state.db, request.app.state.settings, body.email)


@router.post("/auth/verify-email")
async def verify_email(body: VerifyEmail, request: Request, who: Identity = Depends(current)):
    """不带 code 时发送确认码，带 code 时确认。"""
    limit(request, "verify", who.user.id)
    db, settings = request.app.state.db, request.app.state.settings
    if body.code:
        async with db.write() as s:
            if not await use_reset(s, who.user.id, body.code, "verify"):
                fail(400, "code_invalid", "确认码无效、已使用或已过期")
            (await s.get(User, who.user.id)).email_verified = True
        return {"email_verified": True}
    _need_mail(request)
    async with db.write() as s:
        code = await create_reset(s, who.user, "verify")
    try:
        await asyncio.to_thread(send_mail, settings, who.user.email, "确认邮箱", f"确认码：{code}\n\n一小时内有效。\n")
    except OSError as e:
        log.warning("确认邮件发送失败：%s", type(e).__name__)
        fail(502, "mail_failed", "邮件没有发出，请联系管理员检查邮件设置")
    return {"email_verified": who.user.email_verified}
