"""14 个工具。写工具一律在 write_lock 内读取、校验并经 apply 提交，自动进入增量并唤醒其他设备。

别人的清单、标签和任务按不存在处理。标题与描述只作为数据返回。
"""
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, uuid4, uuid5
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import String, cast, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.site import TOOLS_WRITE
from ..core.util import canonical, digest
from ..models import ChecklistItem, Receipt, Tag, Task, TaskList, Workspace
from ..sync.schema import SCHEDULE, Clock, Day, Id, Name, Operation, Repeat
from ..sync.service import Tx, apply, shifted_end, to_dict, write_lock
from ..tasks import rules
from ..tasks.rules import refuse


@dataclass(frozen=True)
class Context:
    db: object
    hub: object
    workspace: Workspace

    def write(self):
        return write_lock(self.db, self.hub, self.workspace.id)


@dataclass(frozen=True)
class Tool:
    name: str
    title: str
    description: str
    args: type[BaseModel]
    run: Callable[[Context, BaseModel], Awaitable[dict]]

    def spec(self) -> dict:
        schema = self.args.model_json_schema()
        schema.pop("title")
        for prop in schema.get("properties", {}).values():
            prop.pop("title", None)
            if prop.get("default", 0) is None:  # 默认的 None 表示「未传」，不能让模型以为可以填 null
                del prop["default"]
        write = self.name in TOOLS_WRITE
        return {"name": self.name, "title": self.title, "description": self.description, "inputSchema": schema,
                "annotations": {"readOnlyHint": not write, "destructiveHint": self.name == "trash_task", "openWorldHint": False}}


TOOLS: dict[str, Tool] = {}


def tool(title: str, description: str):
    def add(run):
        TOOLS[run.__name__] = Tool(run.__name__, title, description, run.__annotations__["a"], run)
        return run
    return add


class Args(BaseModel):
    model_config = ConfigDict(extra="forbid")


# 以下类型的默认值 None 只表示未传。显式传 null 会被拒绝，除非类型本身含 None。
Priority = Annotated[int, Field(ge=0, le=3, strict=True, description="0 无，1 低，2 中，3 高")]
Title = Annotated[str, Field(max_length=500)]
Text = Annotated[str, Field(max_length=50_000)]
ListId = Annotated[Id | None, Field(description="清单 ID，null 为收集箱")]
DueDate = Annotated[Day | None, Field(description="YYYY-MM-DD，工作区时区的自然日，null 为无日期")]
EndDate = Annotated[Day | None, Field(description="跨日任务的结束日期，YYYY-MM-DD，含末日，必须晚于开始日期。null 表示同日")]
Start = Annotated[Clock | None, Field(description="HH:MM，需要同时有日期")]
End = Annotated[Clock | None, Field(description="HH:MM，跨日时段必填，同日需晚于开始时刻")]
RemindBefore = Annotated[int | None, Field(ge=0, le=10_080, strict=True, description="提前多少分钟提醒，用于有开始时刻的任务")]
RemindTime = Annotated[Clock | None, Field(description="HH:MM，用于没有时刻的全天任务")]


# —— 读取 ——


def brief(t: Task) -> dict:
    keys = ("id", "title", "status", "priority", "due_date", "end_date", "start_time", "end_time", "repeat", "list_id", "parent_id",
            "tag_ids", "is_example")
    return {k: getattr(t, k) for k in keys} | {"trashed": bool(t.deleted_at)}


async def _own(s: AsyncSession, ws_id: str, model, id: str, label: str):
    return await s.get(model, (ws_id, id)) or refuse("missing", f"{label}不存在")


async def _page(s, where: list, limit: int, offset: int) -> dict:
    total = (await s.execute(select(func.count()).select_from(Task).where(*where))).scalar_one()
    rows = (await s.execute(
        select(Task).where(*where).order_by(Task.due_date.is_(None), Task.due_date, Task.start_time.is_(None), Task.start_time,
                                            Task.priority.desc(), Task.sort_order, Task.id).limit(limit).offset(offset)
    )).scalars()
    return {"tasks": [brief(t) for t in rows], "total": total}


