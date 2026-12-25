"""增量保留期。对应 SYN-09 的服务端部分。"""
from sqlalchemy import func, select, update

from app.models import ChangeLog, Receipt
from app.sync.retention import prune

from .conftest import create, pull, send


async def test_old_changes_pruned_but_receipts_kept(make_user, app):
    a, b = await make_user("a@example.com"), await make_user("b@example.com")
    first = create("task", title="早期")
    op = "11111111-1111-4111-8111-111111111111"
    await send(a, first, op_id=op)
    for i in range(3):
        await send(a, create("task", title=f"t{i}"))
    await send(b, create("task", title="B 的近期任务"))
    async with app.state.db.write() as s:
        await s.execute(update(ChangeLog).where(ChangeLog.workspace_id == a.workspace_id, ChangeLog.seq <= 2)
                        .values(created_at="2026-01-01T00:00:00.000Z"))
    await prune(app.state.db, days=90)

    stale = await a.client.get("/api/v2/changes", params={"after": 1})
    assert stale.status_code == 410 and stale.json()["detail"]["code"] == "cursor_expired"
    assert [x["seq"] for x in (await pull(a, 2))["batches"]] == [3, 4], "保留期内的增量仍可续拉"
    assert len((await pull(b))["batches"]) == 1, "其他账号不受影响"
    assert len((await a.client.get("/api/v2/snapshot")).json()["items"]) == 4, "任务本身不删除"
    assert (await send(a, first, op_id=op))["status"] == "duplicate", "长期离线后的重放仍能识别"
    async with app.state.db.read() as s:
        assert (await s.execute(select(func.count()).select_from(Receipt).where(Receipt.workspace_id == a.workspace_id))).scalar_one() == 4
    await prune(app.state.db, days=90)
    assert (await pull(a, 4))["batches"] == []
