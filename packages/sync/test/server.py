"""测试用真实服务端：临时 SQLite 库加随机端口。标准输入逐行收 JSON 命令，标准输出逐行回 JSON。输入关闭即退出。"""
import asyncio
import json
import socket
import sys
import tempfile
from pathlib import Path

import uvicorn
from sqlalchemy import delete, func, select, update

from app.auth.service import create_user, open_session
from app.core.config import Settings
from app.core.site import get_site, set_site
from app.core.util import digest, now_iso
from app.main import create_app
from app.models import Base, ChangeLog, Receipt, Session, User, Workspace


async def handle(app, cmd: dict):
    kind = cmd["cmd"]
    # 只读查询不排队等写锁。机器很忙时一次大提交可能持锁数秒，等不到就会报错并带倒整个测试服务。
    async with (app.state.db.read() if kind == "stats" else app.state.db.write()) as s:
        if kind == "login":
            user = (await s.execute(select(User).where(User.email == cmd["email"]))).scalar_one_or_none()
            if not user:
                user, _ = await create_user(s, email=cmd["email"], name=cmd["email"], password="correct horse", role="standard")
            ws = (await s.execute(select(Workspace).where(Workspace.user_id == user.id))).scalar_one()
            token = await open_session(s, user, cmd["device_id"])
            return {"token": token, "user_id": user.id, "workspace_id": ws.id, "instance_id": (await get_site(s))["instance_id"]}
        if kind == "revoke":
            await s.execute(update(Session).where(Session.token_hash == digest(cmd["token"])).values(revoked_at=now_iso()))
        elif kind == "role":
            await s.execute(update(User).where(User.email == cmd["email"]).values(role=cmd["role"]))
        elif kind == "prune":  # 等同增量超过保留期后的清理
            ws = await s.get(Workspace, cmd["workspace_id"])
            ws.min_seq = ws.seq
            await s.execute(delete(ChangeLog).where(ChangeLog.workspace_id == ws.id, ChangeLog.seq <= ws.seq))
        elif kind == "stats":
            ws = await s.get(Workspace, cmd["workspace_id"])
            receipts = select(func.count()).select_from(Receipt).where(Receipt.workspace_id == ws.id)
            return {"seq": ws.seq, "receipts": (await s.execute(receipts)).scalar_one()}
    app.state.hub.wake_all()
    return {}


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        app = create_app(Settings(database_url=f"sqlite+aiosqlite:///{Path(tmp) / 't.db'}"))
        async with app.state.db.engine.begin() as c:
            await c.run_sync(Base.metadata.create_all)
        async with app.state.db.write() as s:
            await set_site(s, setup_done=True, instance_id="11111111-1111-4111-8111-111111111111")
        sock = socket.create_server(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", timeout_graceful_shutdown=1))
        serving = asyncio.create_task(server.serve([sock]))
        while not server.started:
            await asyncio.sleep(0.02)
        print(json.dumps({"port": sock.getsockname()[1]}), flush=True)
        while line := await asyncio.to_thread(sys.stdin.readline):
            print(json.dumps(await handle(app, json.loads(line))), flush=True)
        server.should_exit = True
        await serving


asyncio.run(main())
