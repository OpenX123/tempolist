"""账号导入。上传内容先进暂存区，提交时在工作区写锁内按目标现状重新合并，一个事务写成一个增量批次。"""
from pydantic import ValidationError
from sqlalchemy import delete, select, update

from ..core.security import fail
from ..core.util import now_iso
from ..models import ImportChunk, ImportItem, ImportJob
from ..sync.schema import ENTITIES
from ..sync.service import _commit, _write, to_dict, write_lock
from . import merge
from .merge import Key

ABANDONED_DAYS = 7


async def create_job(db, *, job_id: str, workspace_id: str, source_id: str, manifest: dict) -> ImportJob:
    if manifest["format_version"] != merge.FORMAT_VERSION:
        fail(422, "unsupported_version", f"不支持的数据格式版本 {manifest['format_version']}")
    async with db.write() as s:
        job = await s.get(ImportJob, job_id)
        if job:
            if job.workspace_id != workspace_id:
                fail(409, "id_taken", "导入编号已被占用")
            return job
        # 同一来源重新开始，或放置过久的半成品，不再保留暂存内容。
        stale = (await s.execute(select(ImportJob.id).where(
            ImportJob.workspace_id == workspace_id, ImportJob.status == "staging",
            (ImportJob.source_id == source_id) | (ImportJob.updated_at < now_iso(days=-ABANDONED_DAYS))))).scalars().all()
        await _discard(s, stale)
        job = ImportJob(id=job_id, workspace_id=workspace_id, source_id=source_id, status="staging", manifest=manifest,
                        created_at=now_iso(), updated_at=now_iso())
        s.add(job)
    return job


async def _discard(s, ids):
    await s.execute(update(ImportJob).where(ImportJob.id.in_(ids)).values(status="cancelled", updated_at=now_iso()))
    await s.execute(delete(ImportChunk).where(ImportChunk.job_id.in_(ids)))


async def _job(s, job_id: str, workspace_id: str, lock=False) -> ImportJob:
    job = await s.get(ImportJob, job_id, with_for_update=lock or None)
    if not job or job.workspace_id != workspace_id:
        fail(404, "not_found", "没有这次导入")
    return job


async def put_chunk(db, job_id: str, workspace_id: str, n: int, items: list):
    """同一编号重发即覆盖。后到的分块按 ID 覆盖先前内容，data 为空表示源端已删除。"""
    stored = []
    for i in items:
        data = None
        if i.data is not None:
            try:
                data = merge.clean(i.entity, i.data)
            except ValidationError as e:
                name = str(i.data.get("title") or i.data.get("name") or i.id)[:40]
                fail(422, "invalid", f"「{name}」的 {'.'.join(map(str, e.errors()[0]['loc']))} 内容无效，无法导入")
        stored.append({"entity": i.entity, "id": i.id, "data": data, "digest": data and merge.item_digest(data)})
    async with db.write() as s:
        job = await _job(s, job_id, workspace_id, lock=True)
        if job.status != "staging":
            fail(409, "closed", "这次导入已结束")
        await s.merge(ImportChunk(job_id=job_id, n=n, data=stored))
        job.updated_at = now_iso()


async def _staged(s, job_id: str) -> tuple[dict[Key, dict], dict[Key, str]]:
    items, digests = {}, {}
    for chunk in (await s.execute(select(ImportChunk.data).where(ImportChunk.job_id == job_id).order_by(ImportChunk.n))).scalars():
        for i in chunk:
            key = i["entity"], i["id"]
            items.pop(key, None)
            digests.pop(key, None)
            if i["data"] is not None:
                items[key], digests[key] = i["data"], i["digest"]
                if key[0] == "task":
                    # 升级前已暂存的分块，空图片和同日排期按旧摘要兼容处理。
                    items[key].setdefault("images", [])
                    items[key].setdefault("end_date", None)
    # 按实体类型排好，增量批次里清单、标签先于引用它们的任务。
    order = list(ENTITIES)
    return dict(sorted(items.items(), key=lambda kv: order.index(kv[0][0]))), digests


async def status(db, job_id: str, workspace_id: str) -> dict:
    async with db.read() as s:
        job = await _job(s, job_id, workspace_id)
        chunks = (await s.execute(select(ImportChunk.n).where(ImportChunk.job_id == job_id).order_by(ImportChunk.n))).scalars().all()
        _, digests = await _staged(s, job_id)
    return {"id": job.id, "source_id": job.source_id, "status": job.status, "manifest": job.manifest, "chunks": chunks,
            "staged": {f"{e}:{id}": d for (e, id), d in digests.items()}, "report": job.report}


async def cancel(db, job_id: str, workspace_id: str):
    async with db.write() as s:
        job = await _job(s, job_id, workspace_id, lock=True)
        if job.status == "committed":
            fail(409, "closed", "这次导入已经完成，不能取消")
        await _discard(s, [job_id])


