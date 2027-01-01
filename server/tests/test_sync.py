"""写入、增量与合并。编号对应 docs/04-功能规范/03-同步与冲突.md。"""
import asyncio
from uuid import uuid4

from sqlalchemy import select

from app.models import ChangeLog, Receipt, Workspace
from app.sync import service

from .conftest import create, patch, pull, send


async def test_create_then_pull(make_user):
    a = await make_user()
    made = create("task", title="交报告")
    result = await send(a, made)
    assert result["status"] == "applied" and result["seq"] == 1
    page = await pull(a)
    assert [b["seq"] for b in page["batches"]] == [1]
    data = page["batches"][0]["changes"][0]["data"]
    assert data["id"] == made["id"] and data["title"] == "交报告" and data["due_date"] is None and data["version"] == 1


async def test_same_operation_applies_once(make_user, app):  # SYN-05
    a = await make_user()
    op, m = str(uuid4()), create("task", title="只有一条")
    results = await asyncio.gather(*(send(a, m, op_id=op) for _ in range(6)))
    assert sorted(r["status"] for r in results) == ["applied"] + ["duplicate"] * 5
    assert {r["seq"] for r in results} == {1}
    other = await send(a, create("task", title="换了内容"), op_id=op)
    assert other["status"] == "rejected" and other["error"]["code"] == "operation_mismatch"
    async with app.state.db.read() as s:
        assert len((await s.execute(select(Receipt))).all()) == 1
        assert (await s.get(Workspace, a.workspace_id)).seq == 1


async def test_different_fields_merge(make_user):  # SYN-07
    a = await make_user()
    row = (await send(a, create("task", title="A")))["changes"][0]["data"]
    assert (await send(a, patch("task", row, title="手机改的")))["status"] == "applied"
    merged = await send(a, patch("task", row, priority=3))
    assert merged["status"] == "applied"
    data = merged["changes"][0]["data"]
    assert (data["title"], data["priority"], data["version"]) == ("手机改的", 3, 3)


async def test_same_field_conflict_keeps_current(make_user):  # S03
    a = await make_user()
    row = (await send(a, create("task", title="A")))["changes"][0]["data"]
    await send(a, patch("task", row, title="C"))
    stale = patch("task", row, title="B")
    r = await send(a, stale)
    assert r["status"] == "conflict"
    assert r["conflicts"][0]["fields"] == ["title"] and r["conflicts"][0]["current"]["title"] == "C"
    chosen = await send(a, patch("task", r["conflicts"][0]["current"], title="B"))
    assert chosen["status"] == "applied"
    assert (await send(a, patch("task", chosen["changes"][0]["data"], title="D")))["status"] == "applied"
    assert (await send(a, stale))["status"] == "conflict", "旧操作不能回退用户已确认的结果"


async def test_schedule_compares_as_group(make_user):  # C03
    a = await make_user()
    row = (await send(a, create("task", title="会", due_date="2026-12-25", start_time="09:00", end_time="10:00")))["changes"][0]["data"]
    keys = ("due_date", "start_time", "end_time")
    await send(a, patch("task", row, due_date="2026-12-26", start_time="09:00", end_time="10:00"))
    r = await send(a, patch("task", row, due_date="2026-12-25", start_time="14:00", end_time="15:00"))
    assert r["status"] == "conflict" and set(r["conflicts"][0]["fields"]) == set(keys)


async def test_edit_after_remote_trash_is_kept_aside(make_user):  # SYN-08
    a = await make_user()
    row = (await send(a, create("task", title="A")))["changes"][0]["data"]
    await send(a, patch("task", row, deleted_at="2026-12-25T00:00:00.000Z"))
    r = await send(a, patch("task", row, title="离线编辑"))
    assert r["status"] == "conflict" and r["conflicts"][0]["reason"] == "deleted"
    assert r["conflicts"][0]["current"]["title"] == "A"


async def test_batch_is_atomic(make_user, app):  # SYN-04、SYN-11
    a = await make_user()
    row = (await send(a, create("task", title="A")))["changes"][0]["data"]
    await send(a, patch("task", row, title="B"))
    r = await send(a, create("task", title="陪同创建"), patch("task", row, title="C"))
    assert r["status"] == "conflict"
    page = await pull(a)
    assert page["cursor"] == 2 and len(page["batches"]) == 2
    ok = await send(a, *(create("task", title=f"t{i}") for i in range(3)))
    assert ok["seq"] == 3
    assert len((await pull(a, 2))["batches"][0]["changes"]) == 3
    async with app.state.db.read() as s:
        assert len((await s.execute(select(ChangeLog).where(ChangeLog.seq == 3))).all()) == 3


