"""OAuth 授权服务器。编号对应 docs/04-功能规范/05-管理后台与AI接入.md。"""
import asyncio
import base64
import hashlib
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlalchemy import func, select, update

from app.core.site import TOOLS_READ
from app.core.util import now_iso
from app.models import Credential, OAuthCode, OAuthToken

from .test_mcp import configure, fresh_window, rpc, set_user, tools_of  # noqa: F401

VERIFIER = "v" * 64
CHALLENGE = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()
BACK = "http://127.0.0.1:43111/callback"
RESOURCE = "http://testserver/mcp"


async def register(http, *uris, name="Claude Code"):
    return await http.post("/oauth/register", json={"client_name": name, "redirect_uris": list(uris) or [BACK]})


async def params(http, **more):
    client = (await register(http)).json()["client_id"]
    return {"response_type": "code", "client_id": client, "redirect_uri": BACK, "code_challenge": CHALLENGE,
            "code_challenge_method": "S256", "resource": RESOURCE, "state": "s&1"} | more


async def approve(user, p, tools=("list_task_lists", "list_tasks"), allow=True):
    r = await user.client.post("/api/v2/oauth/approve", json=p | {"tools": list(tools), "allow": allow})
    assert r.status_code == 200, r.text
    url = r.json()["redirect"]
    return url, {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}


async def exchange(http, p, code, **more):
    form = {"grant_type": "authorization_code", "code": code, "client_id": p["client_id"], "redirect_uri": p["redirect_uri"],
            "code_verifier": VERIFIER, "resource": RESOURCE} | more
    return await http.post("/oauth/token", data={k: v for k, v in form.items() if v is not None})


async def refresh(http, p, token):
    return await http.post("/oauth/token", data={"grant_type": "refresh_token", "refresh_token": token, "client_id": p["client_id"]})


async def signed_in(http, user, **more):
    p = await params(http, **more)
    _, back = await approve(user, p)
    r = await exchange(http, p, back["code"])
    assert r.status_code == 200, r.text
    return p, r.json()


async def test_discovery(http):
    for path in ("/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"):
        meta = (await http.get(path)).json()
        assert meta["resource"] == RESOURCE and meta["authorization_servers"] == ["http://testserver"]
    meta = (await http.get("/.well-known/oauth-authorization-server")).json()
    assert meta["issuer"] == "http://testserver" and meta["code_challenge_methods_supported"] == ["S256"]
    assert meta["authorization_endpoint"] == "http://testserver/oauth/authorize"
    assert meta["authorization_response_iss_parameter_supported"] is True
    assert set(meta["grant_types_supported"]) == {"authorization_code", "refresh_token"}
    forged = await http.get("/.well-known/oauth-protected-resource", headers={"Host": "evil.example"})
    assert forged.json()["resource"] == RESOURCE, "不信任请求头"


async def test_registration_limits_redirects(http):
    ok = await register(http, BACK, "http://localhost:1/cb", "http://[::1]:9/cb", "https://app.example/cb")
    assert ok.status_code == 201 and ok.json()["token_endpoint_auth_method"] == "none" and "client_secret" not in ok.json()
    for bad in ("http://example.com/cb", "javascript:alert(1)", "https://a.example/cb#x", "http://localhost@evil.example/",
                "https://evil.example\\@app.example/", "myapp://cb", "https:///cb", ""):
        r = await register(http, bad)
        assert r.status_code == 400 and r.json()["error"] == "invalid_redirect_uri", bad
    assert (await http.post("/oauth/register", json={"client_name": "x"})).status_code == 400
    assert (await http.post("/oauth/register", content=b"[]")).status_code == 400
    limited = [await register(http) for _ in range(30)][-1]
    assert limited.status_code == 429 and int(limited.headers["retry-after"]) > 0, "免登录接口限制频率"


async def test_consent_request_is_checked(http, make_user):
    a = await make_user()
    p = await params(http)
    assert (await http.get("/api/v2/oauth/request", params=p)).status_code == 401
    r = await a.client.get("/api/v2/oauth/request", params=p | {"scope": "anything"})
    body = r.json()
    assert body["client_name"] == "Claude Code" and body["redirect_uri"] == BACK and body["redirect_host"] == "127.0.0.1"
    assert body["account"] == a.email and [t["name"] for t in body["tools"]] == TOOLS_READ
    other_port = p | {"redirect_uri": "http://127.0.0.1:50222/callback"}
    assert (await a.client.get("/api/v2/oauth/request", params=other_port)).status_code == 200, "回环端口可变"
    for bad in ({"client_id": "nope"}, {"redirect_uri": "http://127.0.0.1:43111/other"}, {"redirect_uri": "http://localhost:43111/callback"},
                {"redirect_uri": "https://evil.example/callback"}, {"resource": "https://other.example/mcp"},
                {"code_challenge_method": "plain"}, {"code_challenge": "short"}, {"response_type": "token"}):
        for send in (a.client.get("/api/v2/oauth/request", params=p | bad),
                     a.client.post("/api/v2/oauth/approve", json=p | bad | {"tools": ["list_tasks"], "allow": True})):
            assert (await send).status_code in (400, 422), bad


async def test_approve_then_use(http, make_user, app):
    a = await make_user()
    await configure(app, access_token_ttl=900)
    p = await params(http)
    url, back = await approve(a, p)
    assert url.startswith(BACK + "?") and back["state"] == "s&1" and back["iss"] == "http://testserver"
    r = await exchange(http, p, back["code"])
    body = r.json()
    assert r.headers["cache-control"] == "no-store" and body["token_type"] == "Bearer" and body["expires_in"] == 900
    assert await tools_of(http, body["access_token"]) == ["list_task_lists", "list_tasks"]
    [row] = (await a.client.get("/api/v2/ai/credentials")).json()
    assert row["kind"] == "oauth" and row["name"] == "Claude Code" and row["status"] == "active"
    async with app.state.db.read() as s:
        stored = {t.token_hash for t in (await s.execute(select(OAuthToken))).scalars()}
    assert not stored & {body["access_token"], body["refresh_token"]}


