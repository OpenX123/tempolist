"""Cold-copy the 001 lab schema, with the web process stopped, to an empty 001 database."""
import asyncio
import os
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from .database import engine


TABLES = (
    ("lab_tasks", "id,title,done,version,seq,created", "id"),
    ("lab_receipts", "operation_id,payload,response", "operation_id"),
)


async def clock(conn):
    if (await conn.scalar(text("SELECT version_num FROM alembic_version"))) != "001":
        raise RuntimeError("结构版本不匹配")
    return await conn.scalar(text("SELECT rev FROM lab_clock WHERE id=1"))


async def records(conn, table, names, key):
    result = await conn.execute(text(f"SELECT {names} FROM {table} ORDER BY {key}"))
    values = [dict(row) for row in result.mappings()]
    if table == "lab_tasks":
        for v in values:
            v["done"] = bool(v["done"])
    return sorted(values, key=lambda x: x[key])


async def copy():
    dest = os.environ["TARGET_DATABASE_URL"]
    if dest.startswith("postgresql://"):
        dest = dest.replace("postgresql://", "postgresql+psycopg://", 1)
    target = create_async_engine(dest)
    try:
        async with engine.begin() as source, target.begin() as to:
            revision = await clock(source)
            if revision is None or revision <= 0:
                raise RuntimeError("源库没有测试数据")
            if await clock(to) != 0:
                raise RuntimeError("目标库非空")
            counts = {}
            for table, names, key in TABLES:
                if await to.scalar(text(f"SELECT count(*) FROM {table}")):
                    raise RuntimeError("目标库非空")
                values = await records(source, table, names, key)
                params = ",".join(":" + name for name in names.split(","))
                if values:
                    await to.execute(text(f"INSERT INTO {table} ({names}) VALUES ({params})"), values)
                if values != await records(to, table, names, key):
                    raise RuntimeError("逐项校验失败")
                counts[table] = len(values)
            if await clock(source) != revision:
                raise RuntimeError("源库仍在更新")
            await to.execute(text("UPDATE lab_clock SET rev=:revision WHERE id=1"), {"revision": revision})
            if await clock(to) != revision:
                raise RuntimeError("目标库版本错误")
        print("PASS", engine.dialect.name, "->", target.dialect.name, counts, "cursor", revision)
    finally:
        await target.dispose()
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(copy())

