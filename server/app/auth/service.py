"""账号、会话与一次性码。管理后台也从这里签发邀请码和重置码。"""
import re
import secrets
from uuid import uuid4

from sqlalchemy import select, text, update

from ..core.security import hash_password, run_password_work
from ..core.site import get_site, set_site
from ..core.util import digest, new_secret, now_iso
from ..models import Credential, Invite, OAuthCode, PairingCode, PasswordReset, Session, TransferGrant, User, Workspace

SESSION_DAYS = 90
ROLES = ("admin", "standard", "readonly", "web", "disabled")
RESET_HOURS = {"admin": 24, "email": 1, "verify": 1}  # verify 只用来确认邮箱归属，不能改密码


def new_code() -> str:
    """人工抄写用的一次性码，60 位随机，去掉易混字符。形如 XXXX-XXXX-XXXX。"""
    raw = "".join(secrets.choice("23456789ABCDEFGHJKLMNPQRSTUVWXYZ") for _ in range(12))
    return "-".join(re.findall("....", raw))


def code_digest(typed: str) -> str:
    """忽略手抄时的大小写、空格和分隔。结果与 digest(new_code()) 一致。"""
    return digest("-".join(re.findall(".{1,4}", re.sub("[^0-9A-Z]", "", typed.upper()))))


async def lock_site(s):
    """PostgreSQL 多进程同时启动或同时提交初始化时排队。SQLite 的写事务本身互斥。"""
    if s.get_bind().dialect.name == "postgresql":
        await s.execute(text("SELECT pg_advisory_xact_lock(72001)"))


async def prepare_site(db, code: str) -> str | None:
    """启动时确保有实例编号。未初始化则换发初始化码并返回明文，库里只存摘要。"""
    async with db.write() as s:
        await lock_site(s)
        site = await get_site(s)
        if not site["instance_id"]:
            await set_site(s, instance_id=str(uuid4()))
        if site["setup_done"]:
            return None
        code = code or new_code()
        await set_site(s, setup_code_hash=digest(code))
    return code


async def create_user(s, *, email: str, name: str, password: str, role: str, verified: bool = False,
                      timezone: str = "Asia/Shanghai"):
    """建账号并附带个人工作区。邮箱唯一性由数据库约束保证。"""
    user = User(id=str(uuid4()), email=email.strip().lower(), name=name,
                password_hash=await run_password_work(hash_password, password),
                role=role, mcp_mode="read", email_verified=verified, created_at=now_iso())
    s.add(user)
    await s.flush()
    workspace = Workspace(id=str(uuid4()), user_id=user.id, timezone=timezone, seq=0, min_seq=0)
    s.add(workspace)
    await s.flush()
    return user, workspace


async def open_session(s, user: User, device_id: str, device_name: str = "", *, management: bool = False) -> str:
    """返回明文令牌，仅此一次。库里只存摘要。"""
    token = new_secret("ta_" if management else "ts_")
    user.last_seen_at = now_iso()
    s.add(Session(id=str(uuid4()), user_id=user.id, token_hash=digest(token), device_id=device_id,
                  device_name=device_name[:80], created_at=now_iso(), admin_verified_at=now_iso() if management else None,
                  expires_at=now_iso(hours=8) if management else now_iso(days=SESSION_DAYS)))
    await s.flush()
    return token


async def create_invite(s, actor: User, note: str = "", days: int = 7) -> tuple[Invite, str]:
    code = new_code()
    row = Invite(id=str(uuid4()), code_hash=digest(code), note=note, created_by=actor.id, created_at=now_iso(),
                 expires_at=now_iso(days=days))
    s.add(row)
    await s.flush()
    return row, code


async def use_invite(s, code: str) -> Invite | None:
    """占用邀请码。条件更新保证并发时只有一个得手，注册失败随事务退回。"""
    now = now_iso()
    return (await s.execute(
        update(Invite).where(Invite.code_hash == code_digest(code), Invite.used_at.is_(None), Invite.expires_at > now)
        .values(used_at=now).returning(Invite)
    )).scalar_one_or_none()


async def create_reset(s, user: User, kind: str = "admin") -> str:
    code = new_code()
    s.add(PasswordReset(id=str(uuid4()), user_id=user.id, code_hash=digest(code), kind=kind, created_at=now_iso(),
                        expires_at=now_iso(hours=RESET_HOURS[kind])))
    await s.flush()
    return code


async def use_reset(s, user_id: str, code: str, *kinds: str) -> bool:
    now = now_iso()
    done = await s.execute(
        update(PasswordReset)
        .where(PasswordReset.user_id == user_id, PasswordReset.code_hash == code_digest(code),
               PasswordReset.kind.in_(kinds), PasswordReset.used_at.is_(None), PasswordReset.expires_at > now)
        .values(used_at=now))
    return done.rowcount == 1


async def set_password(s, user: User, password: str, keep_session: str = ""):
    """改密码后其他会话和未用的重置码一并作废。"""
    user.password_hash = await run_password_work(hash_password, password)
    await revoke_access(s, [user.id], keep_session=keep_session, include_grants=not keep_session)


async def revoke_access(s, ids: list[str], *, keep_session: str = "", include_grants: bool = True):
    """调用方已锁定账号。找回、紧急撤销和停用同时收回已发及待兑换授权。"""
    now = now_iso()
    await s.execute(update(Session).where(Session.user_id.in_(ids), Session.id != keep_session,
                                          Session.revoked_at.is_(None)).values(revoked_at=now))
    resets = update(PasswordReset).where(PasswordReset.user_id.in_(ids), PasswordReset.used_at.is_(None))
    if not include_grants:
        resets = resets.where(PasswordReset.kind != "verify")
    await s.execute(resets.values(used_at=now))
    if include_grants:
        for model in (Credential, PairingCode):
            await s.execute(update(model).where(model.user_id.in_(ids), model.revoked_at.is_(None)).values(revoked_at=now))
        await s.execute(update(OAuthCode).where(OAuthCode.user_id.in_(ids), OAuthCode.used_at.is_(None)).values(used_at=now))
        await s.execute(update(TransferGrant).where(TransferGrant.user_id.in_(ids),
                                                   TransferGrant.expires_at > now).values(expires_at=now))


async def workspace_of(s, user_id: str) -> Workspace:
    return (await s.execute(select(Workspace).where(Workspace.user_id == user_id))).scalar_one()
