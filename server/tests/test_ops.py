"""备份、恢复与双库互迁。编号对应 docs/04-功能规范/07-部署与发布.md。"""
import json
import shutil
import sqlite3
import subprocess
import sys
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import JSON, Boolean, Integer, func, insert, select, text, update

from app.core.config import Settings
from app.core.db import Database
from app.core.util import now_iso
from app.main import create_app
from app.models import AuditLog, Base, Task, Workspace
from app.ops import service as ops

from .conftest import SERVER, create, patch, pg_admin, pg_url, send

TABLES = Base.metadata.sorted_tables


@pytest.fixture
def empty(sqlite_template, pg_template, tmp_path):
    """按需建同结构空库。"""
    made = []

    def make(kind):
        name = f"o_{uuid4().hex[:12]}"
        if kind == "sqlite":
            shutil.copy(sqlite_template, tmp_path / f"{name}.db")
            return f"sqlite+aiosqlite:///{tmp_path / name}.db"
        pg_admin(f"CREATE DATABASE {name} TEMPLATE {pg_template}")
        made.append(name)
        return pg_url(name)

    yield make
    for name in made:
        pg_admin(f"DROP DATABASE {name} WITH (FORCE)")


async def counts(url) -> dict:
    db = Database(url)
    async with db.read() as s:
        out = {t.name: (await s.execute(select(func.count()).select_from(t))).scalar_one() for t in TABLES}
    await db.dispose()
    return out


async def populate(app, make_user):
    """两个账号、历史、删除标记，并让每张表都至少有一行。以后新增的表自动纳入检查。"""
    a, b = await make_user(), await make_user("b@example.com")
    row = (await send(a, create("task", title="甲 🚀", tag_ids=[], due_date="2026-12-25", repeat="daily")))["changes"][0]["data"]
    await send(a, patch("task", row, title="改过"))
    gone = create("task", title="将被删除")
    await send(a, gone)
    await send(a, {"entity": "task", "id": gone["id"], "action": "delete", "base_version": 1})
    await send(b, create("task", title="乙"))
    await b.client.post("/api/v2/devices/ack", json={"cursor": 1})

    def value(c, parents):
        if c.foreign_keys:
            return parents[next(iter(c.foreign_keys)).column]
        if isinstance(c.type, JSON):
            return {"键": ["值", 1, None, True]}
        if isinstance(c.type, Boolean):
            return True
        return 7 if isinstance(c.type, Integer) else str(uuid4())[:c.type.length or 36]

    async with app.state.db.write() as s:
        for t in TABLES:
            if not (await s.execute(select(t).limit(1))).first():
                parents = {fk.column: (await s.execute(select(fk.column).limit(1))).scalar_one() for fk in t.foreign_keys}
                await s.execute(insert(t).values({c.name: value(c, parents) for c in t.columns}))
    return a, b


async def test_backup_covers_wal_and_restores_to_either_dialect(app, make_user, empty, tmp_path):  # DEP-03
    a, _ = await populate(app, make_user)
    url, out = app.state.settings.database_url, tmp_path / "backup.tldb"
    await ops.backup(url, out)  # 服务仍开着连接，SQLite 的内容多半还在 WAL 里
    assert out.stat().st_mode & 0o077 == 0, "备份含口令摘要，只允许属主读"
    assert not list(tmp_path.glob("backup.tldb-*")), "备份是单个文件"
    with sqlite3.connect(out) as c:
        assert c.execute("SELECT seq FROM workspaces WHERE id=?", (a.workspace_id,)).fetchone() == (4,)
    original = await counts(url)
    assert all(original.values())
    await send(a, create("task", title="备份之后的写入"))
    for kind in ("sqlite", "postgres"):
        target = empty(kind)
        await ops.restore(out, target)
        assert await counts(target) == original
        report = await ops.verify(url, target)
        assert not report["ok"] and report["workspaces"][a.workspace_id]["seq"] == [5, 4], "恢复到备份点，不含之后的写入"
    with pytest.raises(ops.Refused):
        await ops.backup(url, out)


@pytest.mark.parametrize("kind", ["sqlite", "postgres"])
async def test_copy_carries_every_table(app, make_user, empty, kind):  # DEP-04
    a, b = await populate(app, make_user)
    url, target = app.state.settings.database_url, empty(kind)
    await ops.copy(url, target)
    report = await ops.verify(url, target)
    assert report["ok"], report
    assert all(t["count"][0] == t["count"][1] > 0 for t in report["tables"].values())
    assert {w: r["seq"] for w, r in report["workspaces"].items()} == {a.workspace_id: [4, 4], b.workspace_id: [1, 1]}
    # 非空目标被拒绝，且原内容不动
    before = await counts(target)
    with pytest.raises(ops.Refused, match="非空"):
        await ops.copy(url, target)
    assert await counts(target) == before
    # 自增主键接着原来的往下走
    db = Database(target)
    async with db.write() as s:
        last = (await s.execute(select(func.max(AuditLog.id)))).scalar_one()
        fresh = AuditLog(action="after_copy", created_at=now_iso())
        s.add(fresh)
        await s.flush()
        assert fresh.id == last + 1
    await db.dispose()


