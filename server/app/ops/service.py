"""整库备份、恢复、双库互迁与核对。

备份文件就是一个同结构的 SQLite 库，两种主库共用：备份和恢复都归结为库到库复制，恢复目标可以是任一方言。
"""
import os
import shutil
import sqlite3
from collections import Counter
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from alembic import command
from alembic.config import Config
from sqlalchemy import func, insert, inspect, select, text
from sqlalchemy.engine import make_url

from ..core.db import Database
from ..core.util import canonical, digest
from ..models import Base

TABLES = Base.metadata.sorted_tables
ALEMBIC_INI = Path(__file__).resolve().parents[2] / "alembic.ini"
BATCH = 1000


class Refused(Exception):
    pass


def _open(url: str) -> Database:
    db = Database(url)
    if db.sqlite and not Path(make_url(url).database).exists():
        raise Refused("来源数据库文件不存在")  # 直接连接会悄悄建出一个空库
    return db


async def backup(url: str, out: Path):
    out = Path(out)
    if out.exists():
        raise Refused(f"{out} 已存在，不覆盖原有备份")
    # 临时库独占目录，避免并发任务互删中间产物。硬链接发布时也不覆盖同名文件。
    with TemporaryDirectory(dir=out.parent) as d:
        part = Path(d) / "snapshot.db"
        part.touch(mode=0o600)
        if url.startswith("sqlite"):
            await _open(url).dispose()
            # 在线备份接口读到的是含 WAL 的已提交内容，直接复制 .db 文件会漏掉它们。
            with closing(sqlite3.connect(make_url(url).database)) as src, closing(sqlite3.connect(part)) as dst:
                src.backup(dst)
        else:
            await copy(url, f"sqlite+aiosqlite:///{part}")
        with closing(sqlite3.connect(part)) as c:
            c.execute("PRAGMA journal_mode=DELETE")
            if c.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                raise Refused("备份文件完整性检查未通过")
        publish(part, out)


def publish(part: Path, out: Path):
    try:
        os.link(part, out)
    except FileExistsError:
        raise Refused(f"{out} 已存在，不覆盖原有备份") from None


async def restore(path: Path, url: str, *, install_images: Callable[[], None] | None = None):
    if not Path(path).is_file():
        raise Refused(f"{path} 不存在")
    # 打开数据库会改写文件头，复制一份再读，保持备份原样。
    with TemporaryDirectory() as d:
        temp = shutil.copy(path, Path(d) / "backup.db")
        source = f"sqlite+aiosqlite:///{temp}"
        db = Database(source)
        try:
            async with db.read() as s:
                version = await _version(s)
            # 只升级已知旧版备份的临时副本，不修改原件和目标库。
            if version in {"0001", "0002", "0003", "0004", "0005"}:
                async with db.engine.begin() as conn:
                    await conn.run_sync(_upgrade)
        finally:
            await db.dispose()
        await copy(source, url, install_images=install_images)


def _upgrade(conn):
    cfg = Config(str(ALEMBIC_INI))
    cfg.attributes["connection"] = conn
    command.upgrade(cfg, "head")


async def _version(s) -> str | None:
    if not await s.run_sync(lambda s: inspect(s.connection()).has_table("alembic_version")):
        return None
    return (await s.execute(text("SELECT version_num FROM alembic_version"))).scalar_one_or_none()


async def copy(source: str, target: str, *, install_images: Callable[[], None] | None = None):
    """把来源的全部表复制到空目标。目标还没有任何表时先建结构。整个写入是一个事务，失败不留半成品。"""
    src, dst = _open(source), Database(target)
    try:
        if dst.sqlite:
            # SQLite 自动建库会继承调用者宽松的 umask。只预建新库，不改动已有文件权限。
            filename = make_url(target).database
            if filename and filename != ":memory:":
                path = Path(filename)
                if path.is_symlink():
                    raise Refused("目标数据库不能是符号链接")
                if not path.exists():
                    path.touch(mode=0o600, exist_ok=False)
        async with dst.engine.begin() as conn:
            if not await conn.run_sync(lambda c: inspect(c).get_table_names()):
                await conn.run_sync(_upgrade)
        async with src.read() as a, dst.write() as b:
            versions = await _version(a), await _version(b)
            if versions[0] is None or versions[0] != versions[1]:
                raise Refused(f"两库结构版本不一致：来源 {versions[0]}，目标 {versions[1]}")
            for t in TABLES:
                if (await b.execute(select(t).limit(1))).first():
                    raise Refused(f"目标库非空（{t.name} 已有数据）")
            for t in TABLES:
                async for part in (await a.stream(select(t))).partitions(BATCH):
                    await b.execute(insert(t), [dict(r._mapping) for r in part])
                serial = t.autoincrement_column
                if serial is not None and not dst.sqlite:
                    # 显式写入主键不会推进 PostgreSQL 的序列，不校正的话下一次插入会撞主键。
                    top = select(func.coalesce(func.max(serial), 0) + 1).scalar_subquery()
                    await b.execute(select(func.setval(func.pg_get_serial_sequence(t.name, serial.name), top, False)))
            # 在确认目标库为空且所有记录可写之后恢复原图。失败时回滚本次数据写入。
            if install_images:
                install_images()
    finally:
        await src.dispose()
        await dst.dispose()


async def _rows(s, t) -> dict[tuple, str]:
    # shortcut: 每表的主键和行摘要一次放进内存，百万行约需数百 MB。更大的库再改成按主键归并比较。
    out = {}
    async for r in await s.stream(select(t).execution_options(yield_per=BATCH)):
        out[tuple(r._mapping[c] for c in t.primary_key)] = digest(canonical({c.name: r._mapping[c] for c in t.columns}))
    return out


async def verify(source: str, target: str) -> dict:
    """逐表核对数量、主键和内容，并列出每个工作区两边的提交序号。"""
    src, dst = _open(source), _open(target)
    try:
        async with src.read() as a, dst.read() as b:
            versions = [await _version(a), await _version(b)]
            if None in versions or versions[0] != versions[1]:
                raise Refused(f"两库结构版本不一致：{versions[0]} 与 {versions[1]}")
            tables, different = {}, Counter()
            for t in TABLES:
                left, right = await _rows(a, t), await _rows(b, t)
                wrong = {k for k in left.keys() | right.keys() if left.get(k) != right.get(k)}
                tables[t.name] = {"count": [len(left), len(right)], "keys_equal": left.keys() == right.keys(),
                                  "content_equal": not wrong}
                if "workspace_id" in t.primary_key.columns:
                    at = list(t.primary_key.columns.keys()).index("workspace_id")
                    different.update(k[at] for k in wrong)
            workspaces = Base.metadata.tables["workspaces"]
            left, right = [{r.id: r.seq for r in await s.execute(select(workspaces.c.id, workspaces.c.seq))} for s in (a, b)]
    finally:
        await src.dispose()
        await dst.dispose()
    return {
        "ok": all(t["keys_equal"] and t["content_equal"] for t in tables.values()), "version": versions[0], "tables": tables,
        "workspaces": {w: {"seq": [left.get(w), right.get(w)], "different_rows": different[w]} for w in sorted(left.keys() | right.keys())},
    }
