"""同步实体的字段契约与合并规则。TypeScript 对应 packages/domain/src/types.ts，两边一起改。"""
import re
from datetime import date
from typing import Annotated, Literal
from uuid import UUID
from zoneinfo import available_timezones

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StrictBool, StringConstraints, model_validator

from .. import models

ZONES = available_timezones()


def _id(v: str) -> str:
    return str(UUID(v))


def _day(v: str) -> str:
    if date.fromisoformat(v).isoformat() != v:
        raise ValueError("日期格式应为 YYYY-MM-DD")
    return v


def _zone(v: str) -> str:
    if v not in ZONES:
        raise ValueError("未知时区")
    return v


Id = Annotated[str, AfterValidator(_id)]
Day = Annotated[str, AfterValidator(_day)]
Clock = Annotated[str, StringConstraints(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")]
Moment = Annotated[str, StringConstraints(pattern=r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")]
Color = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Repeat = Literal["daily", "weekdays", "weekly", "monthly", "yearly"]


class _Data(BaseModel):
    model_config = ConfigDict(extra="forbid")
    created_at: Moment
    updated_at: Moment


IMAGE_LIMIT = 20_000_000


class ImageRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[0-9a-f]{64}$")
    size: int = Field(strict=True, ge=1, le=IMAGE_LIMIT)
    type: Literal["image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif"]


def range_error(due: str | None, end: str | None, start_time: str | None, end_time: str | None) -> str | None:
    if end and (not due or end <= due):
        return "跨日任务的结束日期应晚于开始日期"
    if start_time and not due:
        return "有时刻的任务需要日期"
    if end and start_time and not end_time:
        return "跨日时段需要结束时间"
    if end_time and (not start_time or (not end and end_time <= start_time)):
        return "结束时间应晚于开始时间"
    return None


class TaskData(_Data):
    list_id: Id | None = None
    parent_id: Id | None = None
    title: Annotated[str, StringConstraints(max_length=500, pattern=re.compile(r"\S"))]
    description: str = Field(default="", max_length=50_000)
    images: list[ImageRef] = Field(default_factory=list, max_length=30)
    status: Literal["todo", "done", "abandoned"] = "todo"
    priority: int = Field(default=0, ge=0, le=3, strict=True)
    progress: int = Field(default=0, ge=0, le=100, strict=True)
    is_pinned: StrictBool = False
    is_example: StrictBool = False
    due_date: Day | None = None
    end_date: Day | None = None
    start_time: Clock | None = None
    end_time: Clock | None = None
    timezone: Annotated[str, AfterValidator(_zone)] = "Asia/Shanghai"
    remind_before: int | None = Field(default=None, ge=0, le=10_080, strict=True)
    remind_time: Clock | None = None
    repeat: Repeat | None = None
    repeat_anchor: Day | None = None
    series_id: Id | None = None
    prev_id: Id | None = None
    reschedule_count: int = Field(default=0, ge=0, strict=True)
    tag_ids: list[Id] = Field(default_factory=list, max_length=100)
    sort_order: int = Field(default=0, strict=True, ge=-(2**31), lt=2**31)
    completed_at: Moment | None = None
    deleted_at: Moment | None = None

    @model_validator(mode="after")
    def check_images(self):
        if sum(image.size for image in self.images) > 200_000_000:
            raise ValueError("每项任务的图片合计不能超过 200 MB")
        return self

    @model_validator(mode="after")
    def check_schedule(self):
        if reason := range_error(self.due_date, self.end_date, self.start_time, self.end_time):
            raise ValueError(reason)
        if self.remind_before is not None and not self.start_time:
            raise ValueError("提前提醒需要开始时刻")
        if self.remind_time and (not self.due_date or self.start_time):
            raise ValueError("指定提醒时刻仅用于全天任务")
        if self.repeat and not self.due_date:
            raise ValueError("重复任务需要日期")
        return self


class ListData(_Data):
    name: Name
    icon: str = Field(default="", max_length=16)
    color: Color = "#6589ee"
    sort_order: int = 0


class TagData(_Data):
    name: Name
    color: Color = "#6589ee"
    sort_order: int = 0


class Criteria(BaseModel):
    model_config = ConfigDict(extra="forbid")
    list_id: Id | Literal["inbox"] | None = None
    tag_id: Id | None = None
    priority: int | None = Field(default=None, ge=0, le=3)
    date: Literal["today", "tomorrow"] | None = None


class FilterData(_Data):
    name: Name
    criteria: Criteria
    sort_order: int = 0


class ChecklistData(_Data):
    task_id: Id
    title: Annotated[str, StringConstraints(max_length=500)]
    is_done: StrictBool = False
    sort_order: int = 0


class CommentData(_Data):
    task_id: Id
    body: str = Field(min_length=1, max_length=20_000)


class HistoryData(_Data):
    task_id: Id
    action: Annotated[str, StringConstraints(pattern=r"^[a-z_]{1,20}$")]
    detail: dict = Field(default_factory=dict)


ENTITIES: dict[str, tuple[type, type[_Data]]] = {
    "list": (models.TaskList, ListData),
    "tag": (models.Tag, TagData),
    "filter": (models.Filter, FilterData),
    "task": (models.Task, TaskData),
    "checklist": (models.ChecklistItem, ChecklistData),
    "comment": (models.Comment, CommentData),
    "history": (models.History, HistoryData),
}
EntityType = Literal["list", "tag", "filter", "task", "checklist", "comment", "history"]

# 排期字段整组比较，避免把两端的日期和时刻拼成谁也没选过的排期。
SCHEDULE = ("due_date", "end_date", "start_time", "end_time", "timezone", "remind_before", "remind_time", "repeat", "repeat_anchor")
# 这些字段由其他字段派生或只影响排序，直接取后到的值，不触发冲突。
SOFT = {"updated_at", "completed_at", "progress", "sort_order", "reschedule_count", "series_id", "prev_id"}


class Mutation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    entity: EntityType
    id: Id
    action: Literal["create", "update", "delete"]
    base_version: int = Field(default=0, ge=0)
    changes: dict = Field(default_factory=dict)
    base: dict = Field(default_factory=dict)
    if_absent: bool = False  # create：已存在则跳过
    if_untouched: bool = False  # delete：仅当自动生成的后继从未改动时才删，否则跳过


class Operation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation_id: Id
    mutations: list[Mutation] = Field(min_length=1, max_length=2000)


class Change(BaseModel):
    entity: EntityType
    id: str
    deleted: bool
    data: dict | None


class Conflict(BaseModel):
    entity: EntityType
    id: str
    reason: Literal["field", "deleted", "missing", "exists"]
    fields: list[str] = []
    current: dict | None = None


class OpResult(BaseModel):
    operation_id: str
    status: Literal["applied", "duplicate", "conflict", "rejected"]
    seq: int | None = None
    changes: list[Change] = []
    conflicts: list[Conflict] = []
    error: dict | None = None
