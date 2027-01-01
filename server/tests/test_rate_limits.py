"""不同应用进程共用一份计数，拒绝发生在请求体解析和业务操作之前。"""
import asyncio
import logging
from contextlib import asynccontextmanager
from dataclasses import replace

import httpx
import pytest
from sqlalchemy import select

from app.auth import router as auth
from app.core import rate
from app.core.config import Settings
from app.main import create_app
from app.models import RateWindow

from .test_auth import login
from .test_mcp import configure, grant, rpc


@asynccontextmanager
async def worker(settings, source="127.0.0.1"):
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app, client=(source, 54321))
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as http:
            yield http


async def test_login_limit_across_workers(settings, make_user, http, monkeypatch):
    user = await make_user()
    monkeypatch.setattr(auth, "PER_ACCOUNT", 2)
    async with worker(settings) as second:
        results = await asyncio.gather(*(login(c, user.email, "invalid") for c in [http, second] * 2))
        assert sorted(r.status_code for r in results) == [401, 401, 429, 429]
    async with worker(settings) as restarted:
        assert (await login(restarted, user.email, user.password)).status_code == 429


async def test_mcp_limit_is_scoped_to_the_database(app, http, make_user):
    a = await make_user()
    token = (await grant(a))["token"]
    await configure(app, rate_limit=1)
    assert (await rpc(http, token, "tools/list")).status_code == 200
    async with app.state.db.read() as s:
        keys = list(await s.scalars(select(RateWindow.key)))
    assert keys and all(len(key) == 64 and a.id not in key and a.email not in key for key in keys)
    async with worker(app.state.settings, "192.0.2.1") as second:
        assert (await rpc(second, token, "tools/list")).status_code == 429


async def test_gateway_limits_before_body_and_across_workers(settings, make_user, caplog):
    await make_user()
    path = "/api/v2/images"
    settings = replace(settings, gateway_limits="image=1,events=1")
    caplog.set_level(logging.WARNING)
    async with worker(settings) as first, worker(settings) as second, worker(settings, "192.0.2.2") as other:
        assert (await first.post(path)).status_code == 401
        r = await second.post(path + "?test=private_query", headers={"Origin": "https://client.example",
                              "X-Forwarded-For": "192.0.2.22"}, content=b"private_body")
        assert r.status_code == 429 and 0 < int(r.headers["retry-after"]) <= 60
        assert "access-control-allow-origin" in r.headers
        assert (await other.post(path)).status_code == 401
        assert (await second.get("/api/v2/events")).status_code == 401
        assert (await first.get("/api/v2/events")).status_code == 429
        assert (await first.get("/api/v2/capabilities")).status_code == 200
    assert "rate_limit" in caplog.text and "image" in caplog.text
    assert all(t not in caplog.text for t in ("private_query", "private_body", "192.0.2.22"))


@pytest.mark.parametrize("setting", ["image=0", "unknown=1", "mcp", "auth=-1", "sync=abc"])
def test_invalid_gateway_configuration(setting):
    with pytest.raises(ValueError):
        create_app(Settings(gateway_limits=setting))


async def test_notices_do_not_consume_login_budget(settings, make_user):
    await make_user()
    async with worker(replace(settings, gateway_limits="auth=1,api=2")) as client:
        assert (await client.get("/api/v2/auth/security-events")).status_code != 429
        assert (await client.post("/api/v2/auth/security-events/read")).status_code != 429
        assert (await client.get("/api/v2/auth/security-events")).status_code == 429
        assert (await client.post("/api/v2/auth/login")).status_code != 429


async def test_independent_gateway_classes(settings, make_user):
    await make_user()
    routes = {
        "auth": "/api/v2/admin/session/confirm", "register": "/api/v2/auth/register",
        "mail": "/api/v2/auth/forgot", "pair": "/api/v2/pair", "oauth": "/oauth/token",
        "mcp": "/mcp", "import": "/api/v2/imports", "sync": "/api/v2/operations", "api": "/api/v2/ai/tokens",
    }
    limits = ",".join(name + "=1" for name in routes)
    async with worker(replace(settings, gateway_limits=limits)) as client:
        for path in routes.values():
            assert (await client.post(path)).status_code != 429
            r = await client.post(path)
            assert r.status_code == 429 and "retry-after" in r.headers, path
        assert (await client.post("/api/v2/auth/login")).status_code == 429
        assert (await client.get("/api/v2/capabilities")).status_code == 200


async def test_expired_windows_cleaned_and_lower_limit_respected(app, monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(rate, "time", lambda: now[0])
    db = app.state.db
    user, stale = rate.key("user"), rate.key("stale")
    assert await rate.hit(db, "test", {stale: 2}) == 0
    for ts in [1000, 1010, 1020]:
        now[0] = ts
        assert await rate.hit(db, "test", {user: 3}) == 0
    assert await rate.hit(db, "test", {user: 2}) == 50
    now[0] = 1070
    assert await rate.hit(db, "test", {user: 2}) == 0
    assert await rate.hit(db, "test", {rate.key("new"): 1}) == 0
    async with db.read() as s:
        assert await s.get(RateWindow, stale) is None
        assert await s.get(RateWindow, user) is not None
