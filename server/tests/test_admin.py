"""管理后台接口。编号对应 docs/04-功能规范/05-管理后台与AI接入.md 与 01-站点与工作区.md。"""
import asyncio
import csv
import io
import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.admin import router as admin_router
from app.core.site import TOOLS_READ, TOOLS_WRITE, get_site
from app.core.util import digest, now_iso
from app.models import AuditLog, Credential, Invite, McpCallLog, OAuthClient, PasswordReset, Session, User
from app.sync.router import events

from .conftest import create, pull, send

API = "/api/v2/admin"
SECRET_WORDS = ("hash", "password", "token_hash", "code_hash", "scrypt$")


async def get(user, path, **params):
    r = await user.client.get(API + path, params=params)
    assert r.status_code == 200, r.text
    return r.json()


async def roles_of(app):
    async with app.state.db.read() as s:
        return dict((await s.execute(select(User.id, User.role))).all())


async def audits(app, action=None):
    async with app.state.db.read() as s:
        stmt = select(AuditLog).order_by(AuditLog.id)
        return (await s.execute(stmt.where(AuditLog.action == action) if action else stmt)).scalars().all()


@pytest.fixture
async def team(make_user):
    boss = await make_user("boss@example.com", "admin")
    a = await make_user("a@example.com", "standard")
    b = await make_user("b@example.com", "standard")
    return SimpleNamespace(boss=boss, a=a, b=b)


# —— 权限与账号 ——


async def test_only_admin_can_reach_any_route(app, make_user, http):  # ADM-01
    outsiders = [await make_user("s@example.com", "standard"), await make_user("r@example.com", "readonly"),
                 await make_user("w@example.com", "web"), await make_user("d@example.com", "disabled")]
    before = await roles_of(app)
    paths = app.openapi()["paths"]
    routes = [(m.upper(), p.replace("{id}", outsiders[0].id))
              for p, ops in paths.items() if p.startswith(API) for m in ops if (p, m) != (API + "/session", "post")]
    assert len(routes) >= 14
    for method, path in routes:
        body = {"role": "admin", "ids": [outsiders[0].id], "rate_limit": 9} if method in ("POST", "PATCH") else None
        assert (await http.request(method, path, json=body)).status_code == 401, path
        for u in outsiders:
            assert (await u.client.request(method, path, json=body)).status_code == 403, (method, path, u.email)
    assert await roles_of(app) == before and await audits(app) == []


async def test_change_one_role_and_log_it(app, team):  # B01
    users = await get(team.boss, "/users", role="standard")
    assert {u["email"] for u in users["items"]} == {team.a.email, team.b.email}
    r = await team.boss.client.patch(f"{API}/users/{team.a.id}", json={"role": "readonly"})
    assert r.status_code == 200 and r.json()["role"] == "readonly"
    assert await roles_of(app) == {team.boss.id: "admin", team.a.id: "readonly", team.b.id: "standard"}
    counts = {x["role"]: x["count"] for x in (await get(team.boss, "/roles"))["items"]}
    assert counts == {"admin": 1, "standard": 1, "readonly": 1, "web": 0, "disabled": 0}
    home = await get(team.boss, "/overview")
    row = (await get(team.boss, "/audit"))["items"][0]
    assert home["recent"][0] == row
    assert (row["actor_email"], row["target_label"], row["before"], row["after"]) == (
        team.boss.email, team.a.email, {"role": "standard"}, {"role": "readonly"})
    assert row["created_at"] <= now_iso()


async def test_overview_matches_filters(make_user, team):  # B01
    await make_user("d@example.com", "disabled")
    await make_user("r@example.com", "readonly")
    home = await get(team.boss, "/overview")
    assert (home["users"], home["writers"], home["disabled"], home["tools"]) == (5, 3, 1, 14)
    assert home["users"] == (await get(team.boss, "/users"))["total"]
    assert home["writers"] == (await get(team.boss, "/users", role="writer"))["total"]
    assert home["disabled"] == (await get(team.boss, "/users", role="disabled"))["total"]
    assert home["tools"] == len((await get(team.boss, "/settings"))["tools"])


