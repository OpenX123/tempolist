"""用户意图 → 一组原子改动，对应 packages/domain/src/commands.ts，两边一起改。

在 write_lock 内读行并产出 Mutation，由 sync.service.apply 提交。子任务层级与环路由 apply 统一检查。
"""
from calendar import monthrange
from datetime import date, timedelta
from uuid import UUID, uuid4, uuid5

from sqlalchemy import func, select

from ..core.util import now_iso
from ..models import ChecklistItem, Task
from ..sync.schema import SCHEDULE, Mutation, range_error
from ..sync.service import OpError, Tx, shifted_end, to_dict


def refuse(code: str, message: str):
    raise OpError("rejected", code=code, message=message)


def next_due(due: str, repeat: str, anchor: str | None) -> str:
    """以本次计划日推算下一次，不跳过已错过的日期。按月、按年取原计划日号，超出当月时落到月末。"""
    day = date.fromisoformat(due)
    if repeat in ("monthly", "yearly"):
        year, month = divmod(day.year * 12 + day.month - 1 + (1 if repeat == "monthly" else 12), 12)
        wanted = int((anchor or due)[8:])
        return date(year, month + 1, min(wanted, monthrange(year, month + 1)[1])).isoformat()
    day += timedelta(days=7 if repeat == "weekly" else 1)
    while repeat == "weekdays" and day.weekday() > 4:
        day += timedelta(days=1)
    return day.isoformat()


def successor_id(task_id: str) -> str:
    return str(uuid5(UUID(task_id), "next"))


def successor_item_id(next_task_id: str, item_id: str) -> str:
    return str(uuid5(UUID(next_task_id), item_id))


def create(entity: str, data: dict, id: str | None = None, at: str | None = None, if_absent: bool = False) -> Mutation:
    at = at or now_iso()
    return Mutation(entity=entity, id=id or str(uuid4()), action="create",
                    changes=data | {"created_at": at, "updated_at": at}, if_absent=if_absent)


def update(entity: str, row, changes: dict, at: str | None = None) -> Mutation:
    return Mutation(entity=entity, id=row.id, action="update", base_version=row.version,
                    changes=changes | {"updated_at": at or now_iso()}, base={k: getattr(row, k) for k in changes})


def _history(task_id: str, action: str, at: str, detail: dict | None = None) -> Mutation:
    return create("history", {"task_id": task_id, "action": action, "detail": detail or {}}, at=at, if_absent=True)


async def _task(tx: Tx, id: str) -> Task:
    return await tx.get("task", id) or refuse("missing", "任务不存在")


def check_schedule(s: dict) -> dict:
    """校验并补全一份排期。"""
    if reason := range_error(s["due_date"], s.get("end_date"), s["start_time"], s["end_time"]):
        refuse("range", reason)
    if not s["due_date"]:
        return dict.fromkeys(SCHEDULE) | {"timezone": s["timezone"]}
    return s | {
        "remind_before": s["remind_before"] if s["start_time"] else None,
        "remind_time": None if s["start_time"] else s["remind_time"],
        "repeat_anchor": (s["repeat_anchor"] or s["due_date"]) if s["repeat"] else None,
    }


async def create_task(tx: Tx, draft: dict, timezone: str, id: str | None = None) -> list[Mutation]:
    at, id = now_iso(), id or str(uuid4())
    title = draft["title"].strip()
    if not title:
        refuse("title", "请填写任务名称")
    top = (await tx.s.execute(select(func.min(Task.sort_order)).where(Task.workspace_id == tx.workspace_id))).scalar()
    data = {"timezone": timezone, "sort_order": min(top or 0, 0) - 1} | draft | {"title": title}
    checklist = data.pop("checklist", [])
    data |= check_schedule({k: data.get(k) for k in SCHEDULE})
    return [
        create("task", data, id, at),
        *(create("checklist", {"task_id": id, "title": t, "sort_order": i}, at=at) for i, t in enumerate(checklist)),
        _history(id, "created", at),
    ]


