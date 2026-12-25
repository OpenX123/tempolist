"""清理超出保留期的增量。任务和回执不动，游标更旧的设备改为重建快照。"""
import asyncio
import logging

from sqlalchemy import delete, func, select, update

from ..core.util import now_iso
from ..models import ChangeLog, Workspace

log = logging.getLogger("tempolist")


async def prune(db, days: int):
    async with db.read() as s:
        rows = (await s.execute(
            select(ChangeLog.workspace_id, func.max(ChangeLog.seq)).where(ChangeLog.created_at < now_iso(days=-days))
            .group_by(ChangeLog.workspace_id)
        )).all()
    for workspace_id, upto in rows:  # 逐个工作区提交，不长时间占用写锁
        async with db.write() as s:
            await s.execute(update(Workspace).where(Workspace.id == workspace_id).values(min_seq=upto))
            await s.execute(delete(ChangeLog).where(ChangeLog.workspace_id == workspace_id, ChangeLog.seq <= upto))


async def daily(db, days: int):
    while True:
        try:
            await prune(db, days)
        except Exception:
            log.exception("清理增量失败，明天再试")
        await asyncio.sleep(86_400)
