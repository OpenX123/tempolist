"""账号导入与跨站授权。编号对应 docs/04-功能规范/04-迁移与备份.md。"""
import asyncio
import json
from base64 import urlsafe_b64encode
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from app.core.util import now_iso
from app.models import ImportChunk, ImportItem, TransferGrant
from app.sync.schema import ENTITIES
from app.transfer import merge

from .conftest import create, patch, pull, send

CONTRACT = json.loads((Path(__file__).resolve().parents[2] / "tests/contract/transfer.json").read_text())


# —— 跨端样本 ——


def full(n) -> str:
    return f"00000000-0000-4000-8000-{int(n):012d}"


def expand(value):
    if isinstance(value, str) and value[:1] == "@":
        return full(value[1:])
    if isinstance(value, list):
        return [expand(v) for v in value]
    return {k: expand(v) for k, v in value.items()} if isinstance(value, dict) else value


def sample(item) -> tuple[tuple[str, str], dict]:
    entity, n, data = item
    return (entity, full(n)), merge.clean(entity, CONTRACT["stamp"] | CONTRACT["defaults"][entity] | expand(data))


def long_key(key: str) -> tuple[str, str]:
    entity, n = key.split(":")
    return entity, full(n)


def test_contract_digest():
    items = dict(sample(c["item"]) for c in CONTRACT["digests"])
    assert [merge.item_digest(d) for d in items.values()] == [c["digest"] for c in CONTRACT["digests"]]
    assert merge.total({k: merge.item_digest(d) for k, d in items.items()}) == CONTRACT["digest_all"]


@pytest.mark.parametrize("case", CONTRACT["merge"], ids=lambda c: c["name"])
def test_contract_merge(case):
    seen = {k: merge.item_digest(d) for k, d in map(sample, case.get("seen", []))}
    choices = {long_key(k): v for k, v in case.get("choices", {}).items()}
    plan = merge.plan(dict(map(sample, case["target"])), seen, dict(map(sample, case["incoming"])), choices)
    assert plan.actions == {long_key(k): v for k, v in case["actions"].items()}
    assert plan.renames == {long_key(k): v for k, v in case["renames"].items()}
    assert plan.fields == {long_key(k): v for k, v in case.get("fields", {}).items()}


# 上传分块按 ID 覆盖，服务端不存在「同一 ID 两份」，该样本只用于读文件的一端。
@pytest.mark.parametrize("case", [c for c in CONTRACT["broken"] if c["code"] != "duplicate"], ids=lambda c: c["name"])
def test_contract_broken(case):
    problem = merge.check(dict(map(sample, case["items"])))
    assert (problem and problem[0]) == case["code"]


# —— 样本与流程 ——


def item(entity, id=None, **data):
    stamp = CONTRACT["stamp"]
    return {"entity": entity, "id": id or str(uuid4()), "data": stamp | CONTRACT["defaults"][entity] | data}


def source_20():
    """12 未完成、4 已完成、2 已放弃、2 垃圾桶（其一删除前已完成），父子项和重复实例都计入 20。"""
    work, tag = item("list", name="工作"), item("tag", name="产品")
    tasks = [item("task", title=f"本地 {n}", list_id=work["id"], tag_ids=[tag["id"]]) for n in range(20)]
    d = [t["data"] for t in tasks]
    d[0]["title"] = "同名任务"
    d[1]["parent_id"], d[2]["parent_id"] = tasks[0]["id"], tasks[1]["id"]
    d[3] |= {"due_date": "2026-12-25", "repeat": "daily", "repeat_anchor": "2026-12-25", "remind_time": "09:00"}
    d[4] |= {"due_date": "2026-12-26", "start_time": "09:00", "end_time": "10:00", "remind_before": 10}
    done_at = "2026-12-20T08:00:00.000Z"
    for t in d[12:16]:
        t |= {"status": "done", "completed_at": done_at}
    for t in d[16:18]:
        t["status"] = "abandoned"
    for t in d[18:20]:
        t["deleted_at"] = "2026-12-21T08:00:00.000Z"
    d[19] |= {"status": "done", "completed_at": done_at}
    extra = [item("checklist", task_id=tasks[0]["id"], title="检查项", is_done=True), item("comment", task_id=tasks[0]["id"], body="评论"),
             item("filter", name="工作里的产品", criteria={"list_id": work["id"], "tag_id": tag["id"], "priority": None, "date": None}),
             *(item("history", task_id=t["id"]) for t in tasks),
             *(item("history", task_id=t["id"], action="completed") for t in tasks[12:16])]
    return [work, tag, *extra, *tasks]