async def test_rollback_leaves_nothing(make_user, app, monkeypatch):  # SYN-11
    a = await make_user()

    async def boom(tx):
        raise RuntimeError("注入的提交前故障")

    with monkeypatch.context() as mp:
        mp.setattr(service, "_commit", boom)
        op = service.Operation.model_validate({"operation_id": str(uuid4()), "mutations": [create("task", title="不该出现")]})
        try:
            await service.submit(app.state.db, app.state.hub, a.workspace_id, op)
        except RuntimeError:
            pass
    assert (await pull(a)) == {"batches": [], "cursor": 0, "has_more": False}
    assert (await send(a, create("task", title="下一次")))["seq"] == 1


async def test_successor_created_once(make_user):  # SYN-06
    a = await make_user()
    row = (await send(a, create("task", title="周报", due_date="2026-12-25", repeat="weekdays")))["changes"][0]["data"]
    nxt = str(uuid4())

    def finish(at):
        succ = create("task", nxt, title="周报", due_date="2026-12-28", repeat="weekdays", prev_id=row["id"], if_absent=True)
        item = create("checklist", title="检查", task_id=nxt, if_absent=True)
        return patch("task", row, status="done", completed_at=at), succ, item

    assert (await send(a, *finish("2026-12-25T01:00:00.000Z")))["status"] == "applied"
    again = await send(a, *finish("2026-12-25T02:00:00.000Z"))
    assert again["status"] == "applied" and again["changes"] == []
    page = await pull(a)
    created = [c for b in page["batches"] for c in b["changes"] if c["id"] == nxt]
    assert len(created) == 1
    done = [c["data"] for b in page["batches"] for c in b["changes"] if c["id"] == row["id"]][-1]
    assert done["completed_at"] == "2026-12-25T01:00:00.000Z"


async def test_untouched_successor_removed_on_reopen(make_user):  # R01
    a = await make_user()
    made = create("task", title="下一项")
    row = (await send(a, made))["changes"][0]["data"]
    drop = {"entity": "task", "id": row["id"], "action": "delete", "if_untouched": True}
    edited = (await send(a, patch("task", row, title="改过")))["changes"][0]["data"]
    assert (await send(a, drop))["changes"] == []
    fresh = create("task", title="没动过")
    await send(a, fresh)
    gone = await send(a, {"entity": "task", "id": fresh["id"], "action": "delete", "if_untouched": True})
    assert gone["changes"][0]["deleted"] and edited["title"] == "改过"


async def test_depth_and_cycle(make_user):  # D02
    a = await make_user()
    ids = [str(uuid4()) for _ in range(6)]
    chain = [create("task", ids[i], title=str(i), parent_id=ids[i - 1] if i else None) for i in range(6)]
    assert (await send(a, *chain[:5]))["status"] == "applied"
    deep = await send(a, chain[5])
    assert deep["status"] == "rejected" and deep["error"]["code"] == "depth"
    rows = {c["id"]: c["data"] for b in (await pull(a))["batches"] for c in b["changes"]}
    top = (await send(a, create("task", title="新根")))["changes"][0]["data"]
    pushed = await send(a, patch("task", rows[ids[0]], parent_id=top["id"]))
    assert pushed["error"]["code"] == "depth", "整棵子树移动时也要计入下级层数"
    loop = await send(a, patch("task", rows[ids[0]], parent_id=ids[3]))
    assert loop["error"]["code"] == "cycle"


async def test_invalid_schedule_rejected(make_user):  # DATE-01
    a = await make_user()
    for bad in ({"start_time": "09:00"}, {"due_date": "2026-02-30"}, {"due_date": "2026-12-25", "end_time": "10:00"},
                {"due_date": "2026-12-25", "start_time": "10:00", "end_time": "10:00"}):
        assert (await send(a, create("task", title="x", **bad)))["error"]["code"] == "invalid", bad
    assert (await send(a, create("task", title="  ")))["error"]["code"] == "invalid"


async def test_accounts_are_isolated(make_user):  # U01
    a, b = await make_user("a@example.com"), await make_user("b@example.com")
    row = (await send(b, create("task", title="B 的私事")))["changes"][0]["data"]
    r = await send(a, patch("task", row, title="越权"))
    assert r["status"] == "conflict" and r["conflicts"][0] == {
        "entity": "task", "id": row["id"], "reason": "missing", "fields": [], "current": None}
    assert (await pull(a))["batches"] == []
    snap = (await a.client.get("/api/v2/snapshot")).json()
    assert snap["items"] == []


