from contextlib import asynccontextmanager

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine


class Database:
    def __init__(self, url: str):
        self.url = url
        self.sqlite = url.startswith("sqlite")
        self.engine = create_async_engine(url, pool_pre_ping=not self.sqlite)
        self._writer = self.engine.execution_options(immediate=True)
        if self.sqlite:
            self._setup_sqlite()

    def _setup_sqlite(self):
        @event.listens_for(self.engine.sync_engine, "connect")
        def configure(conn, _):
            conn.isolation_level = None  # 由下面的 begin 事件显式开启事务
            cur = conn.cursor()
            for pragma in ("foreign_keys=ON", "busy_timeout=5000", "journal_mode=WAL", "synchronous=NORMAL"):
                cur.execute(f"PRAGMA {pragma}")
            cur.close()

        @event.listens_for(self.engine.sync_engine, "begin")
        def begin(conn):
            # 写事务一开始就取写锁，避免读后升级锁时死锁。
            conn.exec_driver_sql("BEGIN IMMEDIATE" if conn.get_execution_options().get("immediate") else "BEGIN")

    @asynccontextmanager
    async def read(self):
        """一致性只读快照。"""
        async with AsyncSession(self.engine, expire_on_commit=False) as s, s.begin():
            if not self.sqlite:
                await s.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            yield s

    @asynccontextmanager
    async def write(self):
        """异常时整体回滚。"""
        async with AsyncSession(self._writer, expire_on_commit=False) as s, s.begin():
            yield s

    async def dispose(self):
        await self.engine.dispose()