def digest_of(items) -> str:
    return merge.total({(i["entity"], i["id"]): merge.item_digest(i["data"]) for i in items})


async def stage(client, items, source=None, size=15):
    job = str(uuid4())
    counts = {e: sum(i["entity"] == e for i in items) for e in ENTITIES}
    r = await client.post("/api/v2/imports", json={
        "id": job, "source_id": source or str(uuid4()), "manifest": {"format_version": 1, "timezone": "Asia/Shanghai", "counts": counts}})
    assert r.status_code == 200, r.text
    job = r.json()["id"]
    for n in range(0, len(items), size):
        r = await client.put(f"/api/v2/imports/{job}/chunks/{n // size}", json={"items": items[n:n + size]})
        assert r.status_code == 200, r.text
    return job


async def commit(client, job, items, *choices):
    return await client.post(f"/api/v2/imports/{job}/commit", json={"digest": digest_of(items), "choices": list(choices)})


async def rows(user) -> dict:
    out, page = {}, ""
    while page is not None:
        r = (await user.client.get("/api/v2/snapshot", params={"page": page})).json()
        out |= {(i["entity"], i["id"]): i["data"] for i in r["items"]}
        page = r["next"]
    return out


def states(data) -> dict:
    tasks = [d for (e, _), d in data.items() if e == "task"]
    live = [t for t in tasks if not t["deleted_at"]]
    return {"total": len(tasks), "trash": len(tasks) - len(live)} | {
        s: sum(t["status"] == s for t in live) for s in ("todo", "done", "abandoned")}


async def with_30(make_user):
    a = await make_user()
    work, tag = create("list", name="工作"), create("tag", name="产品")
    tasks = [create("task", title=f"云端 {n}", list_id=work["id"], tag_ids=[tag["id"]]) for n in range(30)]
    tasks[0]["changes"]["title"] = "同名任务"
    await send(a, work, tag, create("list", name="工作（本地）"), *tasks)
    return a


