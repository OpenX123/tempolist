"""唯一的写入入口。HTTP 同步、MCP 和导入都经由 write_lock + apply 提交。

一次操作 = 一个事务 = 一个提交序号 = 一个增量批次。任何一处冲突或校验失败，整个操作回滚。
"""
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import date, timedelta

from pydantic import ValidationError
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.util import canonical, digest, now_iso
from ..models import ChangeLog, ChecklistItem, Comment, Filter, History, Receipt, Task, Workspace
from .schema import ENTITIES, SCHEDULE, SOFT, Change, Conflict, Mutation, Operation, OpResult

MAX_DEPTH = 5
CHANNEL = "tempolist"


class OpError(Exception):
    def __init__(self, status: str, *, conflicts=(), code="", message=""):
        super().__init__(message or status)
        self.status, self.conflicts = status, list(conflicts)
        self.error = {"code": code, "message": message} if code else None


def shifted_end(task: Task, due: str | None, extra_days: int = 0) -> str | None:
    """以当地自然日平移跨日时段，不按 UTC 小时数换算。"""
    if not task.end_date or due is None:
        return None
    try:
        days = (date.fromisoformat(task.end_date) - date.fromisoformat(task.due_date)).days + extra_days
        return (date.fromisoformat(due) + timedelta(days=days)).isoformat() if days else None
    except (ValueError, TypeError, OverflowError):
        raise OpError("rejected", code="range", message="日期无效或结束日期超出范围") from None


def to_dict(row) -> dict:
    """实体对外形状：id、version 加上契约字段。"""
    schema = next(d for m, d in ENTITIES.values() if m is type(row))
    return {"id": row.id, "version": row.version} | {k: getattr(row, k) for k in schema.model_fields}


@dataclass
class Tx:
    """持有工作区写锁的事务。先读状态、算出改动，再 apply，期间不会有并发写入。"""

    s: AsyncSession
    workspace_id: str
    seq: int  # 本事务提交后将得到的序号
    committed: bool = False
    touched: dict = field(default_factory=dict)

    async def get(self, entity: str, id: str):
        return await self.s.get(ENTITIES[entity][0], (self.workspace_id, id))


@asynccontextmanager
async def write_lock(db, hub, workspace_id: str):
    async with db.write() as s:
        # 先写后读：在 PostgreSQL 上锁住本工作区这一行，SQLite 由 BEGIN IMMEDIATE 串行化。
        await s.execute(update(Workspace).where(Workspace.id == workspace_id).values(seq=Workspace.seq))
        seq = (await s.execute(select(Workspace.seq).where(Workspace.id == workspace_id))).scalar_one()
        tx = Tx(s, workspace_id, seq + 1)
        yield tx
        if tx.committed and not db.sqlite:
            await s.execute(text("SELECT pg_notify(:c, :w)"), {"c": CHANNEL, "w": workspace_id})
    if tx.committed:
        hub.wake(workspace_id)


async def submit(db, hub, workspace_id: str, op: Operation) -> OpResult:
    try:
        async with write_lock(db, hub, workspace_id) as tx:
            return await apply(tx, op)
    except OpError as e:
        return OpResult(operation_id=op.operation_id, status=e.status, conflicts=e.conflicts, error=e.error)


async def apply(tx: Tx, op: Operation) -> OpResult:
    """在已持锁的事务内提交一次操作。冲突或无效时抛 OpError，由调用方回滚。"""
    mark = digest(canonical(op.model_dump(mode="json")))
    receipt = await tx.s.get(Receipt, (tx.workspace_id, op.operation_id))
    if receipt:
        if receipt.digest != mark:
            raise OpError("rejected", code="operation_mismatch", message="同一操作编号对应不同内容")
        return OpResult.model_validate(receipt.result | {"status": "duplicate"})

    conflicts: list[Conflict] = []
    settled: set[str] = set()  # 本次提交前已经处于目标状态的任务，它们的后继不再重复生成
    skipped: set[str] = set()  # 因已存在而跳过的任务，随附的检查项也跳过
    for m in op.mutations:
        conflict = await _mutate(tx, m, settled, skipped)
        if conflict:
            conflicts.append(conflict)
    if conflicts:
        raise OpError("conflict", conflicts=conflicts)

    for entity, id in list(tx.touched):
        if entity == "task":
            await _check_tree(tx, id)

    changes = await _commit(tx)
    result = OpResult(operation_id=op.operation_id, status="applied", seq=tx.seq if changes else tx.seq - 1,
                      changes=changes)
    # 回执只留结论。重放时客户端从增量拿正文，不必再存一份。
    slim = result.model_dump(mode="json") | {"changes": []}
    tx.s.add(Receipt(workspace_id=tx.workspace_id, operation_id=op.operation_id, digest=mark,
                     seq=result.seq, result=slim, created_at=now_iso()))
    await tx.s.flush()
    return result


