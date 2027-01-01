"""检查真实访问日志参数格式及读取正文的两种路径。"""
import asyncio
import logging

import pytest

from app.core.config import Settings
from app.sync import router


def test_access_log_omits_query(app):
    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                               ("local", "GET", "/oauth/authorize?state=fixture&redirect_uri=fixture", "1.1", 200), None)
    assert logging.getLogger("uvicorn.access").filter(record)
    assert record.getMessage() == 'local - "GET /oauth/authorize HTTP/1.1" 200'


def test_config_overrides(monkeypatch):
    monkeypatch.setenv("GATEWAY_LIMITS", "auth=55,image=20")
    assert Settings.from_env().gateway_limits == "auth=55,image=20"


@pytest.mark.parametrize("path", ["/api/v2/auth/login", "/api/v2/admin/session", "/oauth/register"])
@pytest.mark.parametrize("stream", [True, False])
async def test_body_budget(http, path, stream, caplog):
    async def chunks():
        for _ in range(9):
            yield b" " * 8192

    with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
        r = await http.post(path, content=chunks() if stream else b" " * 73728,
                            headers={"Content-Type": "application/json"})
    assert r.status_code == 413
    assert "request_rejected" in caplog.text


async def test_normal_body_and_large_sync_use_separate_limits(http):
    assert (await http.post("/api/v2/auth/login", json={})).status_code == 422
    assert (await http.post("/api/v2/operations", json={"items": [" " * 70000]})).status_code == 401


async def test_disconnect_during_stream_session_check(app, make_user, monkeypatch):
    """在事件流读取身份的中途断开，查询必须有机会先归还连接。"""
    user = await make_user()
    checking = asyncio.Event()
    finished = asyncio.Event()
    resolve = router.resolve_session

    async def slow_read(db, token):
        checking.set()
        await asyncio.sleep(0.05)
        who = await resolve(db, token)
        finished.set()
        return who

    async def disconnect():
        await checking.wait()
        return {"type": "http.disconnect"}

    async def consume(message):
        pass

    monkeypatch.setattr(router, "resolve_session", slow_read)
    scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
             "method": "GET", "path": "/api/v2/events", "query_string": b"", "scheme": "http",
             "headers": [(b"authorization", b"Bearer " + user.token.encode())], "client": ("127.0.0.1", 1)}
    await asyncio.wait_for(app(scope, disconnect, consume), 3)
    assert finished.is_set()