async def test_20_plus_30(make_user, app):  # IMP-02、IMP-08、IMP-09
    a, items = await with_30(make_user), source_20()
    before = await rows(a)
    source = str(uuid4())
    job = await stage(a.client, items, source)
    assert await rows(a) == before and (await pull(a))["cursor"] == 1, "未提交的数据不可见"

    preview = (await a.client.get(f"/api/v2/imports/{job}/preview")).json()
    assert preview["tasks"] == {"total": 20, "todo": 12, "done": 4, "abandoned": 2, "trash": 2}
    assert preview["target_tasks"]["total"] == 30 and preview["conflicts"] == []
    renames = {(r["entity"], r["from"]): r["to"] for r in preview["renames"]}
    assert renames == {("list", "工作"): "工作（本地）2", ("tag", "产品"): "产品（本地）"}

    first = await commit(a.client, job, items)
    assert first.status_code == 200, first.text
    report = first.json()
    assert report["digest"] == digest_of(items) and report["seq"] == 2
    assert report["counts"]["task"] == 20 and report["target_tasks"]["total"] == 50
    after = await rows(a)
    assert states(after) == {"total": 50, "todo": 42, "done": 4, "abandoned": 2, "trash": 2}
    assert {k: after[k] for k in before} == before, "已有内容不变"
    page = await pull(a, 1)
    assert len(page["batches"]) == 1 and len(page["batches"][0]["changes"]) == len(items), "一个事务一个批次"
    async with app.state.db.read() as s:
        assert (await s.execute(select(func.count()).select_from(ImportItem))).scalar_one() == len(items)
        assert (await s.execute(select(func.count()).select_from(ImportChunk))).scalar_one() == 0

    # 重新提交同一批，再从同一份备份导入一次
    again = await commit(a.client, job, items)
    assert again.status_code == 200 and again.json() == report
    second = await commit(a.client, await stage(a.client, items, source), items)
    assert second.json()["actions"]["task"] == {"create": 0, "same": 20, "replace": 0, "keep": 0}
    assert second.json()["renames"] == [] and second.json()["digest"] == digest_of(items)
    assert await rows(a) == after and (await pull(a))["cursor"] == 2

    # 过滤器、任务各指向正确实体
    by = {i["data"].get("title") or i["data"].get("name"): i for i in items if i["entity"] in ("task", "filter", "list", "tag")}
    work = by["工作"]["id"]
    assert after["filter", by["工作里的产品"]["id"]]["criteria"]["list_id"] == work
    assert after["list", work]["name"] == "工作（本地）2"
    assert sum(d["list_id"] == work for (e, _), d in after.items() if e == "task") == 20
    assert after["task", by["本地 2"]["id"]]["parent_id"] == by["本地 1"]["id"]
    assert sum(e == "history" for e, _ in after) == 24

    # 恢复删除前已完成的项目，完成重复项只生成一个后继
    trashed = after["task", by["本地 19"]["id"]]
    assert (await send(a, patch("task", trashed, deleted_at=None)))["changes"][0]["data"]["status"] == "done"
    repeat, nxt = after["task", by["本地 3"]["id"]], str(uuid4())
    for _ in range(2):
        await send(a, patch("task", repeat, status="done", completed_at=now_iso()),
                   create("task", nxt, title="本地 3", due_date="2026-12-26", repeat="daily", prev_id=repeat["id"], if_absent=True))
    final = await rows(a)
    assert states(final)["total"] == 51 and sum(d.get("prev_id") == repeat["id"] for d in final.values()) == 1


async def test_same_id_needs_a_choice(make_user):  # IMP-03、IMP-12
    a = await make_user()
    same, other, edited = item("task", title="相同"), item("task", title="源版本"), item("task", title="导入后被编辑")
    items = [same, other, edited]
    await send(a, create("task", other["id"], title="目标版本"))
    first = [same, edited]
    await commit(a.client, await stage(a.client, first), first)
    current = (await rows(a))["task", edited["id"]]
    await send(a, patch("task", current, title="目标新内容"))

    job = await stage(a.client, items)
    preview = (await a.client.get(f"/api/v2/imports/{job}/preview")).json()
    assert preview["actions"]["task"] == {"create": 0, "same": 1, "conflict": 2, "replace": 0, "keep": 0}
    sides = {c["id"]: c for c in preview["conflicts"]}
    assert sides[other["id"]]["current"]["title"] == "目标版本" and sides[other["id"]]["incoming"]["title"] == "源版本"
    assert "title" in sides[other["id"]]["fields"]

    before = await rows(a)
    refused = await commit(a.client, job, items)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "conflicts"
    pick = [{"entity": "task", "id": other["id"], "take": "incoming", "version": sides[other["id"]]["current"]["version"]},
            {"entity": "task", "id": edited["id"], "take": "target", "version": sides[edited["id"]]["current"]["version"]}]
    assert (await commit(a.client, job, items, pick[0])).status_code == 409, "只选一项不能完成"
    assert await rows(a) == before

    # 另一设备在选择之后又改了同一实体，旧选择作废
    await send(a, patch("task", before["task", other["id"]], title="另一端的新值"))
    assert (await commit(a.client, job, items, *pick)).status_code == 409
    assert (await rows(a))["task", other["id"]]["title"] == "另一端的新值"
    preview = (await a.client.get(f"/api/v2/imports/{job}/preview")).json()
    pick[0]["version"] = next(c["current"]["version"] for c in preview["conflicts"] if c["id"] == other["id"])
    done = await commit(a.client, job, items, *pick)
    assert done.status_code == 200, done.text
    assert done.json()["actions"]["task"] == {"create": 0, "same": 1, "replace": 1, "keep": 1}
    after = await rows(a)
    assert after["task", other["id"]]["title"] == "源版本" and after["task", edited["id"]]["title"] == "目标新内容"
    assert len(after) == 3


