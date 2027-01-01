"""跨进程限流。计数独立于业务事务，校验失败、业务回滚也不能还原计数。"""
import logging
from collections.abc import Iterable
from time import time

from fastapi import Request
from sqlalchemy import delete, func, select

from ..models import RateWindow
from .db import Database
from .util import canonical, digest

log = logging.getLogger("uvicorn.error")


def source(request: Request) -> str:
    # 来源只认 ASGI 连接信息，可信反代由 Uvicorn 配置，不自行读取请求头。
    return request.client.host if request.client else ""


def key(*parts: str) -> str:
    return digest(canonical(parts))


async def _lock(s, keys: Iterable[str]):
    # 空窗口首次请求也要串行，成功清零与计数采用相同的锁顺序。SQLite 已持有写锁。
    if s.get_bind().dialect.name == "postgresql":
        for k in sorted(keys):
            await s.execute(select(func.pg_advisory_xact_lock(int(k[:15], 16))))


async def hit(db: Database, category: str, limits: dict[str, int], seconds: int = 60) -> int:
    """按顺序扣减，先达到上限的规则返回需等待秒数，之前已计数的规则仍然生效。"""
    async with db.write() as s:
        await _lock(s, limits)
        rows = {r.key: r for r in await s.scalars(select(RateWindow).where(RateWindow.key.in_(limits)).with_for_update())}
        now = int(time() * 1000)
        cutoff = now - seconds * 1000
        for k, limit in limits.items():
            row = rows.get(k)
            hits = [[ts, n] for ts, n in row.hits if ts > cutoff] if row else []
            # 从后向前算，动态调低上限后也能给出正确的剩余等待时间。
            for ts, count in reversed(hits):
                limit -= count
                if limit <= 0:
                    wait = (ts - cutoff + 999) // 1000
                    log.warning("rate_limit category=%s retry_after=%d", category, wait)
                    return wait
            # 每秒最多一个计数桶，以桶内最后一次请求为准，不能提前放行。
            if hits and hits[-1][0] // 1000 == now // 1000:
                hits[-1] = [now, hits[-1][1] + 1]
            else:
                hits.append([now, 1])
            if row is None:
                row = RateWindow(key=k)
                s.add(row)
            row.hits, row.expires_at = hits, now + seconds * 1000

        if len(rows) < len(limits):
            # 每次新建窗口时回收一小批，避免在热路径反复扫描，或一次删除长期积累的全部行。
            old = (select(RateWindow.key).where(RateWindow.expires_at <= now)
                   .order_by(RateWindow.expires_at).limit(64).with_for_update(skip_locked=True))
            await s.execute(delete(RateWindow).where(RateWindow.key.in_(old)).execution_options(synchronize_session=False))
    return 0


async def clear(db: Database, keys: list[str]):
    async with db.write() as s:
        await _lock(s, keys)
        await s.execute(delete(RateWindow).where(RateWindow.key.in_(keys)))
