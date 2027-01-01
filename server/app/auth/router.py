import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from pydantic import AfterValidator, BaseModel, Field, StringConstraints
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from ..admin import mfa
from ..core import rate
from ..core.security import (
    ABSENT_PASSWORD, ADMIN_PATH, Identity, admin, admin_cookie, bearer, check_admin_source, current, fail,
    hash_password, lock_identity, needs_upgrade, resolve_session, run_password_work, verify_password,
)
from ..core.site import get_site, set_site
from ..core.util import digest, now_iso
from ..models import Session, User, Workspace
from ..sync.listener import announce
from ..sync.schema import ZONES
from .mail import send_mail
from .notifications import Alerts, Notices, router as notices_router
from .service import (
    code_digest, create_reset, create_user, lock_site, open_session, prepare_site, revoke_access, set_password, use_invite, use_reset,
    workspace_of,
)

router = APIRouter(prefix="/api/v2", tags=["auth"])
router.include_router(notices_router)
log = logging.getLogger("uvicorn.error")


@asynccontextmanager
async def lifespan(app):
    code = await prepare_site(app.state.db, app.state.settings.setup_code)
    if code:
        print(f"\n时序清单尚未初始化\n初始化码（仅本次启动有效）：{code}\n"
              f"打开 {app.state.settings.public_url}/#/setup 完成设置\n", flush=True)
    yield


# —— 限速 ——

WINDOW = 900
PER_ACCOUNT, PER_ACCOUNT_ALL, PER_SOURCE = 10, 50, 100


async def limit(request: Request, action: str, who: str = ""):
    """验证成功只清除本账号的失败窗口，不清除同一来源的调用次数。"""
    db, source = request.app.state.db, rate.source(request)
    limits = {rate.key("auth", action, source): PER_SOURCE}
    if who:
        limits[rate.key("identity", action, who, source)] = PER_ACCOUNT
        limits[rate.key("account", action, who)] = PER_ACCOUNT_ALL
    if wait := await rate.hit(db, action, limits, WINDOW):
        raise HTTPException(429, {"code": "too_many", "message": "尝试次数过多，请稍后再试"},
                            {"Retry-After": str(wait)})

    async def passed():
        await rate.clear(db, list(limits)[1:])

    return passed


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


async def _sign_in(s, user: User, workspace: Workspace, device: Device, *, management: bool = False) -> dict:
    token = await open_session(s, user, device.device_id, device.device_name, management=management)
    return {"token": token} | await _describe(s, user, workspace)


# —— 初始化、注册、登录 ——


@router.post("/setup")
async def setup(body: Setup, request: Request):
    await limit(request, "setup")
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
    await limit(request, "register")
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


@router.post("/auth/login")
async def login(body: Login, request: Request, notices: Alerts):
    return await _login(body, request, notices)


class AdminLogin(Login):
    otp: str = Field(default="", max_length=12)


@router.post("/admin/session")
async def admin_login(body: AdminLogin, request: Request, response: Response, notices: Alerts):
    check_admin_source(request, "login")
    result = await _login(body, request, notices)
    response.set_cookie(admin_cookie(request), result["token"], max_age=8 * 3600, path=ADMIN_PATH,
                        secure=request.app.state.settings.public_url.startswith("https://"), httponly=True, samesite="strict")
    return {k: result[k] for k in ("user", "site_name", "session_id")}


@router.get("/admin/session")
async def admin_session(request: Request, who: Identity = Depends(admin)):
    async with request.app.state.db.read() as s:
        data = await _describe(s, who.user, who.workspace)
    return {"user": data["user"], "site_name": data["site_name"], "session_id": who.session.id}


@router.delete("/admin/session", status_code=204)
async def admin_logout(request: Request, response: Response, who: Identity = Depends(admin)):
    await _revoke(request.app.state.db, who.user.id, who.session.id)
    response.delete_cookie(admin_cookie(request), path=ADMIN_PATH,
                           secure=request.app.state.settings.public_url.startswith("https://"), httponly=True, samesite="strict")


