"""按站点预览和分批清理失效记录。仅处理白名单表，清单不含账号、令牌或日志正文。"""
import json
import os
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import delete, exists, or_, select

from ..core.site import get_site
from ..core.util import canonical, digest, iso, now_iso
from ..models import (AuditLog, Credential, Invite, McpCallLog, OAuthCode, OAuthToken, PairingCode,
                      PasswordReset, SecurityEvent, Session, TransferGrant)
from .service import Refused, _open


def _write(path: Path, data: str):
    # 文件系统出错或同名归档已存在时抛错，保留数据库记录。归档目录只允许运维人员写入。
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    if os.name == "posix":
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    if path.read_text(encoding="utf-8") != data:
        raise Refused("文件回读核对失败")


async def _batch(s, before: dict, limit: int, lock: bool) -> dict:
    selected = {}

    async def pick(model, *conditions):
        table = model.__table__
        key, = table.primary_key.columns
        query = select(table).where(or_(*conditions)).order_by(key).limit(limit)
        rows = await s.execute(query.with_for_update() if lock else query)
        selected[table] = [dict(r) for r in rows.mappings()]

    old = before["invalid"]
    await pick(Session, Session.expires_at < old, Session.revoked_at < old)
    await pick(Invite, Invite.expires_at < old, Invite.used_at < old)
    await pick(PasswordReset, PasswordReset.expires_at < old, PasswordReset.used_at < old)
    await pick(PairingCode, PairingCode.expires_at < old, PairingCode.used_at < old, PairingCode.revoked_at < old)
    # 迁移码兑换后令牌仍有效，不能按 used_at 清理。
    await pick(TransferGrant, TransferGrant.expires_at < old)

    # 已轮换的刷新凭据和用过的授权码承担重放检测。只清过期或已撤销足够久的令牌。
    revoked = select(Credential.id).where(Credential.revoked_at < old)
    await pick(OAuthToken, OAuthToken.expires_at < old, OAuthToken.credential_id.in_(revoked))
    marks = [r["token_hash"] for r in selected[OAuthToken.__table__]]
    other_tokens = exists().where(OAuthToken.credential_id == Credential.id, OAuthToken.token_hash.not_in(marks))
    await pick(Credential, or_(Credential.expires_at < old, Credential.revoked_at < old) & ~other_tokens)

    # 同用户、同客户端若还有可能对应的授权，保留已用码。客户端注册本身没有过期时间。
    retained = exists().where(Credential.client_id == OAuthCode.client_id, Credential.user_id == OAuthCode.user_id,
                              Credential.id.not_in([r["id"] for r in selected[Credential.__table__]]))
    await pick(OAuthCode, (OAuthCode.expires_at < old) & (OAuthCode.used_at.is_(None) | ~retained))
    await pick(McpCallLog, McpCallLog.created_at < before["mcp"])
    await pick(SecurityEvent, SecurityEvent.created_at < before["event"])
    await pick(AuditLog, AuditLog.created_at < before["audit"])
    return selected


async def run(url: str, *, plan: Path | None = None, apply: Path | None = None, archive: Path | None = None,
              invalid_days=30, mcp_days=90, event_days=90, audit_days=365, batch=500) -> dict:
    days = {"invalid": invalid_days, "mcp": mcp_days, "event": event_days, "audit": audit_days}
    if not all(1 <= n <= 365000 for n in days.values()) or not 1 <= batch <= 500:
        raise Refused("保留天数须在 1 到 365000 之间，每表批量须在 1 到 500 之间")
    if (plan and apply) or (archive and not apply):
        raise Refused("请先预览，归档路径仅在执行时指定")
    saved = json.loads(apply.read_text(encoding="utf-8")) if apply else None
    stamp = saved["created"] if apply else now_iso()
    when = datetime.fromisoformat(stamp)
    if iso(when) != stamp or stamp > now_iso():
        raise Refused("预览时间无效")
    before = {key: iso(when - timedelta(days=n)) for key, n in days.items()}
    db = _open(url)
    try:
        async with (db.write() if apply else db.read()) as s:
            instance = (await get_site(s))["instance_id"]
            if not instance:
                raise Refused("未找到站点编号")
            rows = await _batch(s, before, batch, bool(apply))
            counts = {t.name: len(items) for t, items in rows.items()}
            summary = {"version": 1, "instance": instance, "created": stamp, "days": days, "batch": batch,
                       "counts": counts, "checks": {t.name: digest(canonical(items)) for t, items in rows.items()}}
            deleted = 0
            if plan:
                _write(plan, canonical(summary))
            if apply:
                # 全部复核通过才执行。内容变化、恢复后行号复用或保留期调整都必须重新预览。
                if saved != summary:
                    raise Refused("站点、保留策略或候选记录已变化，请重新预览")
                audit = rows[AuditLog.__table__]
                if audit:
                    if not archive:
                        raise Refused("本批含管理员审计，请用 --audit-archive 指定新归档文件")
                    _write(archive, canonical({"instance": instance, "created": now_iso(), "audit_logs": audit}))
                for table, items in rows.items():
                    if not items:
                        continue
                    key, = table.primary_key.columns
                    result = await s.execute(delete(table).where(key.in_([r[key.name] for r in items])))
                    if result.rowcount != len(items):
                        raise Refused("清理行数与预览不符，已回滚")
                    deleted += result.rowcount
            return {"counts": counts, "deleted": deleted, "before": before, "batch": batch}
    finally:
        await db.dispose()