async def _commit(tx: Tx) -> list[Change]:
    changes = []
    now = now_iso()
    for n, ((entity, id), row) in enumerate(tx.touched.items()):
        data = to_dict(row) if row is not None else None
        changes.append(Change(entity=entity, id=id, deleted=row is None, data=data))
        tx.s.add(ChangeLog(workspace_id=tx.workspace_id, seq=tx.seq, ord=n, entity=entity, entity_id=id,
                           deleted=row is None, data=data, created_at=now))
    if changes:
        await tx.s.execute(update(Workspace).where(Workspace.id == tx.workspace_id).values(seq=tx.seq))
        tx.committed = True
    await tx.s.flush()
    return changes


def _validate(entity: str, data: dict) -> dict:
    try:
        return ENTITIES[entity][1].model_validate(data).model_dump(mode="json")
    except ValidationError as e:
        first = e.errors()[0]
        where = ".".join(map(str, first["loc"]))
        raise OpError("rejected", code="invalid", message=f"{where} {first['msg']}".strip()) from None


async def _normalize(tx: Tx, entity: str, data: dict):
    """他端已删除的清单、标签、父任务不再引用。任务本身照常保存，落回收集箱或顶层。"""
    if entity == "task":
        if data["list_id"] and not await tx.get("list", data["list_id"]):
            data["list_id"] = None
        if data["parent_id"] and not await tx.get("task", data["parent_id"]):
            data["parent_id"] = None
        if data["tag_ids"]:
            kept = [t for t in dict.fromkeys(data["tag_ids"]) if await tx.get("tag", t)]
            data["tag_ids"] = sorted(kept)
    elif entity in ("checklist", "comment", "history") and not await tx.get("task", data["task_id"]):
        raise OpError("conflict", conflicts=[Conflict(entity="task", id=data["task_id"], reason="missing")])


async def _write(tx: Tx, entity: str, row, data: dict):
    changed = False
    for key, value in data.items():
        if getattr(row, key) != value:
            setattr(row, key, value)
            changed = True
    if changed:
        if row.seq != tx.seq:  # 同一批次内多次改动只算一个版本
            row.version += 1
            row.seq = tx.seq
        tx.touched[entity, row.id] = row
        await tx.s.flush()
    return changed


async def _create(tx: Tx, m: Mutation, settled, skipped):
    row = await tx.get(m.entity, m.id)
    data = _validate(m.entity, m.changes)
    if m.if_absent and m.changes.get("task_id") in skipped | settled:
        return None  # 后继已存在时不补它的检查项，他端已完成时不重复记历史
    if m.if_absent and (row or (m.entity == "task" and data["prev_id"] in settled)):
        skipped.add(m.id)
        return None
    if row:
        current = to_dict(row)
        if data.items() <= current.items():
            return None
        return Conflict(entity=m.entity, id=m.id, reason="exists", current=current)
    await _normalize(tx, m.entity, data)
    model = ENTITIES[m.entity][0]
    row = model(workspace_id=tx.workspace_id, id=m.id, version=1, seq=tx.seq, **data)
    tx.s.add(row)
    await tx.s.flush()
    tx.touched[m.entity, m.id] = row
    return None