async def test_snapshot_pages_bind_one_version(make_user, monkeypatch):  # SYN-02
    from app.sync import router
    monkeypatch.setattr(router, "PAGE", 2)
    a = await make_user()
    rows = [(await send(a, create("task", title=f"t{i}")))["changes"][0]["data"] for i in range(5)]
    first = (await a.client.get("/api/v2/snapshot")).json()
    victim = max(rows, key=lambda r: r["id"])
    await send(a, patch("task", victim, title="加载期间改的"))
    gone = sorted(rows, key=lambda r: r["id"])[2]
    await send(a, {"entity": "task", "id": gone["id"], "action": "delete"})
    await send(a, create("task", title="加载期间加的"))
    state, page = {i["id"]: i["data"] for i in first["items"]}, first["next"]
    while page:
        r = (await a.client.get("/api/v2/snapshot", params={"version": first["version"], "page": page})).json()
        assert r["version"] == first["version"]
        assert not [i for i in r["items"] if i["data"]["title"].startswith("加载期间")], "页内只含快照版本已有的内容"
        state |= {i["id"]: i["data"] for i in r["items"]}
        page = r["next"]
    for batch in (await pull(a, first["version"]))["batches"]:
        for c in batch["changes"]:
            state.pop(c["id"], None) if c["deleted"] else state.update({c["id"]: c["data"]})
    assert len(state) == 5 and gone["id"] not in state and state[victim["id"]]["title"] == "加载期间改的"


async def test_deleting_list_moves_tasks_to_inbox(make_user):
    a = await make_user()
    lst = create("list", name="工作")
    await send(a, lst)
    task = (await send(a, create("task", title="x", list_id=lst["id"])))["changes"][0]["data"]
    assert task["list_id"] == lst["id"]
    r = await send(a, {"entity": "list", "id": lst["id"], "action": "delete"})
    moved = next(c for c in r["changes"] if c["entity"] == "task")
    assert moved["data"]["list_id"] is None and not moved["deleted"]


async def test_tags_merge_as_set(make_user):
    a = await make_user()
    t1, t2 = create("tag", name="产品"), create("tag", name="会议")
    row = (await send(a, t1, t2, create("task", title="x")))["changes"][2]["data"]
    await send(a, patch("task", row, tag_ids=[t1["id"]]))
    r = await send(a, patch("task", row, tag_ids=[t2["id"]]))
    assert r["changes"][0]["data"]["tag_ids"] == sorted([t1["id"], t2["id"]])


async def test_cross_day_schedule(make_user):
    a = await make_user()
    start, finish = "2026-12-31", "2027-01-01"
    for bad in ({"due_date": None}, {"end_date": start}, {"end_date": "2026-12-30"}, {"end_date": "2027-02-29"},
                {"start_time": "22:00"}, {"end_time": "02:00"}):
        invalid = {"due_date": start, "end_date": finish} | bad
        assert (await send(a, create("task", title="无效", **invalid)))["status"] == "rejected"
    day = await send(a, create("task", title="跨年", due_date=start, end_date=finish))
    assert day["status"] == "applied" and day["changes"][0]["data"]["end_date"] == finish
    timed = dict(due_date=start, end_date=finish, start_time="22:00", end_time="02:00")
    row = (await send(a, create("task", title="夜班", **timed)))["changes"][0]["data"]
    # 旧端改标题不能丢失跨日。移动开始日期保留跨度，取消日期则清除结束日期。
    saved = (await send(a, patch("task", row, title="值夜")))["changes"][0]["data"]
    assert saved["end_date"] == finish
    moved = (await send(a, patch("task", saved, due_date=finish)))["changes"][0]["data"]
    assert moved["end_date"] == "2027-01-02"
    released = await send(a, patch("task", moved, due_date=None, start_time=None, end_time=None))
    assert released["changes"][0]["data"]["end_date"] is None


async def test_cross_day_conflict(make_user):
    a = await make_user()
    slot = dict(due_date="2027-01-01", end_date=None, start_time="09:00", end_time="10:00")
    row = (await send(a, create("task", title="评审", **slot)))["changes"][0]["data"]
    await send(a, patch("task", row, end_date="2027-01-02"))
    result = await send(a, patch("task", row, **(slot | {"start_time": "08:00"})))
    assert result["status"] == "conflict" and set(result["conflicts"][0]["fields"]) == set(slot)
    assert (await send(a, patch("task", row, start_time="08:00")))["status"] == "conflict"
