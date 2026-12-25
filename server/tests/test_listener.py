"""PostgreSQL 跨进程唤醒（DEP-06）。SQLite 单进程不启动监听。"""
import asyncio

import pytest

from app.main import create_app
from app.sync import listener

from .conftest import create, pg_admin, send

BACKENDS = "FROM pg_stat_activity WHERE application_name = 'tempolist-listen' AND datname = '{}'"


async def until(check, timeout=5):
    async with asyncio.timeout(timeout):
        while not check():
            await asyncio.sleep(0.02)


@pytest.fixture
async def other(settings):
    """连同一个库的第二个进程。"""
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        yield app


async def test_write_wakes_other_process(app, other, make_user):  # DEP-06
    if app.state.db.sqlite:
        assert not any("listen" in str(t.get_coro()) for t in asyncio.all_tasks())
        return
    a, b = await make_user(), await make_user("b@example.com")
    await until(lambda: other.state.listening)
    mine, theirs = other.state.hub.subscribe(a.workspace_id), other.state.hub.subscribe(b.workspace_id)
    await send(a, create("task", title="跨进程"))
    await asyncio.wait_for(mine.wait(), 3)
    assert not theirs.is_set(), "只唤醒对应工作区"
    assert other.state.db.engine.pool.checkedout() == 0, "监听不占业务连接"


async def test_listener_recovers(app, other, make_user, monkeypatch):  # DEP-06
    if app.state.db.sqlite:
        return
    a = await make_user()
    await until(lambda: app.state.listening and other.state.listening)
    signal = other.state.hub.subscribe(a.workspace_id)
    name = app.state.db.url.rsplit("/", 1)[1]
    pg_admin("SELECT pg_terminate_backend(pid) " + BACKENDS.format(name))
    await until(lambda: not other.state.listening)
    await send(a, create("task", title="断线期间"))
    await asyncio.wait_for(signal.wait(), 5)  # 重连后全部唤醒，补上漏掉的通知
    await until(lambda: other.state.listening)
    signal.clear()
    await send(a, create("task", title="恢复之后"))
    await asyncio.wait_for(signal.wait(), 3)


async def test_announce_reaches_other_process(app, other, make_user):
    a = await make_user()
    here = app.state.hub.subscribe(a.workspace_id)
    if not app.state.db.sqlite:
        await until(lambda: other.state.listening)
    there = other.state.hub.subscribe(a.workspace_id)
    await listener.announce(app.state.db, app.state.hub, a.workspace_id)
    assert here.is_set()
    if not app.state.db.sqlite:
        await asyncio.wait_for(there.wait(), 3)
