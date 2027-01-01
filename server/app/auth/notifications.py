"""安全提醒与对应变更同事务落库。邮件可选，失败不影响账号操作。"""
import logging
from dataclasses import dataclass
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, BackgroundTasks, Depends, Query, Request
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import func, select, tuple_, update

from ..core.config import Settings
from ..core.security import Identity, current, fail, lock_identity
from ..core.util import now_iso
from ..models import SecurityEvent, Session, User
from .mail import send_mail

router = APIRouter(prefix="/auth/security-events")
log = logging.getLogger("uvicorn.error")

# 不把用户输入的设备名、授权名、邮箱等带进消息或邮件。
TITLES = {
    "new_device": "新设备登录",
    "password_changed": "密码已修改",
    "password_reset": "密码已重置",
    "admin_granted": "已授予管理员权限",
    "admin_revoked": "已移除管理员权限",
    "mfa_bound": "已绑定管理员验证器",
    "mfa_rotated": "已更换管理员验证器",
    "ai_granted": "新增 AI 授权",
}


def _mail(settings: Settings, address: str, event: SecurityEvent):
    body = (f"{settings.public_url}\n{event.created_at}\n\n{event.message}\n\n"
            "如非本人操作，请在常用设备上打开清单核对账号安全设置，必要时联系站点管理员。")
    try:
        send_mail(settings, address, f"时序清单 · {event.title}", body)
    except Exception as exc:
        # 邮件库报错可能含完整地址和正文。
        log.warning("security_mail_failed kind=%s error=%s", event.kind, type(exc).__name__)


@dataclass
class Notices:
    settings: Settings
    later: BackgroundTasks

    def add(self, s, user: User, kind: str, message: str):
        event = SecurityEvent(id=str(uuid4()), user_id=user.id, kind=kind, title=TITLES[kind],
                              message=message, created_at=now_iso())
        s.add(event)
        if self.settings.security_email_enabled and self.settings.smtp_url and user.email_verified:
            self.later.add_task(_mail, self.settings, user.email, event)

    async def login(self, s, user: User, device_id: str, management: bool):
        # 登录事务已持有账号写锁。会话退出后仍可用于去重，直至保留期结束。
        scope = Session.admin_verified_at.is_not(None) if management else Session.admin_verified_at.is_(None)
        known = await s.scalar(select(Session.id).where(Session.user_id == user.id, Session.device_id == device_id,
                                                       scope).limit(1))
        if not known:
            place = "管理后台" if management else "个人清单"
            self.add(s, user, "new_device", f"新设备登录了你的{place}。如非本人操作，请在账号安全中退出该设备并修改密码。")

    async def admin_change(self, s, targets: list[User], kind: str):
        if not targets:
            return
        for user in targets:
            self.add(s, user, kind, f"你的账号{TITLES[kind]}。如果不符合预期，请尽快联系站点管理员。")
        # 批量操作只向其他管理员发一条汇总，不转发账号或验证器信息。
        others = select(User).where(User.role == "admin", User.id.not_in([u.id for u in targets]))
        for user in await s.scalars(others):
            self.add(s, user, kind, f"本站有 {len(targets)} 个其他账号{TITLES[kind]}。请核对本次变更。")


async def _notices(request: Request, later: BackgroundTasks) -> Notices:
    return Notices(request.app.state.settings, later)


Alerts = Annotated[Notices, Depends(_notices)]


async def _unread(s, user_id: str) -> int:
    return await s.scalar(select(func.count()).select_from(SecurityEvent).where(
        SecurityEvent.user_id == user_id, SecurityEvent.read_at.is_(None)))


EventId = Annotated[str, StringConstraints(min_length=1, max_length=36, pattern=r"^[\w-]+$")]


@router.get("")
async def events(request: Request, before: EventId | None = None,
                 limit: int = Query(30, ge=1, le=100), me: Identity = Depends(current)):
    own = SecurityEvent.user_id == me.user.id
    async with request.app.state.db.read() as s:
        stmt = select(SecurityEvent).where(own)
        if before is not None:
            row = await s.scalar(stmt.where(SecurityEvent.id == before))
            if not row:
                fail(404, "missing", "提醒已失效，请刷新列表")
            stmt = stmt.where(tuple_(SecurityEvent.created_at, SecurityEvent.id) < (row.created_at, row.id))
        stmt = stmt.order_by(SecurityEvent.created_at.desc(), SecurityEvent.id.desc()).limit(limit + 1)
        rows = (await s.scalars(stmt)).all()
        keys = ("id", "kind", "title", "message", "created_at", "read_at")
        return {"items": [{k: getattr(r, k) for k in keys} for r in rows[:limit]],
                "unread": await _unread(s, me.user.id), "has_more": len(rows) > limit}


class MarkRead(BaseModel):
    ids: list[EventId] = Field(min_length=1, max_length=100)


@router.post("/read")
async def mark_read(body: MarkRead, request: Request, me: Identity = Depends(current)):
    async with request.app.state.db.write() as s:
        await lock_identity(s, me)
        await s.execute(update(SecurityEvent).where(SecurityEvent.user_id == me.user.id,
                                                   SecurityEvent.id.in_(body.ids),
                                                   SecurityEvent.read_at.is_(None)).values(read_at=now_iso()))
        return {"unread": await _unread(s, me.user.id)}