async def test_resume_and_catch_up(make_user):  # IMP-04
    a, items = await make_user(), source_20()
    job = await stage(a.client, items[:20])
    chunk = {"items": items[:15]}
    assert (await a.client.put(f"/api/v2/imports/{job}/chunks/0", json=chunk)).status_code == 200, "重发同一块是幂等的"
    state = (await a.client.get(f"/api/v2/imports/{job}")).json()
    assert state["status"] == "staging" and state["chunks"] == [0, 1] and len(state["staged"]) == 20
    short = await commit(a.client, job, items)
    assert short.status_code == 409 and short.json()["detail"]["code"] == "incomplete"
    assert await rows(a) == {}

    # 续传剩余部分，并补上源端期间的改动、新增和删除
    items[0]["data"]["color"] = "#111111"
    gone = next(i for i in items if i["entity"] == "comment")
    items.remove(gone)
    items.append(item("task", title="迁移期间新增"))
    staged = state["staged"]
    todo = [i for i in items if staged.get(f"{i['entity']}:{i['id']}") != merge.item_digest(i["data"])]
    r = await a.client.put(f"/api/v2/imports/{job}/chunks/2", json={"items": [*todo, {"entity": "comment", "id": gone["id"], "data": None}]})
    assert r.status_code == 200, r.text
    assert (await commit(a.client, job, items)).status_code == 200
    after = await rows(a)
    assert len(after) == len(items) and after["list", items[0]["id"]]["color"] == "#111111"
    assert ("comment", gone["id"]) not in after


async def test_concurrent_commit_applies_once(make_user):  # IMP-05
    a, items = await make_user(), source_20()
    job = await stage(a.client, items)
    replies = await asyncio.gather(*(commit(a.client, job, items) for _ in range(4)))
    assert {r.status_code for r in replies} == {200}
    assert all(r.json() == replies[0].json() for r in replies)
    assert (await a.client.get(f"/api/v2/imports/{job}")).json()["report"] == replies[0].json()
    assert (await pull(a))["cursor"] == 1
    late = await a.client.put(f"/api/v2/imports/{job}/chunks/9", json={"items": items[:1]})
    assert late.status_code == 409


async def test_failure_before_commit_leaves_nothing(make_user, monkeypatch):  # IMP-04
    a, items = await make_user(), source_20()
    job = await stage(a.client, items)
    from app.transfer import service

    async def boom(*_):
        raise RuntimeError("注入的提交前故障")

    with monkeypatch.context() as mp:
        mp.setattr(service, "_read_back", boom)
        with pytest.raises(RuntimeError):
            await commit(a.client, job, items)
    assert await rows(a) == {} and (await pull(a))["cursor"] == 0
    assert (await commit(a.client, job, items)).status_code == 200


@pytest.mark.parametrize("bad, code", [
    ({"parent_id": str(uuid4())}, "broken_parent"), ({"list_id": str(uuid4())}, "broken_list"), ({"tag_ids": [str(uuid4())]}, "broken_tag")])
async def test_broken_reference_is_refused(make_user, bad, code):  # IMP-11
    a = await make_user()
    items = [item("task", title="完好"), item("task", title="断裂", **bad)]
    job = await stage(a.client, items)
    preview = await a.client.get(f"/api/v2/imports/{job}/preview")
    assert preview.status_code == 422 and preview.json()["detail"]["code"] == code
    assert "断裂" in preview.json()["detail"]["message"]
    assert (await commit(a.client, job, items)).status_code == 422
    assert await rows(a) == {}


