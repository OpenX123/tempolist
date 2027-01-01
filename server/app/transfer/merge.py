"""个人数据合并规则，纯函数。TypeScript 对应 packages/workspace/src/transfer/merge.ts，样本见 tests/contract/transfer.json。"""
from dataclasses import dataclass, field

from ..core.util import canonical, digest
from ..sync.schema import ENTITIES
from ..sync.service import MAX_DEPTH

FORMAT_VERSION = 1
SUFFIX = "（本地）"
NAME_MAX = 100
# 排序和更新时间不是用户内容，单独不同时保留目标现值，不要求选择。
QUIET = {"updated_at", "sort_order"}

Key = tuple[str, str]  # 实体类型、ID


def clean(entity: str, data: dict) -> dict:
    """按同步契约校验并规范化。多余字段一律拒绝，凭据和授权因此无法夹带进来。"""
    out = ENTITIES[entity][1].model_validate(data).model_dump(mode="json")
    if "tag_ids" in out:
        out["tag_ids"] = sorted(set(out["tag_ids"]))
    return out


def item_digest(data: dict) -> str:
    # v1 个人备份缺少的可选字段与空值等价。非空图片和结束日期必须参与摘要。
    if data.get("images") == [] or ("end_date" in data and data["end_date"] is None):
        data = {k: v for k, v in data.items() if not ((k == "images" and v == []) or (k == "end_date" and v is None))}
    return digest(canonical(data))


def total(digests: dict[Key, str]) -> str:
    """整批内容的摘要，与先后和分块方式无关。两端各算一次即可核对数量和内容。"""
    return digest("\n".join(sorted(f"{e}:{id}:{d}" for (e, id), d in digests.items())))


@dataclass
class Plan:
    actions: dict[Key, str] = field(default_factory=dict)  # create | same | conflict | replace | keep
    renames: dict[Key, str] = field(default_factory=dict)
    fields: dict[Key, list[str]] = field(default_factory=dict)  # 冲突涉及的字段


def plan(target: dict[Key, dict], seen: dict[Key, str], incoming: dict[Key, dict], choices: dict[Key, str]) -> Plan:
    """seen 为各实体上次导入时的来源摘要，choices 为用户对冲突的选择（target 或 incoming）。"""
    out = Plan()
    owners: dict[tuple[str, str], set[str]] = {}
    for (entity, id), data in target.items():
        if entity in ("list", "tag"):
            owners.setdefault((entity, data["name"]), set()).add(id)
    taken = set(owners) | {(e, d["name"]) for (e, _), d in incoming.items() if e in ("list", "tag")}

    for key, data in incoming.items():
        entity, id = key
        current = target.get(key)
        if current is None:
            out.actions[key] = "create"
        else:
            quiet = QUIET | ({"name"} if entity in ("list", "tag") and seen.get(key) == item_digest(data) else set())
            differs = sorted(k for k in data if k not in quiet and data[k] != current[k])
            if not differs:
                out.actions[key] = "same"
            elif key not in choices:
                out.actions[key], out.fields[key] = "conflict", differs
            else:
                out.actions[key] = "replace" if choices[key] == "incoming" else "keep"
        if entity in ("list", "tag") and out.actions[key] in ("create", "replace") and owners.get((entity, data["name"]), {id}) != {id}:
            n = 1
            while True:
                tail = SUFFIX + (str(n) if n > 1 else "")
                name = data["name"][:NAME_MAX - len(tail)] + tail
                if (entity, name) not in taken:
                    break
                n += 1
            taken.add((entity, name))
            out.renames[key] = name
    return out


def check(items: dict[Key, dict]) -> tuple[str, str] | None:
    """整批数据自身的引用是否完整。返回第一处问题的代码和说明。"""
    for (entity, _), d in items.items():
        label = f"任务「{d['title']}」" if entity == "task" else {"filter": "过滤器", "checklist": "检查项", "comment": "评论"}.get(entity, "历史记录")
        if entity == "task":
            if d["parent_id"] and ("task", d["parent_id"]) not in items:
                return "broken_parent", f"{label}的父任务不在数据中"
            if any(("tag", t) not in items for t in d["tag_ids"]):
                return "broken_tag", f"{label}引用的标签不在数据中"
        where = d if entity == "task" else d.get("criteria", {})
        if where.get("list_id") not in (None, "inbox") and ("list", where["list_id"]) not in items:
            return "broken_list", f"{label}引用的清单不在数据中"
        if where.get("tag_id") and ("tag", where["tag_id"]) not in items:
            return "broken_tag", f"{label}引用的标签不在数据中"
        if "task_id" in d and ("task", d["task_id"]) not in items:
            return "broken_task", f"有{label}找不到所属任务"
    return check_tree({id: d["parent_id"] for (e, id), d in items.items() if e == "task"})


def check_tree(parents: dict[str, str | None]) -> tuple[str, str] | None:
    for id in parents:
        path, at = {id}, parents[id]
        while at and len(path) <= MAX_DEPTH:
            if at in path:
                return "cycle", "父子任务互相引用，形成了循环"
            path.add(at)
            at = parents.get(at)
        if len(path) > MAX_DEPTH:
            return "depth", "子任务超过五级"
    return None


def task_states(items: dict[Key, dict]) -> dict[str, int]:
    """任务总数含垃圾桶，按状态统计时先单列垃圾桶。"""
    out = dict.fromkeys(("total", "todo", "done", "abandoned", "trash"), 0)
    for (entity, _), d in items.items():
        if entity == "task":
            out["total"] += 1
            out["trash" if d["deleted_at"] else d["status"]] += 1
    return out
