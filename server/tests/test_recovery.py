"""账号找回、主动撤销与停用必须同时收回各类授权。"""
import pytest

from app.core.security import current, resolve_session

from .test_auth import login, reset_code
from .test_mcp import grant, pairing, rpc
from .test_oauth import approve, exchange, params, refresh, signed_in
from .test_transfer import authorize, redeem


@pytest.mark.parametrize("action", ["reset", "emergency", "disable"])
async def test_recover_all_access(action, app, make_user, http):
    a, b = await make_user(), await make_user("b@example.com")
    device = (await login(http, a.email, a.password)).json()["token"]
    old = await grant(a, days=None)
    other = await grant(b)
    p, issued = await signed_in(http, a)
    q = await params(http)
    _, pending = await approve(a, q)
    pair = await pairing(a)
    migration = (await authorize(a)).json()
    active = (await redeem(http, (await authorize(a)).json()["code"])).json()
    code = await reset_code(app, a.id)
    if action == "reset":
        r = await http.post("/api/v2/auth/reset", json={"email": a.email, "code": code, "password": "new fixture password"})
        assert r.status_code == 204
    elif action == "emergency":
        path = "/api/v2/auth/revoke-all"
        assert (await a.client.post(path, json={"password": "invalid"})).status_code == 400
        assert (await rpc(http, old["token"], "tools/list")).status_code == 200
        for _ in range(2):
            assert (await a.client.post(path, json={"password": a.password})).status_code == 204
    else:
        boss = await make_user("boss@example.com", "admin")
        for role in ("disabled", "standard"):
            assert (await boss.client.patch("/api/v2/admin/users/" + a.id, json={"role": role})).status_code == 200
    assert (await a.client.get("/api/v2/auth/me")).status_code == (200 if action == "emergency" else 401)
    assert (await rpc(http, old["token"], "tools/list")).status_code == 401
    assert (await rpc(http, issued["access_token"], "tools/list")).status_code == 401
    assert (await refresh(http, p, issued["refresh_token"])).status_code == 400
    assert (await exchange(http, q, pending["code"])).status_code == 400
    assert (await http.post("/api/v2/pair", json={"code": pair["code"]})).status_code == 400
    assert (await redeem(http, migration["code"])).status_code == 400
    assert (await http.get("/api/v2/auth/me", headers={"Authorization": "Bearer " + device})).status_code == 401
    assert (await http.get("/api/v2/imports/" + active["job_id"],
                           headers={"Authorization": "Bearer " + active["token"]})).status_code == 401
    assert (await rpc(http, other["token"], "tools/list")).status_code == 200
    assert (await http.post("/api/v2/auth/reset", json={"email": a.email, "code": code, "password": "not valid anymore"})).status_code == 400


async def test_normal_password_change_keeps_personal_grants(make_user, http):
    a = await make_user()
    old = await grant(a)
    changed = await a.client.post("/api/v2/auth/password", json={"old": a.password, "new": "new fixture password"})
    assert changed.status_code == 204
    assert (await rpc(http, old["token"], "tools/list")).status_code == 200


async def test_queued_requests_cannot_reauthorize_after_revocation(app, make_user):
    user = await make_user()
    stale = await resolve_session(app.state.db, user.token)
    assert (await user.client.post("/api/v2/auth/logout")).status_code == 204
    # 模拟在注销前通过依赖校验，注销后才取得数据库写锁的请求。
    app.dependency_overrides[current] = lambda: stale
    grant_body = {"name": "设备", "days": 30, "tools": ["list_tasks"]}
    for path in ("tokens", "pairing"):
        assert (await user.client.post("/api/v2/ai/" + path, json=grant_body)).status_code == 401
    assert (await authorize(user)).status_code == 401
    assert (await user.client.put("/api/v2/ai/settings", json={"mcp_mode": "write"})).status_code == 401
    code = await reset_code(app, user.id, kind="verify")
    assert (await user.client.post("/api/v2/auth/verify-email", json={"code": code})).status_code == 401