async def test_copy_builds_schema_and_refuses_version_mismatch(app, make_user, empty, tmp_path):
    await populate(app, make_user)
    url = app.state.settings.database_url
    blank = f"sqlite+aiosqlite:///{tmp_path}/blank.db"
    await ops.copy(url, blank)
    assert (await ops.verify(url, blank))["ok"]
    old = empty("sqlite")
    db = Database(old)
    async with db.write() as s:
        await s.execute(text("UPDATE alembic_version SET version_num='0000'"))
    await db.dispose()
    with pytest.raises(ops.Refused, match="版本"):
        await ops.copy(url, old)
    with pytest.raises(ops.Refused, match="不存在"):
        await ops.copy(f"sqlite+aiosqlite:///{tmp_path}/typo.db", empty("sqlite"))
    assert not (tmp_path / "typo.db").exists()


async def test_verify_finds_changed_missing_and_stale_seq(app, make_user, empty):
    a, b = await populate(app, make_user)
    url, target = app.state.settings.database_url, empty("sqlite")
    await ops.copy(url, target)
    db = Database(target)
    async with db.write() as s:
        await s.execute(update(Task).where(Task.workspace_id == b.workspace_id).values(title="被改动"))
        await s.execute(update(Workspace).where(Workspace.id == a.workspace_id).values(seq=3))
        await s.execute(text("DELETE FROM operation_receipts WHERE workspace_id=:w AND seq=1"), {"w": a.workspace_id})
    await db.dispose()
    report = await ops.verify(url, target)
    assert not report["ok"]
    bad = {n for n, t in report["tables"].items() if not (t["keys_equal"] and t["content_equal"])}
    assert bad == {"tasks", "workspaces", "operation_receipts"}
    assert not report["tables"]["operation_receipts"]["keys_equal"] and report["tables"]["tasks"]["keys_equal"]
    assert report["workspaces"][b.workspace_id] == {"seq": [1, 1], "different_rows": 1}
    assert report["workspaces"][a.workspace_id]["seq"] == [4, 3]


async def test_rollback_after_new_writes(app, make_user, empty):
    """DEP-05：换到新库并写入后必须回退。停写，反向复制到另一个空库，不丢新写入也不产生副本。"""
    a, _ = await populate(app, make_user)
    old = app.state.settings.database_url
    new = empty("postgres" if app.state.db.sqlite else "sqlite")
    await ops.copy(old, new)

    async def serve(url, *mutations):
        """在指定库上启动服务，用原会话写入，然后停机。"""
        served = create_app(Settings(database_url=url, public_url="http://testserver"))
        async with served.router.lifespan_context(served):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(served), base_url="http://testserver",
                                         headers={"Authorization": f"Bearer {a.token}"}) as c:
                ops_ = [{"operation_id": m["id"], "mutations": [m]} for m in mutations]
                results = (await c.post("/api/v2/operations", json={"operations": ops_})).json()["results"] if ops_ else []
                rows = (await c.get("/api/v2/snapshot")).json()["items"]
                return results, {i["id"]: i["data"] for i in rows if i["entity"] == "task"}

    fresh = create("task", title="切换后新建")
    results, on_new = await serve(new, fresh)
    assert results[0]["status"] == "applied" and results[0]["seq"] == 5

    back = empty("sqlite" if app.state.db.sqlite else "postgres")
    await ops.copy(new, back)
    assert (await ops.verify(new, back))["ok"]
    # 客户端没收到回执而重发同一操作，回退后的库仍认得它
    results, restored = await serve(back, fresh)
    assert results[0]["status"] == "duplicate"
    assert restored == on_new and restored[fresh["id"]]["title"] == "切换后新建"
    assert fresh["id"] not in {r for r in (await _task_ids(old))}, "原库没有新写入，直接切回会丢数据"


async def _task_ids(url):
    db = Database(url)
    async with db.read() as s:
        ids = (await s.execute(select(Task.id))).scalars().all()
    await db.dispose()
    return ids


async def test_command_line(app, make_user, empty, tmp_path):
    await populate(app, make_user)
    url, target = app.state.settings.database_url, empty("sqlite")

    def run(*args):
        return subprocess.run([sys.executable, "-m", "app.ops", *args], cwd=SERVER, capture_output=True, text=True)

    done = run("backup", str(tmp_path / "cli.tldb"), "--db", url)
    assert done.returncode == 0, done.stderr
    done = run("restore", str(tmp_path / "cli.tldb"), "--db", target)
    assert done.returncode == 0, done.stderr
    done = run("verify", "--from", url, "--to", target)
    assert done.returncode == 0 and json.loads(done.stdout)["ok"]
    refused = run("copy", "--from", url, "--to", target)
    assert refused.returncode == 1 and "非空" in refused.stderr and "Traceback" not in refused.stderr