async def test_admin_cannot_change_self(app, team):  # ADM-01
    before = await roles_of(app)
    for role in ("disabled", "standard"):
        r = await team.boss.client.patch(f"{API}/users/{team.boss.id}", json={"role": role})
        assert r.status_code == 409 and r.json()["detail"]["code"] == "self_forbidden"
        r = await team.boss.client.post(f"{API}/users/roles", json={"ids": [team.a.id, team.boss.id, team.b.id], "role": role})
        assert r.status_code == 409
    r = await team.boss.client.post(f"{API}/users/roles", json={"ids": [team.a.id, str(uuid4())], "role": "web"})
    assert r.status_code == 404
    assert await roles_of(app) == before and await audits(app) == [], "整批拒绝，无部分生效"


async def test_batch_logs_each_changed_user(app, team):  # ADM-02
    await team.boss.client.patch(f"{API}/users/{team.b.id}", json={"role": "web"})
    r = await team.boss.client.post(f"{API}/users/roles", json={"ids": [team.a.id, team.b.id], "role": "web"})
    assert r.json() == {"changed": 1}
    logs = await audits(app)
    assert [(x.target_id, x.before["role"]) for x in logs] == [(team.b.id, "standard"), (team.a.id, "standard")]


async def test_two_admins_cannot_remove_each_other(app, make_user):
    for n in range(5):
        x, y = await make_user(f"x{n}@example.com", "admin"), await make_user(f"y{n}@example.com", "admin")
        results = await asyncio.gather(x.client.patch(f"{API}/users/{y.id}", json={"role": "standard"}),
                                       y.client.patch(f"{API}/users/{x.id}", json={"role": "standard"}))
        assert sorted(r.status_code for r in results) in ([200, 403], [200, 401])
        roles = await roles_of(app)
        assert sorted([roles[x.id], roles[y.id]]) == ["admin", "standard"]
        keeper, other = (x, y) if roles[x.id] == "admin" else (y, x)
        assert (await keeper.client.patch(f"{API}/users/{other.id}", json={"role": "admin"})).status_code == 200
        assert (await other.client.get(API + "/overview")).status_code == 401, "重新提权不恢复旧管理会话"


async def test_disable_cuts_cloud_access_but_keeps_data(app, team):  # ACC-06
    made = create("task", title="停用前的任务")
    await send(team.a, made)
    request = SimpleNamespace(app=app, headers={"authorization": f"Bearer {team.a.token}"})
    who = SimpleNamespace(workspace=SimpleNamespace(id=team.a.workspace_id))
    stream = (await events(request, who)).body_iterator
    assert "cursor" in await anext(stream)
    waiting = asyncio.create_task(anext(stream))
    r = await team.boss.client.patch(f"{API}/users/{team.a.id}", json={"role": "disabled"})
    assert r.status_code == 200
    assert "event: closed" in await asyncio.wait_for(waiting, 3), "不等保活周期，立即断流"
    assert (await team.a.client.get("/api/v2/changes", params={"after": 0})).status_code == 401
    assert (await team.a.client.post("/api/v2/operations", json={"operations": [
        {"operation_id": str(uuid4()), "mutations": [create("task", title="停用后")]}]})).status_code == 401
    assert (await send(team.b, create("task", title="B 照常")))["status"] == "applied"
    # 重新启用后旧会话仍失效，云端数据还在
    await team.boss.client.patch(f"{API}/users/{team.a.id}", json={"role": "standard"})
    assert (await team.a.client.get("/api/v2/changes", params={"after": 0})).status_code == 401
    async with app.state.db.write() as s:
        from app.auth.service import open_session
        token = await open_session(s, await s.get(User, team.a.id), str(uuid4()))
    team.a.client.headers["Authorization"] = f"Bearer {token}"
    assert (await pull(team.a))["batches"][0]["changes"][0]["id"] == made["id"]