async def update_task(tx: Tx, id: str, patch: dict) -> list[Mutation]:
    """修改普通字段与排期。状态、垃圾桶各有专用命令。"""
    t, at, changes, extra = await _task(tx, id), now_iso(), dict(patch), []
    if "title" in patch and not (patch["title"] or "").strip():
        refuse("title", "请填写任务名称")
    if any(k in patch for k in SCHEDULE):
        merged = {k: patch.get(k, getattr(t, k)) for k in SCHEDULE}
        moved = merged["due_date"] != t.due_date
        if moved and "end_date" not in patch:
            merged["end_date"] = shifted_end(t, merged["due_date"])
        if "repeat_anchor" not in patch and (moved or merged["repeat"] != t.repeat):
            merged["repeat_anchor"] = None
        changes |= check_schedule(merged)
        if moved and t.due_date and changes["due_date"]:
            changes["reschedule_count"] = t.reschedule_count + 1
        slot = ("due_date", "start_time", "end_time")
        if t.end_date or changes["end_date"]:
            slot += ("end_date",)
        before, after = [getattr(t, k) for k in slot], [changes[k] for k in slot]
        if before != after:
            extra.append(_history(id, "rescheduled", at, {"from": before, "to": after}))
    return [update("task", t, changes, at), *extra]


async def complete_task(tx: Tx, id: str) -> list[Mutation]:
    """完成一次。重复任务在同一操作内生成唯一的下一项。"""
    t = await _task(tx, id)
    if t.status == "done":
        return []
    at, nxt = now_iso(), successor_id(id)
    out = [update("task", t, {"status": "done", "completed_at": at}, at), _history(id, "completed", at)]
    if t.repeat and t.due_date and not await tx.get("task", nxt):
        data = {k: v for k, v in to_dict(t).items() if k not in ("id", "version")}
        due = next_due(t.due_date, t.repeat, t.repeat_anchor)
        out.append(create("task", data | {
            "status": "todo", "progress": 0, "completed_at": None, "deleted_at": None, "reschedule_count": 0,
            "due_date": due, "end_date": shifted_end(t, due), "series_id": t.series_id or t.id, "prev_id": t.id,
        }, nxt, at, if_absent=True))
        items = (await tx.s.execute(select(ChecklistItem).where(
            ChecklistItem.workspace_id == tx.workspace_id, ChecklistItem.task_id == id))).scalars()
        out += [create("checklist", {"task_id": nxt, "title": c.title, "sort_order": c.sort_order},
                       successor_item_id(nxt, c.id), at, if_absent=True) for c in items]
    return out


async def reopen_task(tx: Tx, id: str) -> list[Mutation]:
    """重开已完成或已放弃的任务。自动生成的下一项从未改动时一并收回，是否改动由 apply 判断。"""
    t = await _task(tx, id)
    if t.status == "todo":
        return []
    at = now_iso()
    changes = {"status": "todo", "completed_at": None} | ({"progress": 0} if t.progress == 100 else {})
    out = [update("task", t, changes, at), _history(id, "reopened", at)]
    nxt = await tx.get("task", successor_id(id))
    if t.status == "done" and nxt:
        out.append(Mutation(entity="task", id=nxt.id, action="delete", base_version=nxt.version, if_untouched=True))
    return out


async def abandon_task(tx: Tx, id: str) -> list[Mutation]:
    t, at = await _task(tx, id), now_iso()
    if t.status == "abandoned":
        return []
    return [update("task", t, {"status": "abandoned", "completed_at": None}, at), _history(id, "abandoned", at)]


async def trash_task(tx: Tx, id: str) -> list[Mutation]:
    t, at = await _task(tx, id), now_iso()
    return [] if t.deleted_at else [update("task", t, {"deleted_at": at}, at), _history(id, "trashed", at)]


async def restore_task(tx: Tx, id: str) -> list[Mutation]:
    t, at = await _task(tx, id), now_iso()
    return [update("task", t, {"deleted_at": None}, at), _history(id, "restored", at)] if t.deleted_at else []