async def test_rejects_foreign_fields_empty_and_unknown_version(make_user):  # IMP-10、IMP-11
    a = await make_user()
    body = {"id": str(uuid4()), "source_id": str(uuid4()), "manifest": {"format_version": 2, "timezone": "Asia/Shanghai", "counts": {}}}
    r = await a.client.post("/api/v2/imports", json=body)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "unsupported_version"
    job = await stage(a.client, [])
    r = await a.client.get(f"/api/v2/imports/{job}/preview")
    assert r.status_code == 422 and r.json()["detail"]["code"] == "empty"
    leak = item("task", title="夹带")
    leak["data"]["token"] = "ts_secret"
    r = await a.client.put(f"/api/v2/imports/{job}/chunks/0", json={"items": [leak]})
    assert r.status_code == 422 and "ts_secret" not in r.text
    r = await a.client.put(f"/api/v2/imports/{job}/chunks/0", json={"items": [{"entity": "credential", "id": str(uuid4()), "data": {}}]})
    assert r.status_code == 422


async def test_merged_depth_is_checked(make_user):
    """两边各自合法，按选择拼起来超过五级时拒绝，不写入。"""
    a = await make_user()
    ids = [str(uuid4()) for _ in range(6)]
    await send(a, *(create("task", ids[n], title=f"t{n}", parent_id=ids[n - 1] if n else None) for n in range(3)))
    items = [item("task", ids[2], title="t2")] + [item("task", ids[n], title=f"t{n}", parent_id=ids[n - 1]) for n in range(3, 6)]
    job = await stage(a.client, items)
    current = (await rows(a))["task", ids[2]]
    r = await commit(a.client, job, items, {"entity": "task", "id": ids[2], "take": "target", "version": current["version"]})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "depth"
    assert len(await rows(a)) == 3


async def test_import_is_private_and_cancellable(make_user, app):
    a, b = await make_user(), await make_user("b@example.com")
    items = source_20()
    job = await stage(a.client, items)
    for call in (b.client.get(f"/api/v2/imports/{job}"), b.client.delete(f"/api/v2/imports/{job}"), commit(b.client, job, items)):
        assert (await call).status_code == 404
    taken = {"id": job, "source_id": str(uuid4()), "manifest": {"format_version": 1, "timezone": "Asia/Shanghai", "counts": {}}}
    assert (await b.client.post("/api/v2/imports", json=taken)).status_code == 409
    assert (await a.client.post("/api/v2/imports", json=taken)).json()["id"] == job, "创建请求可以重发"
    assert (await a.client.delete(f"/api/v2/imports/{job}")).status_code == 204
    assert (await commit(a.client, job, items)).status_code == 409
    async with app.state.db.read() as s:
        assert (await s.execute(select(func.count()).select_from(ImportChunk))).scalar_one() == 0
    assert await rows(a) == {}


async def test_new_job_replaces_unfinished_one_from_same_source(make_user):
    a, items, source = await make_user(), source_20(), str(uuid4())
    old = await stage(a.client, items, source)
    new = await stage(a.client, items, source)
    assert (await a.client.get(f"/api/v2/imports/{old}")).json()["status"] == "cancelled"
    assert (await commit(a.client, new, items)).status_code == 200


async def test_target_summary_supports_preview_without_upload(make_user):  # IMP-01
    a, items = await with_30(make_user), source_20()
    source = str(uuid4())
    before = await rows(a)
    r = (await a.client.get("/api/v2/imports/target")).json()
    assert r["account"]["email"] == a.email and r["tasks"]["total"] == 30
    assert {(i["entity"], i["data"]["name"]) for i in r["organize"]} == {("list", "工作"), ("list", "工作（本地）"), ("tag", "产品")}
    assert r["seen"] == {}
    await commit(a.client, await stage(a.client, items, source), items)
    assert set((await a.client.get("/api/v2/imports/target")).json()["seen"]) == {f"{i['entity']}:{i['id']}" for i in items[:2]}
    assert {k: v for k, v in (await rows(a)).items() if k in before} == before


# —— 跨站授权 ——