async def _target(s, workspace_id: str) -> dict[Key, object]:
    return {(entity, row.id): row for entity, (model, _) in ENTITIES.items()
            for row in (await s.execute(select(model).where(model.workspace_id == workspace_id))).scalars()}


async def _seen(s, workspace_id: str) -> dict[Key, ImportItem]:
    rows = (await s.execute(select(ImportItem).where(ImportItem.workspace_id == workspace_id))).scalars()
    return {(r.entity, r.entity_id): r for r in rows}


async def _plan(s, job: ImportJob, choices: dict[Key, tuple[str, int]], digest: str | None = None):
    incoming, digests = await _staged(s, job.id)
    if digest and merge.total(digests) != digest:
        fail(409, "incomplete", "已收到的内容与来源不一致，请继续上传")
    if not incoming:
        fail(422, "empty", "没有可迁移的内容")
    if problem := merge.check(incoming):
        fail(422, *problem)
    rows, seen = await _target(s, job.workspace_id), await _seen(s, job.workspace_id)
    target = {k: to_dict(r) for k, r in rows.items()}
    # 选择时看到的版本已经变了，就不算作对现状的选择。
    valid = {k: take for k, (take, version) in choices.items() if k in target and target[k]["version"] == version}
    plan = merge.plan(target, {k: r.digest for k, r in seen.items()}, incoming, valid)
    return incoming, digests, rows, target, seen, plan


def _summary(incoming, plan: merge.Plan, target) -> dict:
    actions = {e: dict.fromkeys(("create", "same", "conflict", "replace", "keep"), 0) for e in ENTITIES}
    for (entity, _), action in plan.actions.items():
        actions[entity][action] += 1
    return {
        "counts": {e: sum(k[0] == e for k in incoming) for e in ENTITIES},
        "actions": actions,
        "tasks": merge.task_states(incoming),
        "target_tasks": merge.task_states(target),
        "renames": [{"entity": e, "id": id, "from": incoming[e, id]["name"], "to": name} for (e, id), name in plan.renames.items()],
    }


async def preview(db, job_id: str, workspace_id: str) -> dict:
    async with db.read() as s:
        job = await _job(s, job_id, workspace_id)
        if job.status != "staging":
            fail(409, "closed", "这次导入已结束")
        incoming, _, _, target, _, plan = await _plan(s, job, {})
    return _summary(incoming, plan, target) | {"conflicts": [
        {"entity": e, "id": id, "fields": fields, "incoming": incoming[e, id], "current": target[e, id]}
        for (e, id), fields in plan.fields.items()]}


async def commit(db, hub, job_id: str, workspace_id: str, digest: str, choices: dict[Key, tuple[str, int]]) -> dict:
    async with write_lock(db, hub, workspace_id) as tx:
        s = tx.s
        job = await _job(s, job_id, workspace_id, lock=True)
        if job.status == "committed":
            return job.report
        if job.status != "staging":
            fail(409, "closed", "这次导入已取消")
        incoming, digests, rows, target, seen, plan = await _plan(s, job, choices, digest)
        if plan.fields:
            fail(409, "conflicts", f"还有 {len(plan.fields)} 处冲突需要选择")

        for key, data in incoming.items():
            entity, id = key
            action = plan.actions[key]
            if key in plan.renames:
                data = data | {"name": plan.renames[key]}
            if action == "create":
                row = ENTITIES[entity][0](workspace_id=workspace_id, id=id, version=1, seq=tx.seq, **data)
                s.add(row)
                tx.touched[key] = row
            elif action == "replace":
                await _write(tx, entity, rows[key], data)
            if key in seen:
                seen[key].digest = digests[key]
            else:
                s.add(ImportItem(workspace_id=workspace_id, entity=entity, entity_id=id, digest=digests[key]))
        changes = await _commit(tx)

        stored = await _read_back(s, workspace_id)
        parents = {id: d["parent_id"] for (e, id), d in stored.items() if e == "task"}
        if problem := merge.check_tree(parents):
            fail(422, problem[0], f"合并后{problem[1]}，请调整冲突项的选择")
        written = {}
        for key, action in plan.actions.items():
            if action in ("create", "replace"):
                data = {k: v for k, v in stored[key].items() if k not in ("id", "version")}
                written[key] = merge.item_digest(data | ({"name": incoming[key]["name"]} if key in plan.renames else {}))
            else:
                written[key] = digests[key]
        summary = _summary(incoming, plan, stored)
        for counts in summary["actions"].values():
            del counts["conflict"]
        job.report = summary | {
            "job_id": job_id, "workspace_id": workspace_id, "seq": tx.seq if changes else tx.seq - 1, "committed_at": now_iso(),
            "digest": merge.total(written),  # 由写入后读回的内容算出，供源端核对
        }
        job.status, job.updated_at = "committed", now_iso()
        await s.execute(delete(ImportChunk).where(ImportChunk.job_id == job_id))
        return job.report


async def _read_back(s, workspace_id: str) -> dict[Key, dict]:
    s.expire_all()
    return {k: to_dict(r) for k, r in (await _target(s, workspace_id)).items()}