class NoArgs(Args):
    pass


@tool("查看清单与标签", "获取全部清单、标签，以及工作区时区的当前日期和时刻。初次接入时只调用它，并只报告清单数量。")
async def list_task_lists(c: Context, a: NoArgs) -> dict:
    async with c.db.read() as s:
        async def rows(model):
            found = await s.execute(select(model).where(model.workspace_id == c.workspace.id).order_by(model.sort_order, model.created_at))
            return found.scalars().all()
        lists, tags = await rows(TaskList), await rows(Tag)
    now = datetime.now(ZoneInfo(c.workspace.timezone))
    return {"lists": [{"id": x.id, "name": x.name, "icon": x.icon} for x in lists], "tags": [{"id": x.id, "name": x.name} for x in tags],
            "timezone": c.workspace.timezone, "today": now.date().isoformat(), "time": now.strftime("%H:%M")}


class Paged(Args):
    limit: int = Field(default=100, ge=1, le=200)
    offset: int = Field(default=0, ge=0)


class ListTasks(Paged):
    status: Literal["todo", "done", "abandoned", "all", "trashed"] = Field(default="todo", description="all 不含垃圾桶，trashed 只看垃圾桶")
    list_id: Id | Literal["inbox"] = Field(default=None, description="清单 ID，inbox 为收集箱")
    tag_id: Id = None
    priority: Priority = None
    due_from: Day = Field(default=None, description="任务结束日不早于，YYYY-MM-DD")
    due_to: Day = Field(default=None, description="任务开始日不晚于，YYYY-MM-DD")
    include_examples: bool = Field(default=False, description="是否包含示例任务")


@tool("查找任务", "按清单、日期、优先级、标签或状态查找任务。默认只看未完成并略过示例。total 大于返回条数时用 offset 翻页。")
async def list_tasks(c: Context, a: ListTasks) -> dict:
    where = [Task.workspace_id == c.workspace.id]
    where.append(Task.deleted_at.is_not(None) if a.status == "trashed" else Task.deleted_at.is_(None))
    if a.status in ("todo", "done", "abandoned"):
        where.append(Task.status == a.status)
    if not a.include_examples:
        where.append(Task.is_example.is_(False))
    if a.priority is not None:
        where.append(Task.priority == a.priority)
    if a.due_from:
        where.append(func.coalesce(Task.end_date, Task.due_date) >= a.due_from)
    if a.due_to:
        where.append(Task.due_date <= a.due_to)
    async with c.db.read() as s:
        if a.list_id == "inbox":
            where.append(Task.list_id.is_(None))
        elif a.list_id:
            await _own(s, c.workspace.id, TaskList, a.list_id, "清单")
            where.append(Task.list_id == a.list_id)
        if a.tag_id:
            await _own(s, c.workspace.id, Tag, a.tag_id, "标签")
            where.append(cast(Task.tag_ids, String).contains(a.tag_id))
        return await _page(s, where, a.limit, a.offset)


class OneTask(Args):
    id: Id = Field(description="任务 ID")


@tool("查看任务详情", "读取一条任务的全部字段、检查事项和子任务 ID。")
async def get_task(c: Context, a: OneTask) -> dict:
    async with c.db.read() as s:
        t = await _own(s, c.workspace.id, Task, a.id, "任务")
        items = (await s.execute(select(ChecklistItem).where(ChecklistItem.workspace_id == t.workspace_id, ChecklistItem.task_id == t.id)
                                 .order_by(ChecklistItem.sort_order, ChecklistItem.created_at))).scalars().all()
        children = (await s.execute(select(Task.id).where(Task.workspace_id == t.workspace_id, Task.parent_id == t.id, Task.deleted_at.is_(None))
                                    .order_by(Task.sort_order, Task.id))).scalars().all()
    hidden = ("version", "sort_order", "repeat_anchor", "series_id", "prev_id")
    return {k: v for k, v in to_dict(t).items() if k not in hidden} | {
        "checklist": [{"id": i.id, "title": i.title, "is_done": i.is_done} for i in items], "subtask_ids": children}