SOURCE = "https://trial.example"
VERIFIER = "v" * 64
CHALLENGE = urlsafe_b64encode(sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()


async def authorize(user, source=SOURCE):
    return await user.client.post("/api/v2/transfer/grants", json={"source": source, "challenge": CHALLENGE})


async def redeem(http, code, verifier=VERIFIER, origin=SOURCE):
    return await http.post("/api/v2/transfer/token", json={"code": code, "verifier": verifier}, headers={"Origin": origin})


async def test_cross_site_grant(make_user, http, app):  # IMP-06
    a, items = await make_user(), source_20()
    code = (await authorize(a)).json()["code"]
    assert (await redeem(http, code, origin="https://evil.example")).status_code == 403
    assert (await redeem(http, code, verifier="w" * 64)).status_code == 400
    got = await redeem(http, code)
    assert got.status_code == 200, got.text
    grant = got.json()
    assert grant["account"]["email"] == a.email and grant["workspace_id"] == a.workspace_id
    assert (await redeem(http, code)).status_code == 400, "授权码只能用一次"

    http.headers["Authorization"] = f"Bearer {grant['token']}"
    for path in ("/api/v2/snapshot", "/api/v2/changes?after=0", "/api/v2/imports/target"):
        assert (await http.get(path)).status_code == 401, "限定凭据只能用于导入"
    other = await stage(a.client, items)
    assert (await http.get(f"/api/v2/imports/{other}")).status_code == 404, "也看不到同一账号的其他导入"
    job = await stage(http, items)
    assert job == grant["job_id"]
    done = await commit(http, job, items)
    assert done.status_code == 200, done.text
    assert states(await rows(a))["total"] == 20

    async with app.state.db.write() as s:
        await s.execute(update(TransferGrant).values(expires_at=now_iso(seconds=-1)))
    assert (await http.get(f"/api/v2/imports/{job}")).status_code == 401


async def test_cross_site_rejects_expired_code_and_bad_source(make_user, http, app):  # IMP-06
    a = await make_user()
    assert (await authorize(a, "http://localhost:5173")).status_code == 200
    for bad in ("http://trial.example", "https://trial.example/path", "javascript:alert(1)", "https://user@trial.example", "trial.example", "https://trial.example?x=1"):
        assert (await authorize(a, bad)).status_code == 422, bad
    assert (await http.post("/api/v2/transfer/grants", json={"source": SOURCE, "challenge": CHALLENGE})).status_code == 401
    code = (await authorize(a)).json()["code"]
    async with app.state.db.write() as s:
        await s.execute(update(TransferGrant).values(expires_at=now_iso(seconds=-1)))
    assert (await redeem(http, code)).status_code == 400
    assert (await rows(a)) == {}


async def test_grant_stops_with_disabled_account(make_user, http, app):
    from app.models import User
    a = await make_user()
    grant = (await redeem(http, (await authorize(a)).json()["code"])).json()
    async with app.state.db.write() as s:
        await s.execute(update(User).where(User.id == a.id).values(role="disabled"))
    http.headers["Authorization"] = f"Bearer {grant['token']}"
    r = await http.post("/api/v2/imports", json={"id": str(uuid4()), "source_id": str(uuid4()),
                                                 "manifest": {"format_version": 1, "timezone": "Asia/Shanghai", "counts": {}}})
    assert r.status_code == 403


async def test_cross_day_import_compatible(make_user):
    user = await make_user()
    legacy = item("task", title="旧任务", due_date="2026-12-31")
    extended = item("task", title="跨年", due_date="2026-12-31", end_date="2027-01-01", start_time="23:45", end_time="00:15")
    data = legacy["data"]
    assert merge.item_digest(data) == merge.item_digest(data | {"end_date": None, "images": []})
    assert merge.item_digest(data) != merge.item_digest(data | {"end_date": "2027-01-01"})
    incoming = [legacy, extended]
    job = await stage(user.client, incoming)
    assert (await commit(user.client, job, incoming)).status_code == 200
    records = await rows(user)
    assert records["task", legacy["id"]]["end_date"] is None
    assert records["task", extended["id"]]["end_date"] == "2027-01-01"
