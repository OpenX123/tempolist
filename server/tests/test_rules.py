"""任务规则的 Python 对应。日期推算和后继 ID 与 TypeScript 读同一份样本。"""
import json
from uuid import uuid4

import pytest

from app.sync.schema import Operation
from app.sync.service import OpError, apply, write_lock
from app.tasks import rules

from .conftest import SERVER, create, pull, send

SAMPLES = json.loads((SERVER.parent / "tests/contract/recurrence.json").read_text())


@pytest.mark.parametrize("c", SAMPLES["next_due"], ids=lambda c: f"{c['due']}-{c['repeat']}")
def test_next_due(c):  # REC-01
    assert rules.next_due(c["due"], c["repeat"], c["anchor"]) == c["next"]


@pytest.mark.parametrize("c", SAMPLES["ids"], ids=lambda c: c["task"][:8])
def test_successor_ids(c):
    assert rules.successor_id(c["task"]) == c["next"]
    assert rules.successor_item_id(c["next"], c["item"]) == c["next_item"]


@pytest.fixture
async def ws(app, make_user):
    """执行一条规则并返回本次涉及的实体。"""
    user = await make_user()

    async def run(rule, *args):
        async with write_lock(app.state.db, app.state.hub, user.workspace_id) as tx:
            mutations = await rule(tx, *args)
            if not mutations:
                return {}
            result = await apply(tx, Operation(operation_id=str(uuid4()), mutations=mutations))
        return {(c.entity, c.id): c.data for c in result.changes}

    run.user = user
    return run


def tasks(changes):
    return {id: data for (entity, id), data in changes.items() if entity == "task"}


async def add(ws, **draft):
    [(id, data)] = tasks(await ws(rules.create_task, draft, "Asia/Shanghai")).items()
    return id, data


async def test_create_keeps_missing_date_and_goes_on_top(ws):
    first, a = await add(ws, title="  先建 ")
    _, b = await add(ws, title="后建", priority=2)
    assert a["title"] == "先建" and a["due_date"] is None and a["timezone"] == "Asia/Shanghai"
    assert b["sort_order"] < a["sort_order"]
    with pytest.raises(OpError):
        await add(ws, title="  ")
    with pytest.raises(OpError):
        await add(ws, title="无日期却有时刻", start_time="09:00")
    batches = (await pull(ws.user))["batches"]
    assert [c["data"]["action"] for c in batches[0]["changes"] if c["entity"] == "history"] == ["created"]


async def test_update_reschedule_counts_and_resets_anchor(ws):
    id, _ = await add(ws, title="月结", due_date="2026-01-31", repeat="monthly", remind_time="09:00")
    moved = tasks(await ws(rules.update_task, id, {"due_date": "2026-02-10"}))[id]
    assert (moved["repeat_anchor"], moved["reschedule_count"], moved["repeat"]) == ("2026-02-10", 1, "monthly")
    timed = tasks(await ws(rules.update_task, id, {"start_time": "10:00", "remind_before": 5}))[id]
    assert timed["remind_time"] is None and timed["remind_before"] == 5 and timed["reschedule_count"] == 1
    cleared = tasks(await ws(rules.update_task, id, {"due_date": None, "start_time": None}))[id]
    assert cleared["repeat"] is None and cleared["remind_before"] is None and cleared["repeat_anchor"] is None


async def test_complete_then_reopen(ws):  # AI-06
    id, _ = await add(ws, title="周报", due_date="2026-12-25", repeat="weekdays", checklist=["收集", "发送"])
    done = await ws(rules.complete_task, id)
    nxt = rules.successor_id(id)
    after = tasks(done)
    assert after[id]["status"] == "done" and after[id]["completed_at"]
    assert (after[nxt]["due_date"], after[nxt]["status"], after[nxt]["series_id"], after[nxt]["prev_id"]) == ("2026-12-28", "todo", id, id)
    assert sorted(d["title"] for (e, _), d in done.items() if e == "checklist" and d["task_id"] == nxt) == ["发送", "收集"]
    assert await ws(rules.complete_task, id) == {}, "重复完成不产生改动"

    reopened = tasks(await ws(rules.reopen_task, id))
    assert reopened[id]["status"] == "todo" and reopened[id]["completed_at"] is None and reopened[nxt] is None
    await ws(rules.complete_task, id)
    await ws(rules.update_task, nxt, {"title": "已编辑"})
    kept = tasks(await ws(rules.reopen_task, id))
    assert nxt not in kept
    again = tasks(await ws(rules.complete_task, id))
    assert list(again) == [id], "后继已存在时不再生成"


async def test_abandon_trash_restore_keep_status(ws):
    id, _ = await add(ws, title="旧计划")
    assert tasks(await ws(rules.abandon_task, id))[id]["status"] == "abandoned"
    assert tasks(await ws(rules.trash_task, id))[id]["deleted_at"]
    assert await ws(rules.trash_task, id) == {}
    back = tasks(await ws(rules.restore_task, id))[id]
    assert back["deleted_at"] is None and back["status"] == "abandoned"
    assert tasks(await ws(rules.reopen_task, id))[id]["status"] == "todo"
    with pytest.raises(OpError) as e:
        await ws(rules.complete_task, str(uuid4()))
    assert e.value.error["code"] == "missing"


async def test_other_workspace_is_invisible(ws, make_user):
    b = await make_user("b@example.com")
    row = (await send(b, create("task", title="别人的")))["changes"][0]["data"]
    with pytest.raises(OpError) as e:
        await ws(rules.trash_task, row["id"])
    assert e.value.error["code"] == "missing" and "别人的" not in str(e.value)


async def test_cross_day_repeat_and_move(ws):
    id, _ = await add(ws, title="夜班", due_date="2027-01-31", end_date="2027-02-02",
                      start_time="23:30", end_time="02:15", repeat="monthly", remind_before=10)
    done = tasks(await ws(rules.complete_task, id))
    nxt = done[rules.successor_id(id)]
    assert (nxt["due_date"], nxt["end_date"], nxt["start_time"], nxt["end_time"]) == (
        "2027-02-28", "2027-03-02", "23:30", "02:15")
    assert nxt["remind_before"] == 10
    await ws(rules.reopen_task, id)
    moved = tasks(await ws(rules.update_task, id, {"due_date": "2028-02-28"}))[id]
    assert moved["end_date"] == "2028-03-01"
    same_day = tasks(await ws(rules.update_task, id, {"end_date": None, "start_time": "01:30"}))[id]
    assert same_day["end_date"] is None and same_day["end_time"] == "02:15"