class CalendarTasks(Paged):
    date_from: Day = Field(description="起始日期，YYYY-MM-DD，含当天")
    date_to: Day = Field(description="结束日期，YYYY-MM-DD，含当天")


@tool("查看日程", "按日期区间取日程，含已完成，不含垃圾桶。")
async def calendar_tasks(c: Context, a: CalendarTasks) -> dict:
    if a.date_to < a.date_from:
        refuse("range", "结束日期不能早于起始日期")
    where = [Task.workspace_id == c.workspace.id, Task.deleted_at.is_(None),
             Task.due_date <= a.date_to, func.coalesce(Task.end_date, Task.due_date) >= a.date_from]
    async with c.db.read() as s:
        return await _page(s, where, a.limit, a.offset)


@tool("统计任务", "按状态统计任务数量，不含示例和垃圾桶。")
async def task_stats(c: Context, a: NoArgs) -> dict:
    async with c.db.read() as s:
        rows = await s.execute(select(Task.status, func.count()).where(
            Task.workspace_id == c.workspace.id, Task.deleted_at.is_(None), Task.is_example.is_(False)).group_by(Task.status))
        counts = {"todo": 0, "done": 0, "abandoned": 0} | dict(rows.all())
    return counts | {"total": sum(counts.values())}


# —— 写入 ——


async def _commit(tx: Tx, mutations: list, operation_id: str | None = None):
    if mutations:
        await apply(tx, Operation(operation_id=operation_id or str(uuid4()), mutations=mutations))


async def _active(tx: Tx, id: str) -> Task:
    t = await _own(tx.s, tx.workspace_id, Task, id, "任务")
    return refuse("trashed", "任务在垃圾桶中，请先恢复") if t.deleted_at else t


async def _check_refs(tx: Tx, patch: dict):
    """apply 会悄悄丢掉失效的引用，这里先拒绝，避免模型以为已归入指定清单。"""
    if patch.get("list_id"):
        await _own(tx.s, tx.workspace_id, TaskList, patch["list_id"], "清单")
    if patch.get("parent_id"):
        await _active(tx, patch["parent_id"])
    for id in patch.get("tag_ids") or []:
        await _own(tx.s, tx.workspace_id, Tag, id, "标签")


def _check_kept(patch: dict, mutations: list):
    """日期清空或时刻变化会连带清掉提醒和重复。明确要求设置的值不能无声丢失。"""
    saved = mutations[0].changes
    lost = [k for k in SCHEDULE if patch.get(k) is not None and saved.get(k) != patch[k]]
    if lost:
        refuse("range", f"{'、'.join(lost)} 与当前日期或时刻不匹配。重复和全天提醒需要日期，提前提醒需要开始时刻")


class CreateTask(Args):
    title: Title
    description: Text = ""
    list_id: ListId = None
    parent_id: Id | None = Field(default=None, description="上级任务 ID，仅创建子任务时传")
    priority: Priority = 0
    due_date: DueDate = None
    end_date: EndDate = None
    start_time: Start = None
    end_time: End = None
    remind_before: RemindBefore = None
    remind_time: RemindTime = None
    repeat: Repeat | None = None
    tag_ids: list[Id] = Field(default_factory=list, max_length=100)
    checklist: list[Title] = Field(default_factory=list, max_length=100, description="检查事项标题")
    request_id: Annotated[str, Field(min_length=1, max_length=100)] | None = Field(
        default=None, description="本次创建的唯一编号。结果不明需要重试时沿用同一个编号，不会重复创建")