async def test_filter_and_paginate_users(make_user):  # ADM-02
    boss = await make_user("boss@example.com", "admin")
    for i in range(12):
        await make_user(f"u{i:02d}@example.com", "disabled" if i % 4 == 0 else "standard")
    pages = [await get(boss, "/users", role="standard", page=p, size=4) for p in (1, 2, 3)]
    assert [len(p["items"]) for p in pages] == [4, 4, 1] and {p["total"] for p in pages} == {9}
    seen = [u["id"] for p in pages for u in p["items"]]
    assert len(set(seen)) == 9, "翻页不重不漏"
    assert (await get(boss, "/users", status="disabled"))["total"] == 3
    assert (await get(boss, "/users", status="active"))["total"] == 10
    assert [u["email"] for u in (await get(boss, "/users", q="U03@"))["items"]] == ["u03@example.com"]
    assert (await get(boss, "/users", q="%"))["total"] == 0, "通配符按字面匹配"
    assert [u["id"] for u in (await get(boss, "/users", q=boss.id))["items"]] == [boss.id]
    for bad in ({"role": "root"}, {"page": 0}, {"size": 1000}):
        assert (await boss.client.get(API + "/users", params=bad)).status_code == 422, bad


async def test_user_detail_has_counts_only(app, team):  # U01、ADM-01
    await send(team.a, create("task", title="绝密标题", description="绝密描述"), create("task", title="另一条"))
    async with app.state.db.write() as s:
        s.add(Credential(id=str(uuid4()), user_id=team.a.id, kind="pat", name="c", tools=[], token_hash="h1", created_at=now_iso()))
    r = await team.boss.client.get(f"{API}/users/{team.a.id}")
    d = r.json()
    assert (d["tasks"], d["sessions"], d["credentials"]) == (2, 1, 1)
    assert "绝密" not in r.text and not [w for w in SECRET_WORDS if w in r.text]
    assert (await team.boss.client.get(f"{API}/users/{uuid4()}")).status_code == 404


async def test_export_is_filtered_and_safe(app, make_user, team):  # ADM-02
    evil = await make_user("evil@example.com", "standard")
    async with app.state.db.write() as s:
        (await s.get(User, evil.id)).name = '=HYPERLINK("http://x","点我")'
    r = await team.boss.client.get(API + "/users/export", params={"role": "standard"})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/csv") and "attachment" in r.headers["content-disposition"]
    text = r.content.decode("utf-8-sig")
    rows = list(csv.reader(io.StringIO(text)))
    listed = (await get(team.boss, "/users", role="standard"))["items"]
    assert {x[1] for x in rows[1:]} == {u["email"] for u in listed} and len(rows) == 4
    assert not [c for row in rows for c in row if c[:1] in "=+-@\t\r" and c]
    assert "'=HYPERLINK" in text and not [w for w in SECRET_WORDS if w in text]


# —— 邀请与重置 ——


async def test_invite_code_shown_once(app, team):  # ADM-02
    r = await team.boss.client.post(API + "/invites", json={"note": "给小林", "days": 7})
    made = r.json()
    assert r.status_code == 200 and made["site_url"] == "http://testserver" and made["code"] not in made["site_url"]
    assert "地址本身不授予任何权限" in made["hint"]
    listed = await team.boss.client.get(API + "/invites")
    row = listed.json()["items"][0]
    assert (row["note"], row["status"], row["created_by"]) == ("给小林", "active", team.boss.email)
    assert made["code"] not in listed.text and "hash" not in listed.text
    async with app.state.db.read() as s:
        assert (await s.get(Invite, made["id"])).code_hash == digest(made["code"])
    logs = await audits(app)
    assert [x.action for x in logs] == ["invite.create"] and made["code"] not in json.dumps([logs[0].before, logs[0].after, logs[0].target_label])
    for bad in ({"days": 0}, {"days": 366}, {"note": "长" * 81}):
        assert (await team.boss.client.post(API + "/invites", json=bad)).status_code == 422


async def register(http, email, **extra):
    return await http.post("/api/v2/auth/register", json={
        "email": email, "name": "新人", "password": "long enough", "device_id": str(uuid4()), **extra})


