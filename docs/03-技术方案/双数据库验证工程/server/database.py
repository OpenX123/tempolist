import os
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import create_async_engine

URL = os.getenv("DATABASE_URL", "sqlite+aiosqlite:///./shixu-lab.db")
if URL.startswith("postgresql://"):
    URL = URL.replace("postgresql://", "postgresql+psycopg://", 1)
if not URL.startswith(("postgresql+psycopg://", "sqlite+aiosqlite://")):
    raise RuntimeError("Use sqlite+aiosqlite or postgresql+psycopg")
sqlite = URL.startswith("sqlite")
engine = create_async_engine(URL, pool_pre_ping=True)

if sqlite:
    @event.listens_for(engine.sync_engine, "connect")
    def sqlite_settings(conn, _):
        conn.isolation_level = None
        cur = conn.cursor()
        cur.execute("PRAGMA foreign_keys=ON")
        cur.execute("PRAGMA busy_timeout=3500")
        cur.execute("PRAGMA journal_mode=WAL")
        cur.close()

    @event.listens_for(engine.sync_engine, "begin")
    def begin(conn):
        conn.exec_driver_sql("BEGIN")


async def head(conn):
    return (await conn.execute(text("SELECT rev FROM lab_clock WHERE id=1"))).scalar_one()