@tool("新建任务", "创建一条任务。用户没有明确给出日期时不要填写日期。")
async def create_task(c: Context, a: CreateTask) -> dict:
    draft = a.model_dump(exclude={"request_id"})
    # 旧客户端在升级后重试同一条创建请求，编号和内容摘要应保持不变。
    if draft["end_date"] is None:
        del draft["end_date"]
    op_id = str(uuid5(NAMESPACE_URL, f"tempolist:{c.workspace.id}:{a.request_id}") if a.request_id else uuid4())
    # 任务 ID 含内容摘要：回执已存在但按此 ID 找不到任务，说明编号被用在了另一份内容上。
    id = str(uuid5(NAMESPACE_URL, op_id + digest(canonical(draft))))
    async with c.write() as tx:
        if await tx.s.get(Receipt, (tx.workspace_id, op_id)):
            task = await tx.get("task", id) or refuse("request_reused", "这个请求编号已用于另一次创建。确需新建时请换一个编号")
            return {"task": brief(task), "created": False}
        await _check_refs(tx, draft)
        mutations = await rules.create_task(tx, draft, c.workspace.timezone, id)
        _check_kept(draft, mutations)
        await _commit(tx, mutations, op_id)
        return {"task": brief(await tx.get("task", id)), "created": True}


class UpdateTask(OneTask):
    title: Title = None
    description: Text = None
    list_id: ListId = None
    parent_id: Id | None = Field(default=None, description="上级任务 ID，null 为顶层")
    priority: Priority = None
    due_date: DueDate = None
    end_date: EndDate = None
    start_time: Start = None
    end_time: End = None
    remind_before: RemindBefore = None
    remind_time: RemindTime = None
    repeat: Repeat | None = None
    tag_ids: list[Id] = Field(default=None, max_length=100, description="替换后的全部标签 ID")


def _fit(t: Task, patch: dict) -> dict:
    """只给出日期或开始时刻时带上其余时刻：清空日期即清空时段，移动开始时保持时长。"""
    if "due_date" in patch and patch["due_date"] is None:
        return {"start_time": None, "end_time": None, "end_date": None} | patch
    if t.end_time and "start_time" in patch and "end_time" not in patch:
        start = patch["start_time"]
        if start is None:
            return patch | {"end_time": None}
        minutes = [int(x[:2]) * 60 + int(x[3:]) for x in (start, t.start_time, t.end_time)]
        shifted = minutes[0] + minutes[2] - minutes[1]
        if t.end_date and "end_date" not in patch:
            offset, end = divmod(shifted, 24 * 60)
            return patch | {"end_date": shifted_end(t, patch.get("due_date", t.due_date), offset),
                            "end_time": f"{end // 60:02d}:{end % 60:02d}"}
        if patch.get("end_date"):
            return patch
        end = min(shifted, 23 * 60 + 59)  # 同日任务沿用原有的截断规则。
        return patch | {"end_time": f"{end // 60:02d}:{end % 60:02d}" if end > minutes[0] else None}
    return patch


@tool("修改任务", "只修改传入的字段，其余保持不变。只改开始时刻时结束时刻随之平移。完成、重开和删除请用专门的工具。")
async def update_task(c: Context, a: UpdateTask) -> dict:
    patch = a.model_dump(exclude_unset=True, exclude={"id"})
    if not patch:
        refuse("empty", "没有要修改的字段")
    async with c.write() as tx:
        t = await _active(tx, a.id)
        await _check_refs(tx, patch)
        mutations = await rules.update_task(tx, a.id, _fit(t, patch))
        _check_kept(patch, mutations)
        await _commit(tx, mutations)
        return {"task": brief(t)}


class BatchUpdate(Args):
    ids: list[Id] = Field(min_length=1, max_length=30, description="任务 ID，最多 30 项")
    due_date: DueDate = None
    list_id: ListId = None
    priority: Priority = None


@tool("批量调整", "把最多 30 条任务改为同一日期、清单或优先级。任何一条不符合条件时全部不生效。")
async def batch_update(c: Context, a: BatchUpdate) -> dict:
    patch = a.model_dump(exclude_unset=True, exclude={"ids"})
    if not patch:
        refuse("empty", "没有要修改的字段")
    async with c.write() as tx:
        await _check_refs(tx, patch)
        tasks = [await _active(tx, id) for id in dict.fromkeys(a.ids)]
        await _commit(tx, [m for t in tasks for m in await rules.update_task(tx, t.id, _fit(t, patch))])
        return {"tasks": [brief(t) for t in tasks]}