async def test_revoked_invite_cannot_register(app, http, team):  # ADM-02
    used = (await team.boss.client.post(API + "/invites", json={"note": "先用掉"})).json()
    assert (await register(http, "n1@example.com")).status_code == 403, "只有地址不能注册"
    assert (await register(http, "n1@example.com", invite=used["code"])).status_code == 200
    row = (await get(team.boss, "/invites", status="used"))["items"][0]
    assert (row["id"], row["used_by"]) == (used["id"], "n1@example.com")
    assert (await team.boss.client.post(f"{API}/invites/{used['id']}/revoke")).status_code == 409
    made = (await team.boss.client.post(API + "/invites", json={"note": "", "days": 7})).json()
    assert (await team.boss.client.post(f"{API}/invites/{made['id']}/revoke")).status_code == 204
    assert (await team.boss.client.post(f"{API}/invites/{made['id']}/revoke")).status_code == 409
    assert [x["id"] for x in (await get(team.boss, "/invites", status="expired"))["items"]] == [made["id"]]
    assert (await get(team.boss, "/invites", status="active"))["total"] == 0
    assert (await register(http, "n2@example.com", invite=made["code"])).status_code == 403
    assert [x.action for x in await audits(app)] == ["invite.create", "invite.create", "invite.revoke"]


async def test_reset_code_for_one_user(app, team):  # ACC-03
    r = await team.boss.client.post(f"{API}/users/{team.a.id}/reset")
    code = r.json()["code"]
    assert r.status_code == 200 and code and r.json()["hours"] == 24
    async with app.state.db.read() as s:
        rows = (await s.execute(select(PasswordReset))).scalars().all()
    assert [(x.user_id, x.kind, x.code_hash) for x in rows] == [(team.a.id, "admin", digest(code))]
    log = (await audits(app))[-1]
    assert (log.action, log.target_label) == ("user.reset", team.a.email)
    assert code not in json.dumps([log.before, log.after]) and code not in (await team.boss.client.get(API + "/audit")).text


# —— 参数与策略 ——


async def test_rate_limit_accepts_only_integers_in_range(app, team):  # ADM-03
    for good in (1, 3000):
        assert (await team.boss.client.patch(API + "/settings", json={"rate_limit": good})).json()["rate_limit"] == good
    for bad in (0, 3001, 1.5, 60.0, "60", None, True):
        r = await team.boss.client.patch(API + "/settings", json={"rate_limit": bad, "site_name": "不该生效"})
        assert r.status_code == 422, bad
    now = await get(team.boss, "/settings")
    assert now["rate_limit"] == 3000 and now["site_name"] == "时序清单"


async def test_policy_values(app, team):  # ADM-03、P01
    for ttl in (900, 3600, 86400):
        assert (await team.boss.client.patch(API + "/settings", json={"access_token_ttl": ttl})).json()["access_token_ttl"] == ttl
    bad = [{"access_token_ttl": 60}, {"registration": "anyone"}, {"default_role": "admin"}, {"mcp_enabled": "yes"},
           {"allowed_tools": ["rm_rf"]}, {"site_name": "  "}, {"instance_id": "x"}, {"setup_done": False}]
    for body in bad:
        assert (await team.boss.client.patch(API + "/settings", json=body)).status_code == 422, body
    r = await team.boss.client.patch(API + "/settings", json={
        "mcp_enabled": False, "registration": "closed", "allowed_tools": ["save_tag", "list_tasks", "list_tasks"]})
    assert r.json()["allowed_tools"] == ["list_tasks", "save_tag"]
    async with app.state.db.read() as s:
        site = await get_site(s)
    assert (site["mcp_enabled"], site["registration"], site["allowed_tools"]) == (False, "closed", ["list_tasks", "save_tag"])
    last = {x.target_id: (x.before, x.after) for x in await audits(app, "settings.update")}
    assert last["mcp_enabled"] == ({"mcp_enabled": True}, {"mcp_enabled": False})
    assert last["access_token_ttl"] == ({"access_token_ttl": 3600}, {"access_token_ttl": 86400})
    tools = (await get(team.boss, "/settings"))["tools"]
    assert [t["name"] for t in tools if not t["write"]] == TOOLS_READ and [t["name"] for t in tools if t["write"]] == TOOLS_WRITE