async def _mutate(tx: Tx, m: Mutation, settled, skipped) -> Conflict | None:
    if m.action == "create":
        return await _create(tx, m, settled, skipped)
    row = await tx.get(m.entity, m.id)
    if m.action == "delete":
        if row and not (m.if_untouched and await _touched(tx, row)):
            await _delete(tx, m.entity, row)
        return None
    if not row:
        return Conflict(entity=m.entity, id=m.id, reason="missing")

    current = to_dict(row)
    unknown = m.changes.keys() - ENTITIES[m.entity][1].model_fields.keys()
    if unknown or m.changes.keys() - SOFT - m.base.keys():
        raise OpError("rejected", code="invalid", message="改动字段无效或缺少原始值")
    if m.entity == "task" and m.changes.get("status") == row.status:
        settled.add(m.id)

    patch = dict(m.changes)
    if patch.get("status") == current.get("status"):
        patch.pop("completed_at", None)  # 对方已先完成，保留先到的完成时间
    stale = m.base_version != row.version
    if stale:
        if m.entity == "task" and row.deleted_at and "deleted_at" not in patch:
            return Conflict(entity=m.entity, id=m.id, reason="deleted", fields=sorted(patch.keys() - SOFT),
                            current=current)
        clash = _clashing(patch, m.base, current)
        if clash:
            return Conflict(entity=m.entity, id=m.id, reason="field", fields=clash, current=current)
    if m.entity == "task" and "due_date" in patch and "end_date" not in patch:
        # 旧版客户端不发送结束日期，不能把原来的跨日任务截成同日。
        patch["end_date"] = shifted_end(row, patch["due_date"])
    if "tag_ids" in patch:
        added, removed = set(patch["tag_ids"]) - set(m.base["tag_ids"]), set(m.base["tag_ids"]) - set(patch["tag_ids"])
        patch["tag_ids"] = sorted(set(current["tag_ids"]) - removed | added)

    merged = {k: v for k, v in current.items() if k not in ("id", "version")} | patch
    data = _validate(m.entity, merged)
    await _normalize(tx, m.entity, data)
    if data == {k: current[k] for k in data} | {"updated_at": data["updated_at"]} and stale:
        return None  # 目标值已由他端达成，不为一个时间戳再占一个序号
    await _write(tx, m.entity, row, data)
    return None


def _clashing(patch: dict, base: dict, current: dict) -> list[str]:
    def same(a, b):
        return bool(a) == bool(b) if key == "deleted_at" else a == b

    clash = []
    for key in patch.keys() - SOFT - {"tag_ids"} - set(SCHEDULE):
        if not same(current[key], base[key]) and not same(current[key], patch[key]):
            clash.append(key)
    group = [k for k in SCHEDULE if k in patch]
    # 旧端排期基线不包含结束日期，落后时不能把另一端的跨度拼到本次排期上。
    changed = any(current[k] != base[k] for k in group)
    if group and current.get("end_date") and "end_date" not in base:
        changed = True
    if changed and any(current[k] != patch[k] for k in group):
        clash += group
    return sorted(clash)


async def _touched(tx: Tx, task: Task) -> bool:
    if task.updated_at != task.created_at or task.status != "todo" or task.deleted_at:
        return True
    children = select(func.count()).select_from(Task).where(Task.workspace_id == tx.workspace_id,
                                                            Task.parent_id == task.id)
    return (await tx.s.execute(children)).scalar_one() > 0


async def _rows(tx: Tx, model, *where):
    return (await tx.s.execute(select(model).where(model.workspace_id == tx.workspace_id, *where))).scalars().all()


async def _delete(tx: Tx, entity: str, row):
    if entity == "task":
        for kind, model in (("checklist", ChecklistItem), ("comment", Comment), ("history", History)):
            for child in await _rows(tx, model, model.task_id == row.id):
                await _delete(tx, kind, child)
        for child in await _rows(tx, Task, Task.parent_id == row.id):  # 子任务独立存在，升为顶层而不是跟着删
            await _write(tx, "task", child, {"parent_id": None})
    elif entity == "list":
        for task in await _rows(tx, Task, Task.list_id == row.id):
            await _write(tx, "task", task, {"list_id": None})
        await _drop_criteria(tx, "list_id", row.id)
    elif entity == "tag":
        for task in await _rows(tx, Task):
            if row.id in task.tag_ids:
                await _write(tx, "task", task, {"tag_ids": [t for t in task.tag_ids if t != row.id]})
        await _drop_criteria(tx, "tag_id", row.id)
    await tx.s.delete(row)
    await tx.s.flush()
    tx.touched[entity, row.id] = None


async def _drop_criteria(tx: Tx, key: str, id: str):
    """过滤器指向已删除的清单或标签时一并删除。放宽条件会悄悄改变结果范围。"""
    for f in await _rows(tx, Filter):
        if f.criteria.get(key) == id:
            await _delete(tx, "filter", f)


async def _check_tree(tx: Tx, id: str):
    task = tx.touched.get(("task", id))
    if task is None:
        return
    above, node = 1, task
    while node.parent_id:
        if node.parent_id == id or above > MAX_DEPTH:
            code = ("cycle", "不能把任务移到它自己的下级") if node.parent_id == id else ("depth", "子任务最多五级")
            raise OpError("rejected", code=code[0], message=code[1])
        node = await tx.get("task", node.parent_id)
        above += 1
    below, level = 0, [id]
    while level:
        rows = await tx.s.execute(select(Task.id).where(Task.workspace_id == tx.workspace_id, Task.parent_id.in_(level)))
        level = list(rows.scalars())
        below += bool(level)
        if above + below > MAX_DEPTH:
            raise OpError("rejected", code="depth", message="子任务最多五级")