@tool("完成任务", "完成一条任务。重复任务会生成下一次，重复调用不会多生成。")
async def complete_task(c: Context, a: OneTask) -> dict:
    async with c.write() as tx:
        t = await _active(tx, a.id)
        await _commit(tx, await rules.complete_task(tx, a.id))
        following = await tx.get("task", rules.successor_id(a.id))
        return {"task": brief(t), "next_task": brief(following) if following else None}


@tool("重开任务", "重开已完成或已放弃的任务。下一次重复若未改动会一并收回，已编辑过则保留。")
async def reopen_task(c: Context, a: OneTask) -> dict:
    async with c.write() as tx:
        t = await _active(tx, a.id)
        await _commit(tx, await rules.reopen_task(tx, a.id))
        return {"task": brief(t)}


class TrashTask(OneTask):
    title: str = Field(description="任务当前的完整标题，用于核对目标")


@tool("移入垃圾桶", "仅在用户明确要求删除时调用。先读取任务，再传入 ID 和一字不差的标题。")
async def trash_task(c: Context, a: TrashTask) -> dict:
    async with c.write() as tx:
        t = await _own(tx.s, tx.workspace_id, Task, a.id, "任务")
        if t.title != a.title:
            refuse("title_mismatch", "标题与任务当前标题不一致，请重新读取任务并向用户确认")
        await _commit(tx, await rules.trash_task(tx, a.id))
        return {"task": brief(t)}


@tool("从垃圾桶恢复", "恢复垃圾桶中的一条任务，原有状态不变。")
async def restore_task(c: Context, a: OneTask) -> dict:
    async with c.write() as tx:
        t = await _own(tx.s, tx.workspace_id, Task, a.id, "任务")
        await _commit(tx, await rules.restore_task(tx, a.id))
        return {"task": brief(t)}


async def _save_named(tx: Tx, entity: str, model, row, name: str) -> dict:
    """新建或改名。新建时已有同名的直接返回，重试不会多出一份。"""
    same = (await tx.s.execute(select(model).where(model.workspace_id == tx.workspace_id, model.name == name))).scalars().first()
    created = not (row or same)
    if created:
        last = (await tx.s.execute(select(func.max(model.sort_order)).where(model.workspace_id == tx.workspace_id))).scalar()
        m = rules.create(entity, {"name": name, "sort_order": 0 if last is None else last + 1})
        await _commit(tx, [m])
        row = await tx.get(entity, m.id)
    elif row and row.name != name:
        await _commit(tx, [rules.update(entity, row, {"name": name})])
    row = row or same
    return {entity: {"id": row.id, "name": row.name}, "created": created}


class SaveList(Args):
    name: Name
    id: Id = Field(default=None, description="要改名的清单 ID，新建时不传")


@tool("保存清单", "新建清单，或传入现有清单 ID 修改名称。清单中的任务不受影响。")
async def save_list(c: Context, a: SaveList) -> dict:
    async with c.write() as tx:
        row = await _own(tx.s, tx.workspace_id, TaskList, a.id, "清单") if a.id else None
        return await _save_named(tx, "list", TaskList, row, a.name)


class SaveTag(Args):
    name: Name
    old_name: str = Field(default=None, description="要改名的标签的现有名称，新建时不传")


@tool("保存标签", "新建标签，或用 old_name 指定现有标签并改名。带有该标签的任务不受影响。")
async def save_tag(c: Context, a: SaveTag) -> dict:
    async with c.write() as tx:
        row = None
        if a.old_name is not None:
            named = {n: (await tx.s.execute(select(Tag).where(Tag.workspace_id == tx.workspace_id, Tag.name == n))).scalars().all()
                     for n in (a.old_name, a.name)}
            if len(named[a.old_name]) != 1:
                refuse("missing" if not named[a.old_name] else "ambiguous", "标签不存在" if not named[a.old_name] else "有多个同名标签，请先在界面中区分")
            if a.name != a.old_name and named[a.name]:
                refuse("exists", "已有同名标签")
            row = named[a.old_name][0]
        return await _save_named(tx, "tag", Tag, row, a.name)