async def _login(body: Login, request: Request, notices: Notices):
    management = isinstance(body, AdminLogin)
    passed = await limit(request, "admin-login" if management else "login", body.email)
    db = request.app.state.db
    async with db.read() as s:
        user = (await s.execute(select(User).where(User.email == body.email))).scalar_one_or_none()
    stored = user.password_hash if user else ABSENT_PASSWORD
    if not await run_password_work(verify_password, body.password, stored) or not user:
        fail(401, "bad_credentials", "邮箱或密码不正确")
    # 高成本计算在写事务外完成。只有账号和全部登录条件复核通过才写回。
    upgraded = await run_password_work(hash_password, body.password) if needs_upgrade(stored) else None
    async with db.write() as s:
        user = await s.get(User, user.id, with_for_update=True)
        if not user or user.password_hash != stored:  # 校验期间密码刚被重置
            fail(401, "bad_credentials", "邮箱或密码不正确")
        if user.role == "disabled":
            fail(403, "disabled", "账号已停用，请联系管理员")
        if isinstance(body, AdminLogin):
            if user.role != "admin":
                fail(403, "forbidden", "此账号没有管理后台权限")
            mfa.verify(request.app.state.settings, user, body.otp)
            # 同一浏览器切换账号时，原管理会话在本次登录成功的事务中一起作废。
            if previous := request.cookies.get(admin_cookie(request)):
                await s.execute(update(Session).where(Session.token_hash == digest(previous),
                                                       Session.admin_verified_at.is_not(None),
                                                       Session.revoked_at.is_(None)).values(revoked_at=now_iso()))
        if upgraded:
            user.password_hash = upgraded
        await notices.login(s, user, body.device_id, management)
        result = await _sign_in(s, user, await workspace_of(s, user.id), body, management=management)
        if management:
            result["session_id"] = await s.scalar(select(Session.id).where(Session.token_hash == digest(result["token"])))
    await passed()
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
async def change_password(body: ChangePassword, request: Request, notices: Alerts, who: Identity = Depends(current)):
    passed = await limit(request, "password", who.user.id)
    if not await run_password_work(verify_password, body.old, who.user.password_hash):
        fail(400, "bad_password", "原密码不正确")
    state = request.app.state
    async with state.db.write() as s:
        user = await lock_identity(s, who)
        if user.password_hash != who.user.password_hash:
            fail(400, "bad_password", "密码已变更，请重试")
        await set_password(s, user, body.new, keep_session=who.session.id)
        notices.add(s, user, "password_changed", "你的登录密码已修改，其他设备已退出。请核对仍在使用的 AI 授权。")
    await passed()
    await announce(state.db, state.hub, who.workspace.id)


class PasswordCheck(BaseModel):
    password: Secret


@router.post("/admin/session/confirm", status_code=204)
async def admin_confirm(body: PasswordCheck, request: Request, who: Identity = Depends(admin)):
    passed = await limit(request, "admin-confirm", who.user.id)
    if not await run_password_work(verify_password, body.password, who.user.password_hash):
        fail(400, "bad_password", "密码不正确")
    async with request.app.state.db.write() as s:
        user = await lock_identity(s, who)
        if user.role != "admin" or user.password_hash != who.user.password_hash:
            fail(403, "forbidden", "请重新登录管理后台")
        session = await s.get(Session, who.session.id)
        session.admin_confirmed_until = now_iso(minutes=5)
    await passed()


@router.post("/auth/revoke-all", status_code=204)
async def revoke_all(body: PasswordCheck, request: Request, who: Identity = Depends(current)):
    passed = await limit(request, "password", who.user.id)
    if not await run_password_work(verify_password, body.password, who.user.password_hash):
        fail(400, "bad_password", "密码不正确")
    state = request.app.state
    async with state.db.write() as s:
        user = await lock_identity(s, who)
        if user.password_hash != who.user.password_hash:
            fail(400, "bad_password", "密码已变更，请重试")
        await revoke_access(s, [user.id], keep_session=who.session.id)
    await passed()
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
async def reset(body: Reset, request: Request, notices: Alerts):
    await limit(request, "reset", body.email)
    state = request.app.state
    async with state.db.write() as s:
        user = (await s.execute(select(User).where(User.email == body.email).with_for_update())).scalar_one_or_none()
        if not user or not await use_reset(s, user.id, body.code, "admin", "email"):
            fail(400, "code_invalid", "重置码无效、已使用或已过期")
        await set_password(s, user, body.password)
        notices.add(s, user, "password_reset", "你的登录密码已重置，原登录会话与 AI 授权均已撤销。")
        workspace_id = (await workspace_of(s, user.id)).id
    await announce(state.db, state.hub, workspace_id)


async def _mail_reset(db, settings, email: str):
    async with db.write() as s:
        user = await s.scalar(select(User).where(User.email == email).with_for_update())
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
    await limit(request, "forgot", body.email)
    _need_mail(request)
    later.add_task(_mail_reset, request.app.state.db, request.app.state.settings, body.email)


@router.post("/auth/verify-email")
async def verify_email(body: VerifyEmail, request: Request, who: Identity = Depends(current)):
    """不带 code 时发送确认码，带 code 时确认。"""
    await limit(request, "verify", who.user.id)
    db, settings = request.app.state.db, request.app.state.settings
    if body.code:
        async with db.write() as s:
            user = await lock_identity(s, who)
            if not await use_reset(s, user.id, body.code, "verify"):
                fail(400, "code_invalid", "确认码无效、已使用或已过期")
            user.email_verified = True
        return {"email_verified": True}
    _need_mail(request)
    async with db.write() as s:
        user = await lock_identity(s, who)
        code = await create_reset(s, user, "verify")
    try:
        await asyncio.to_thread(send_mail, settings, who.user.email, "确认邮箱", f"确认码：{code}\n\n一小时内有效。\n")
    except OSError as e:
        log.warning("确认邮件发送失败：%s", type(e).__name__)
        fail(502, "mail_failed", "邮件没有发出，请联系管理员检查邮件设置")
    return {"email_verified": who.user.email_verified}