async def test_deny_leaves_no_credential(http, make_user, app):  # I01 拒绝分支
    a = await make_user()
    _, back = await approve(a, await params(http), allow=False)
    assert back["error"] == "access_denied" and back["state"] == "s&1" and "code" not in back
    async with app.state.db.read() as s:
        for model in (OAuthCode, Credential, OAuthToken):
            assert (await s.execute(select(func.count()).select_from(model))).scalar_one() == 0


async def test_cannot_approve_beyond_current_range(http, make_user, app):
    a = await make_user()
    p = await params(http)
    for tools in ([], ["create_task"], ["purge_task"]):
        r = await a.client.post("/api/v2/oauth/approve", json=p | {"tools": tools, "allow": True})
        assert r.status_code in (403, 422), tools


async def test_code_is_bound_and_single_use(http, make_user):
    a = await make_user()
    p = await params(http)
    other = (await register(http)).json()["client_id"]
    for bad in ({"code_verifier": "w" * 64}, {"code_verifier": None}, {"redirect_uri": "http://127.0.0.1:1/callback"},
                {"client_id": other}, {"resource": "https://other.example/mcp"}):
        _, back = await approve(a, p)
        r = await exchange(http, p, back["code"], **bad)
        assert r.status_code == 400 and "access_token" not in r.json(), bad
    assert (await http.post("/oauth/token", data={"grant_type": "password"})).json()["error"] == "unsupported_grant_type"

    _, back = await approve(a, p)
    results = await asyncio.gather(*(exchange(http, p, back["code"]) for _ in range(5)))
    assert sorted(r.status_code for r in results) == [200] + [400] * 4
    won = next(r.json() for r in results if r.status_code == 200)
    assert (await rpc(http, won["access_token"], "tools/list")).status_code == 401, "授权码重放时吊销已签发的授权"


async def test_expired_code(http, make_user, app):
    a = await make_user()
    p = await params(http)
    _, back = await approve(a, p)
    async with app.state.db.write() as s:
        await s.execute(update(OAuthCode).values(expires_at=now_iso(seconds=-1)))
    assert (await exchange(http, p, back["code"])).json()["error"] == "invalid_grant"


async def test_refresh_rotates_and_replay_revokes(http, make_user, app):  # AI-03
    a = await make_user()
    p, one = await signed_in(http, a)
    async with app.state.db.write() as s:
        await s.execute(update(OAuthToken).where(OAuthToken.kind == "access").values(expires_at=now_iso(seconds=-1)))
    r = await rpc(http, one["access_token"], "tools/list")
    assert r.status_code == 401 and 'error="invalid_token"' in r.headers["www-authenticate"]
    two = (await refresh(http, p, one["refresh_token"])).json()
    assert two["refresh_token"] != one["refresh_token"] and await tools_of(http, two["access_token"])
    assert (await refresh(http, {"client_id": "someone-else"}, two["refresh_token"])).status_code == 400
    assert (await rpc(http, one["refresh_token"], "tools/list")).status_code == 401, "刷新凭据不能用于访问"

    assert (await refresh(http, p, one["refresh_token"])).json()["error"] == "invalid_grant"
    assert (await rpc(http, two["access_token"], "tools/list")).status_code == 401
    assert (await refresh(http, p, two["refresh_token"])).status_code == 400
    assert (await a.client.get("/api/v2/ai/credentials")).json()[0]["status"] == "revoked"


async def test_concurrent_refresh_issues_once(http, make_user):  # AI-03
    a = await make_user()
    p, one = await signed_in(http, a)
    results = await asyncio.gather(*(refresh(http, p, one["refresh_token"]) for _ in range(5)))
    assert sorted(r.status_code for r in results) == [200] + [400] * 4


@pytest.mark.parametrize("how", ["endpoint-access", "endpoint-refresh", "personal"])
async def test_revoke_kills_access_and_refresh(http, make_user, how):  # AI-03
    a = await make_user()
    p, one = await signed_in(http, a)
    q, other = await signed_in(http, a)
    if how == "personal":
        rows = (await a.client.get("/api/v2/ai/credentials")).json()
        first = min(rows, key=lambda r: r["created_at"])
        assert (await a.client.delete(f"/api/v2/ai/credentials/{first['id']}")).status_code == 204
    else:
        token = one["access_token" if how == "endpoint-access" else "refresh_token"]
        assert (await http.post("/oauth/revoke", data={"token": token, "client_id": p["client_id"]})).status_code == 200
        assert (await http.post("/oauth/revoke", data={"token": "nope"})).status_code == 200
    assert (await rpc(http, one["access_token"], "tools/list")).status_code == 401
    assert (await refresh(http, p, one["refresh_token"])).status_code == 400
    assert (await rpc(http, other["access_token"], "tools/list")).status_code == 200
    assert (await refresh(http, q, other["refresh_token"])).status_code == 200


async def test_disabled_account_cannot_refresh(http, make_user, app):
    a = await make_user()
    p, one = await signed_in(http, a)
    await set_user(app, a, role="disabled")
    assert (await rpc(http, one["access_token"], "tools/list")).status_code == 403
    assert (await refresh(http, p, one["refresh_token"])).status_code == 400
