"""PostgreSQL 跨进程唤醒。写事务里的 NOTIFY 经专用连接转成本进程的 hub.wake，不占业务连接池。"""
import asyncio
import logging
from contextlib import asynccontextmanager

from psycopg import AsyncConnection
from sqlalchemy import text

from .service import CHANNEL

log = logging.getLogger("uvicorn.error")


async def _listen(app):
    url = app.state.db.url.replace("postgresql+psycopg://", "postgresql://", 1)
    delay = 1
    while True:
        try:
            async with await AsyncConnection.connect(url, autocommit=True, application_name="tempolist-listen",
                                                     connect_timeout=10, keepalives_idle=30) as conn:
                await conn.execute(f"LISTEN {CHANNEL}")
                app.state.listening, delay = True, 1
                app.state.hub.wake_all()  # 断开期间的通知已丢失，让订阅者重新核对序号
                async for note in conn.notifies():
                    app.state.hub.wake(note.payload)
        except Exception as e:  # 监听任务不能悄悄退出，否则跨进程更新要等心跳
            log.warning("变更监听中断，%s 秒后重连：%s", delay, type(e).__name__)
        app.state.listening = False
        await asyncio.sleep(delay)
        delay = min(delay * 2, 30)


@asynccontextmanager
async def lifespan(app):
    app.state.listening = False
    if app.state.db.sqlite:
        yield
        return
    task = asyncio.create_task(_listen(app))
    try:
        yield
    finally:
        task.cancel()
        await asyncio.wait([task])


async def announce(db, hub, workspace_id: str):
    """会话或角色变化提交之后调用，让所有进程里该工作区的订阅立即重新核对身份。"""
    hub.wake(workspace_id)
    if not db.sqlite:
        async with db.write() as s:
            await s.execute(text("SELECT pg_notify(:c, :w)"), {"c": CHANNEL, "w": workspace_id})