async def test_policy_reaches_next_ai_call(app, http, team):  # P01、AI-02、AI-08
    async def grant(u):
        assert (await u.client.put("/api/v2/ai/settings", json={"mcp_mode": "write"})).status_code == 200
        return (await u.client.post("/api/v2/ai/tokens", json={"name": "电脑", "days": 30, "tools": ["list_tasks", "create_task"]})).json()

    async def call(token, tool, **args):
        r = await http.post("/mcp", headers={"Authorization": f"Bearer {token}"}, json={
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
        return r.status_code == 200 and not r.json()["result"]["isError"]

    a, b = await grant(team.a), await grant(team.b)
    assert await call(a["token"], "create_task", title="绝密标题")
    await team.boss.client.patch(f"{API}/users/{team.a.id}", json={"role": "readonly"})
    assert not await call(a["token"], "create_task", title="绝密标题") and await call(a["token"], "list_tasks")
    assert await call(b["token"], "create_task", title="B 不受影响")
    assert (await send(team.a, create("task", title="手动编辑照常")))["status"] == "applied"
    await team.boss.client.patch(API + "/settings", json={"allowed_tools": ["create_task"]})
    assert not await call(a["token"], "list_tasks")
    await team.boss.client.patch(API + "/settings", json={"mcp_enabled": False})
    assert not await call(b["token"], "create_task", title="x")
    assert (await get(team.boss, "/credentials", status="active"))["total"] == 2, "关闭 MCP 后授权仍可审计"
    await team.boss.client.patch(API + "/settings", json={"mcp_enabled": True})
    assert (await team.boss.client.post(f"{API}/credentials/{a['id']}/revoke")).status_code == 204
    assert not await call(a["token"], "create_task", title="x") and await call(b["token"], "create_task", title="仍可用")
    r = await team.boss.client.get(API + "/calls", params={"q": team.a.email})
    assert [(x["tool"], x["result"], x["reason"]) for x in reversed(r.json()["items"])] == [
        ("create_task", "ok", ""), ("create_task", "denied", "role"), ("list_tasks", "ok", ""),
        ("list_tasks", "denied", "site"), ("create_task", "denied", "revoked")]
    everything = r.text + (await team.boss.client.get(API + "/credentials")).text + (await team.boss.client.get(API + "/audit")).text
    assert "绝密" not in everything and a["token"] not in everything and digest(a["token"]) not in everything


async def test_default_role_leaves_existing_users(app, http, team):  # ADM-02
    before = await roles_of(app)
    await team.boss.client.patch(API + "/settings", json={"default_role": "web", "registration": "open"})
    assert await roles_of(app) == before
    assert (await register(http, "new@example.com")).json()["user"]["role"] == "web"
    count = len(await audits(app))
    await team.boss.client.patch(API + "/settings", json={"default_role": "web"})
    assert len(await audits(app)) == count == 2, "值未变化不记日志"


# —— 授权与日志 ——


@pytest.fixture
async def grants(app, team):
    async with app.state.db.write() as s:
        s.add(OAuthClient(id="cc", name="Claude Code", redirect_uris=["http://localhost:1/callback?x=secret-param"], created_at=now_iso()))
        await s.flush()
        ids = {k: str(uuid4()) for k in ("oauth", "pat", "old", "gone")}
        common = {"tools": ["list_tasks"], "created_at": now_iso(days=-40)}
        s.add_all([
            Credential(id=ids["oauth"], user_id=team.a.id, kind="oauth", client_id="cc", name="Claude Code", **common),
            Credential(id=ids["pat"], user_id=team.b.id, kind="pat", name="B 的电脑", token_hash="digest-b", **common),
            Credential(id=ids["old"], user_id=team.b.id, kind="pat", name="过期的", token_hash="digest-old", expires_at=now_iso(days=-1), **common),
            Credential(id=ids["gone"], user_id=team.a.id, kind="pat", name="吊销的", token_hash="digest-gone", revoked_at=now_iso(days=-2), **common),
        ])
        for tool, result, reason in (("list_tasks", "ok", ""), ("create_task", "denied", "role"), ("list_tasks", "denied", "expired"), ("get_task", "denied", "revoked")):
            s.add(McpCallLog(user_id=team.a.id, credential_id=ids["oauth"], client_name="Claude Code", tool=tool, result=result,
                             reason=reason, duration_ms=3, created_at=now_iso()))
    return ids


async def test_credentials_hide_secrets_and_revoke(app, team, grants):  # AI-02、AI-08
    r = await team.boss.client.get(API + "/credentials")
    rows = {x["id"]: x for x in r.json()["items"]}
    assert {k: rows[v]["status"] for k, v in grants.items()} == {"oauth": "active", "pat": "active", "old": "expired", "gone": "revoked"}
    assert set(rows[grants["oauth"]]) == {"id", "user_email", "kind", "name", "client", "tools", "created_at",
                                          "last_used_at", "expires_at", "revoked_at", "status"}
    assert "digest-" not in r.text and "secret-param" not in r.text
    for status, n in (("active", 2), ("expired", 1), ("revoked", 1)):
        assert (await get(team.boss, "/credentials", status=status))["total"] == n
    assert (await get(team.boss, "/credentials", q="b@example", kind="pat"))["total"] == 2
    url = f"{API}/credentials/{grants['oauth']}/revoke"
    assert (await team.boss.client.post(url)).status_code == 204
    async with app.state.db.read() as s:
        assert (await s.get(Credential, grants["oauth"])).revoked_at
        assert not (await s.get(Credential, grants["pat"])).revoked_at, "只吊销选中的一条"
    assert (await team.boss.client.post(url)).status_code == 409
    log = (await audits(app))[-1]
    assert (log.action, log.target_id, log.actor_id) == ("credential.revoke", grants["oauth"], team.boss.id)
    assert (await team.boss.client.post(f"{API}/credentials/{uuid4()}/revoke")).status_code == 404


async def test_call_log_fields(team, grants):  # AI-08
    page = await get(team.boss, "/calls")
    assert page["total"] == 4
    assert set(page["items"][0]) == {"id", "created_at", "user_email", "client_name", "tool", "result", "reason", "duration_ms"}
    denied = await get(team.boss, "/calls", result="denied")
    assert sorted(x["reason"] for x in denied["items"]) == ["expired", "revoked", "role"]
    assert (await get(team.boss, "/calls", tool="list_tasks", result="ok"))["total"] == 1
    assert (await get(team.boss, "/calls", q="b@example"))["total"] == 0


async def test_audit_filters(team):  # B01
    await team.boss.client.patch(f"{API}/users/{team.a.id}", json={"role": "readonly"})
    await team.boss.client.patch(f"{API}/users/{team.b.id}", json={"role": "web"})
    await team.boss.client.patch(API + "/settings", json={"default_role": "readonly", "rate_limit": 5})
    assert (await get(team.boss, "/audit"))["total"] == 4
    assert (await get(team.boss, "/audit", action="user.role"))["total"] == 2
    assert {x["target_label"] for x in (await get(team.boss, "/audit", result="readonly"))["items"]} == {team.a.email, "default_role"}
    assert [x["target_label"] for x in (await get(team.boss, "/audit", q="B@example"))["items"]] == [team.b.email]
    pages = [await get(team.boss, "/audit", page=p, size=3) for p in (1, 2)]
    assert [len(p["items"]) for p in pages] == [3, 1]


async def test_change_rolls_back_with_its_log(app, team, monkeypatch):
    """写日志与变更同一事务：日志写不进去时，变更也不生效。"""
    def boom(*a, **k):
        raise RuntimeError("注入的日志故障")

    monkeypatch.setattr(admin_router, "audit", boom)
    with pytest.raises(RuntimeError):
        await team.boss.client.patch(f"{API}/users/{team.a.id}", json={"role": "disabled"})
    async with app.state.db.read() as s:
        assert (await s.get(User, team.a.id)).role == "standard"
        assert await s.scalar(select(func.count()).select_from(Session).where(Session.revoked_at.is_not(None))) == 0


async def test_default_login_origin(team):
    client = team.boss.client
    path = API + "/settings"
    for bad in ("http://example.org", "https://example.org/path", "https://me@example.org",
                "https://example.org?query", "https://example.org#hash", "https://example.org\\evil"):
        assert (await client.patch(path, json={"login_origin": bad})).status_code == 422
    for value in ("https://login.example.org/", ""):
        expected = value.rstrip("/")
        saved = await client.patch(path, json={"login_origin": value})
        assert saved.json()["login_origin"] == expected
        assert (await client.get("/api/v2/capabilities")).json()["login_origin"] == expected
